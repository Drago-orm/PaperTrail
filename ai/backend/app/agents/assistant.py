"""Single-attachment Q&A over the PDF's existing, page-aligned text index."""
from dataclasses import dataclass
import json
import re
from sqlite3 import Row
from uuid import UUID

from pydantic import Field, StrictInt, ValidationError, field_validator

from app import db
from app.agents.client import ModelError, complete
from app.config import PROJECT_ROOT, Settings
from app.schemas import Schema
from app.services.pdf_import import original_pdf
from app.services.retrieval import MAX_CHARS
from app.services.workflow import digest


class Turn(Schema):
    question: str = Field(min_length=1, max_length=1000)
    answer: str = Field(min_length=1, max_length=1200)


class Question(Schema):
    attachment_id: str = Field(pattern='^[a-f0-9]{64}$')
    question: str = Field(min_length=1, max_length=1000)
    history: list[Turn] = Field(default_factory=list, max_length=3)

    @field_validator('question')
    @classmethod
    def nonempty(cls, value):
        if not value.strip():
            raise ValueError('问题不能为空')
        return value.strip()


class Reply(Schema):
    answer: str = Field(min_length=1, max_length=6000)
    citations: list[StrictInt] = Field(max_length=6)


@dataclass
class Attachment:
    id: str
    title: str
    lines: list[Row]
    page_count: int


def attach(settings: Settings, document_id: UUID) -> Attachment:
    # The agent runs beside the PDF store. Open the actual file by ID and check its
    # hash before using the same version's text. No second upload or global "current PDF".
    with db.transaction(settings.db_path, write=False) as conn:
        doc = conn.execute('''SELECT d.*, p.title FROM documents d
            JOIN paper_owners o ON o.original_id=d.paper_id JOIN papers p ON p.id=o.library_id
            WHERE d.id=?''', (str(document_id),)).fetchone()
        if not doc:
            raise LookupError('当前附件不存在，请重新选择文献')
        try:
            with original_pdf(settings, document_id, doc['sha256']):
                lines = conn.execute('''SELECT id, physical_page, text FROM evidence_blocks
                    WHERE document_id=? ORDER BY physical_page, paragraph_index''', (str(document_id),)).fetchall()
        except FileNotFoundError as exc:
            raise LookupError('找不到原 PDF，请检查文件或重新导入') from exc
        except OSError as exc:
            raise ValueError('暂时无法打开 PDF，请检查文件访问权限') from exc
    if not lines or doc['parse_status'] != 'parsed':
        raise ValueError('未能读取可定位的原文。扫描件请先做 OCR，或查看解析报告后重新提取。')
    key = digest([str(document_id), doc['sha256'], doc['parse_version']])
    return Attachment(key, doc['title'].strip() or doc['original_name'], lines, doc['page_count'])


def terms(text: str) -> set[str]:
    # Chinese bigrams also work without a tokenizer. Expand common questions about
    # English papers so that a Chinese query can find the corresponding section.
    words = set(re.findall(r'[a-z0-9][a-z0-9_-]+', text.casefold()))
    for phrase in re.findall(r'[\u3400-\u9fff]+', text):
        words.update(phrase[i:i+2] for i in range(len(phrase)-1))
    return words


def query_terms(text: str) -> set[str]:
    words = terms(text)
    for pattern, english in (
        ('总结|概括|贡献|创新|摘要|主旨', 'abstract introduction contributions conclusion'),
        ('方法|模型|原理|算法', 'method methods model approach proposed architecture'),
        ('实验|结果|指标|性能|数据', 'results experiments evaluation dataset accuracy'),
        ('结论|局限|不足|展望', 'conclusion conclusions limitations discussion future'),
    ):
        if re.search(pattern, text):
            words.update(english.split())
    return words


def passages(lines: list[Row], request: Question) -> list[Row]:
    """Rank short same-page windows, then present the selected lines in reading order."""
    words = query_terms(request.question)
    previous = query_terms(request.history[-1].question) if request.history else set()
    pages = {int(value) for value in re.findall(r'(?:第\s*|page\s+|p\.\s*)(\d{1,3})', request.question, re.I)}
    windows = []
    start = 0
    while start < len(lines):
        page = lines[start]['physical_page']
        stop = start + 1
        while stop < min(start + 8, len(lines)) and lines[stop]['physical_page'] == page:
            stop += 1
        text = ' '.join(row['text'] for row in lines[start:stop])
        tokens = terms(text)
        score = 4 * len(words & tokens) + len(previous & tokens)
        if page in pages:
            score += 1000
        if start == 0 or re.search(r'\b(abstract|conclusions?|limitations|discussion)\b|摘要|结论|局限', text, re.I):
            score += 2
        windows.append((-score, start, stop))
        start = stop
    indices = []
    remaining = MAX_CHARS
    for _, start, stop in sorted(windows):
        for index in range(start, stop):
            size = len(lines[index]['text'])
            if size <= remaining and len(indices) < 200:
                indices.append(index)
                remaining -= size
    if not indices:
        raise ValueError('原文单行超过模型输入范围，无法可靠引用')
    return [lines[index] for index in sorted(indices)]


def answer(settings: Settings, document_id: UUID, request: Question):
    attachment = attach(settings, document_id)
    if attachment.id != request.attachment_id:
        raise ValueError('当前文件版本已变化，请重新打开文献')
    selected = passages(attachment.lines, request)
    payload = {
        'question': request.question,
        'history': [turn.model_dump() for turn in request.history],
        'lines': [{'line': i, 'page': row['physical_page'], 'text': row['text']}
                  for i, row in enumerate(selected, 1)],
    }
    prompt = (PROJECT_ROOT / 'prompts/assistant-v1.md').read_text(encoding='utf-8')
    reply = complete(settings, prompt, json.dumps(payload, ensure_ascii=False))
    try:
        result = Reply.model_validate_json(reply.content)
    except ValidationError as exc:
        raise ModelError('助手返回格式无效，请重新提问') from exc
    if not result.answer.strip() or any(n < 1 or n > len(selected) for n in result.citations):
        raise ModelError('助手回答为空或引用超出本次原文范围，请重试')
    ids = [selected[n-1]['id'] for n in dict.fromkeys(result.citations)]
    return {
        'answer': result.answer.strip() if ids else '本次检索到的原文不足以回答这个问题。可以补充页码、术语或实验名称后再问。',
        'evidence_ids': ids,
    }
