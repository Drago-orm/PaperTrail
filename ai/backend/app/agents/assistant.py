"""Reading and library Q&A over the same page-aligned text index."""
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
from app.services.pdf_import import ImportRejected, original_pdf
from app.services.pdf_text import join_lines, restore_spaces
from app.services.retrieval import MAX_CHARS
from app.services.workflow import digest


class Turn(Schema):
    question: str = Field(min_length=1, max_length=1000)
    answer: str = Field(min_length=1, max_length=1200)


class Query(Schema):
    question: str = Field(min_length=1, max_length=1000)
    history: list[Turn] = Field(default_factory=list, max_length=3)

    @field_validator('question')
    @classmethod
    def nonempty(cls, value):
        if not value.strip():
            raise ValueError('问题不能为空')
        return value.strip()


class Question(Query):
    attachment_id: str = Field(pattern='^[a-f0-9]{64}$')


class LibraryQuestion(Query):
    paper_ids: list[UUID] = Field(default_factory=list, max_length=6)
    search_only: bool = False


class Reply(Schema):
    answer: str = Field(min_length=1, max_length=6000)
    citations: list[StrictInt] = Field(max_length=6)


class LibraryReply(Reply):
    # Validate every returned line before limiting what is displayed.
    citations: list[StrictInt] = Field(max_length=200)


@dataclass
class Attachment:
    id: str
    title: str
    lines: list[Row]
    page_count: int


def indexed_lines(conn, document_id):
    return conn.execute('''SELECT id,physical_page,text FROM evidence_blocks WHERE document_id=?
        ORDER BY physical_page,paragraph_index''', (str(document_id),)).fetchall()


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
                lines = indexed_lines(conn, document_id)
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


def ranked_windows(lines: list[Row], request: Query):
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
    return sorted(windows)


def passages(lines: list[Row], request: Query, budget=MAX_CHARS, limit=200) -> list[Row]:
    indices = []
    remaining = budget
    for _, start, stop in ranked_windows(lines, request):
        for index in range(start, stop):
            size = len(lines[index]['text'])
            if size <= remaining and len(indices) < limit:
                indices.append(index)
                remaining -= size
    if not indices:
        raise ValueError('原文单行超过模型输入范围，无法可靠引用')
    return [lines[index] for index in sorted(indices)]


def answer(settings: Settings, document_id: UUID, request: Question):
    attachment = attach(settings, document_id)
    if attachment.id != request.attachment_id:
        raise ValueError('当前文件版本已变化，请重新打开文献')
    return respond(settings, request, passages(attachment.lines, request))


def respond(settings: Settings, request: Query, selected):
    multi = isinstance(request, LibraryQuestion)
    payload = {
        'question': request.question,
        'history': [turn.model_dump() for turn in request.history],
        'lines': [{'line': i, 'page': row['physical_page'], 'text': row['text'],
                   **({'paper': row['paper']} if multi else {})}
                  for i, row in enumerate(selected, 1)],
    }
    if multi:
        payload['titles'] = {row['paper']: row['title'][:300] for row in selected}
    prompt = (PROJECT_ROOT / 'prompts/assistant-v1.md').read_text(encoding='utf-8')
    if multi:
        prompt += '\n按 paper 编号和 titles 区分各篇，' \
                  '对比时注明文献编号和各自的依据，区分原文事实与推断。不要推断未检索到的文献。' \
                  'answer 是简短的纯文本字符串。citations 只能是整数数组，全部论文合计最多 6 个行号，优先每篇各选一条。'
    reply = complete(settings, prompt, json.dumps(payload, ensure_ascii=False))
    try:
        result = (LibraryReply if multi else Reply).model_validate_json(reply.content)
    except ValidationError as exc:
        raise ModelError('助手返回格式无效，请重新提问') from exc
    if not result.answer.strip() or any(n < 1 or n > len(selected) for n in result.citations):
        raise ModelError('助手回答为空或引用超出本次原文范围，请重试')
    cited = [selected[n-1] for n in dict.fromkeys(result.citations)]
    if multi and len(cited) > 6:
        # Keep the first source for each paper even if the last paper is cited late.
        first = {}
        for row in cited:
            first.setdefault(row['paper'], row)
        cited = [*first.values(), *cited]
    ids = list(dict.fromkeys(row['id'] for row in cited))[:6]
    return {
        'answer': result.answer.strip() if ids else '本次检索到的原文不足以回答这个问题。可以补充页码、术语或实验名称后再问。',
        'evidence_ids': ids,
    }


METHOD_QUESTION = re.compile(r'方法|算法|技术路线|模型架构|\b(?:methods?|methodology|approaches|approach|algorithms?)\b', re.I)
METHOD_HEADING = re.compile(
    r'(?:materials?and|research|proposed|our|the|system|model|network|search|experimental)?'
    r'(?:methods?|methodology|approach|architecture|algorithms?|framework|design|procedure)'
    r'|(?:本文|研究|实验|材料与|资料与|对象与|所提|提出的)?(?:方法|设计|模型|算法|框架|技术路线|模型架构)')
METHOD_CUE = re.compile(
    r'\bwe (?:propose|present|introduce|develop|use|adopt|employ|design)|\b(?:our|proposed) (?:approach|model|method)'
    r'|\b(?:framework|algorithm|methodology|architecture|methods?)\b|(?:本文|我们|本研究).{0,8}(?:提出|采用|设计|构建|使用)|研究方法', re.I)


def method_passages(lines):
    """Prefer the opening of method sections. Keep each excerpt on its source page."""
    ranked = []
    section = 0
    group = []

    def flush():
        if group:
            text = join_lines(row['text'] for row in group)
            score = section or (5 if METHOD_CUE.search(text) else 0)
            if score:
                ranked.append((score, {**group[0], 'text': text, 'end_id': group[-1]['id']}))
            group.clear()

    for row in lines:
        text = row['text'].strip()
        heading = re.sub(r'[^a-z\u3400-\u9fff]', '', text.casefold()) if len(text) < 80 else ''
        heading = re.sub(r'^[ivx]+(?=references|bibliography|methods|approach)', '', heading)
        if heading in ('references', 'bibliography', 'literaturecited', '参考文献', '参考资料'):
            break
        method = METHOD_HEADING.fullmatch(heading)
        if method or re.fullmatch(r'abstract|introduction|relatedwork|results(?:anddiscussion)?|discussion|conclusions?|'
                                  r'摘要|引言|相关工作|实验结果|结果与讨论|讨论|结论', heading) or re.match(r'^\d+(?:\.\d+)*[.)]?\s+[A-Z\u3400-\u9fff]', text):
            flush()
            subsection = section and re.match(r'^\d+\.\d+', text)
            section = 20 if method else (10 if subsection else 0)
            continue
        if not text or text.isdigit():
            continue
        if re.match(r'^(?:methods?|methodology|approach|研究方法|方法)\s*[:：—]', text, re.I):
            flush()
            section = 20
        if group and group[-1]['physical_page'] != row['physical_page']:
            flush()
        group.append(row)
        if len(group) >= 7 or re.search(r'[。！？.!?]$', text):
            flush()
            if section:
                section = 10
    flush()
    return sorted(ranked, key=lambda item: -item[0])


def library_answer(settings: Settings, request: LibraryQuestion):
    """Score the whole eligible index locally. Keep only one version per library entry."""
    scope = {str(key) for key in request.paper_ids}
    matches = {}
    words = query_terms(request.question)
    methods = METHOD_QUESTION.search(request.question)
    with db.transaction(settings.db_path, write=False) as conn:
        documents = conn.execute('''SELECT d.id,d.sha256,p.id AS paper_id,p.title,p.keywords,p.tags,d.original_name
            FROM documents d JOIN paper_owners o ON o.original_id=d.paper_id JOIN papers p ON p.id=o.library_id
            WHERE p.removed=0 AND d.parse_status='parsed' ORDER BY d.created_at DESC,d.id''')
        for doc in documents:
            key = doc['paper_id']
            if scope and key not in scope:
                continue
            lines = indexed_lines(conn, doc['id'])
            if not lines:
                continue
            title = doc['title'].strip() or doc['original_name']
            if methods:
                hits = method_passages(lines)
                score = hits[0][0] if hits else 0
                excerpt = [row for _, row in hits[:1 if request.search_only else 8]]
            elif request.search_only:
                # A local search result must contain a term in the actual quoted line.
                score, index = max((len(words & terms(row['text'])), i) for i, row in enumerate(lines))
                excerpt = lines[index]
            else:
                metadata = ' '.join((title, doc['keywords'], doc['tags']))
                score = -ranked_windows(lines, request)[0][0] + 6 * len(words & terms(metadata))
                excerpt = None
            if key not in matches or score > matches[key][0]:
                matches[key] = (score, doc, title, excerpt)
        if scope - matches.keys():
            raise ValueError('所选文献已移除、合并或没有可用原文，请重新选择')
        ranked = sorted(matches.values(), key=lambda v: -v[0])
        if request.search_only or methods:
            ranked = [match for match in ranked if match[0]]
            if methods and not ranked:
                return {'answer': '没有找到明确的方法章节或方法描述，请尝试搜索具体算法名称。', 'sources': []}
        elif not scope and ranked:
            # The first window and section headings alone earn two points.
            relevant = [match for match in ranked if match[0] > 2]
            overview = re.search('总结|概括|比较|对比|共同|哪些|综述|summari[sz]e|compare', request.question, re.I)
            if not relevant and not (request.history or overview):
                return {'answer': '未找到匹配的原文，请换用文中的术语，或选定文献后提问。', 'sources': []}
            ranked = relevant or ranked
        selected, count = [], 0
        quota = min(6, len(ranked))
        for _, doc, title, excerpt in ranked:
            try:
                with original_pdf(settings, UUID(doc['id']), doc['sha256']) as stream:
                    if methods:
                        restore_spaces(stream, excerpt)
            except (OSError, ImportRejected, LookupError):
                if scope:
                    raise ValueError('所选 PDF 缺失或已变更，请检查原文件后重试') from None
                continue
            meta = dict(paper=count+1, title=title, paper_id=doc['paper_id'], document_id=doc['id'])
            if methods and request.search_only:
                chunk = excerpt
                # Don't end a local quote mid-sentence at the window boundary.
                quote = chunk[0]['text']
                complete = re.match(r'.*(?:[。！？]|[.!?](?=\s|$))', quote)
                if complete:
                    chunk[0]['text'] = complete[0]
            elif methods:
                chunk = passages(excerpt, request, MAX_CHARS // quota)
            else:
                chunk = [excerpt] if request.search_only else passages(
                    indexed_lines(conn, doc['id']), request, MAX_CHARS // quota, 200 // quota)
            selected.extend({**row, **meta} for row in chunk)
            count += 1
            if count == quota:
                break
    if request.search_only:
        return {'answer': '以下为本地检索的候选原文，未调用模型。' if selected else '未找到匹配的可用原文。', 'sources': selected}
    if not selected:
        raise ValueError('文献库暂无可读取的 PDF 原文，请先导入含文字的文献')
    result = respond(settings, request, selected)
    by_id = {line['id']: line for line in selected}
    return {'answer': result['answer'], 'sources': [by_id[key] for key in result['evidence_ids']]}
