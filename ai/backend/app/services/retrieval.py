"""Bounded, document-version-scoped text retrieval, shared by later roles."""
from contextlib import closing
from pathlib import Path
import re
from uuid import UUID

from app import db
from app.schemas import EvidenceBlock

MAX_BLOCKS = 40
MAX_CHARS = 16000


def idea_context(db_path: Path, document_id: UUID, anchors: list[UUID] | None = None) -> list[EvidenceBlock]:
    """Keep cited originals, then prioritise research directions over the beginning of a paper."""
    with closing(db.connect(db_path)) as conn:
        rows = conn.execute('SELECT * FROM evidence_blocks WHERE document_id=? ORDER BY physical_page,paragraph_index',
                            (str(document_id),)).fetchall()
    indices = {UUID(row['id']): index for index, row in enumerate(rows)}
    anchors = list(dict.fromkeys(anchors or []))
    if set(anchors) - indices.keys():
        raise ValueError('Idea引用证据缺失或不属于当前文件版本')
    if len(anchors) > MAX_BLOCKS or sum(len(rows[indices[key]]['text']) for key in anchors) > MAX_CHARS:
        raise ValueError('Idea引用原文超过40块/16000字符，请减少来源')
    priority = [indices[key] for key in anchors]
    patterns = (r'(?:discussionand|conclusions?and)?future(?:work|directions?|research)|未来工作|未来研究|研究展望|未来展望|展望',
                r'conclusions?|summaryandconclusions?|结论|总结|总结与展望|结论与展望',
                r'(?:challengesand|multimodal)?limitations?|局限|局限性|研究局限|不足',
                r'discussion|讨论')
    windows = []
    for pattern in patterns:
        hits = []
        for index, row in enumerate(rows):
            # Match heading-shaped text, including PDFs that lose spaces between words.
            heading = re.sub(r'[^a-z\u3400-\u9fff]', '', row['text'].splitlines()[0].casefold())
            section = re.sub(r'[^a-z\u3400-\u9fff]', '', (row['section'] or '').casefold())
            previous_section = rows[index - 1]['section'] if index else None
            if re.fullmatch(pattern, heading) or (row['section'] != previous_section and re.fullmatch(pattern, section)):
                hits.extend(range(index, min(index + 12, len(rows))))
        windows.append(hits)
    priority.extend(windows[0])
    priority.extend(windows[1])
    priority.extend(range(min(4, len(rows))))
    priority.extend(windows[2])
    priority.extend(windows[3])
    # Unlabelled PDFs still contribute their ending, plus context from the beginning.
    priority.extend(range(max(0, len(rows) - 8), len(rows)))
    priority.extend(range(len(rows)))
    selected, seen, remaining = [], set(), MAX_CHARS
    for index in priority:
        if index in seen:
            continue
        if len(selected) >= MAX_BLOCKS or remaining <= 0:
            break
        seen.add(index)
        values = dict(rows[index])
        values['bbox'] = tuple(values.pop(key) for key in ('x0', 'top', 'x1', 'bottom'))
        values['text'] = values['text'][:remaining]
        remaining -= len(values['text'])
        selected.append(EvidenceBlock.model_validate(values))
    return sorted(selected, key=lambda block: (block.physical_page, block.paragraph_index))


def context(db_path: Path, document_id: UUID, anchors: list[UUID]) -> list[EvidenceBlock]:
    """Re-read cited originals first, then same-page neighbours and bounded remaining text."""
    anchors = list(dict.fromkeys(anchors))
    with closing(db.connect(db_path)) as conn:
        rows = conn.execute('SELECT * FROM evidence_blocks WHERE document_id=? ORDER BY physical_page,paragraph_index',
                            (str(document_id),)).fetchall()
    indices = {UUID(row['id']): index for index, row in enumerate(rows)}
    if set(anchors) - indices.keys():
        raise ValueError('引用证据缺失或不属于当前文件版本')
    if len(anchors) > MAX_BLOCKS or sum(len(rows[indices[key]]['text']) for key in anchors) > MAX_CHARS:
        raise ValueError('引用原文超过核查范围上限，请缩短条目范围')
    priority = sorted(indices[key] for key in anchors)
    for index in list(priority):
        for neighbour in (index-1, index+1):
            if 0 <= neighbour < len(rows) and rows[neighbour]['physical_page'] == rows[index]['physical_page']:
                priority.append(neighbour)
    priority.extend(range(len(rows)))
    selected, seen, remaining = [], set(), MAX_CHARS
    for index in priority:
        if index in seen:
            continue
        if len(selected) == MAX_BLOCKS or remaining <= 0:
            break
        seen.add(index)
        values = dict(rows[index])
        values['bbox'] = tuple(values.pop(key) for key in ('x0', 'top', 'x1', 'bottom'))
        values['text'] = values['text'][:remaining]
        remaining -= len(values['text'])
        selected.append(EvidenceBlock.model_validate(values))
    return sorted(selected, key=lambda block: (block.physical_page, block.paragraph_index))


def retrieve(db_path: Path, document_id: UUID, section: str = '', query: str = '') -> list[EvidenceBlock]:
    selected = []
    remaining = MAX_CHARS
    with closing(db.connect(db_path)) as conn:
        rows = conn.execute('SELECT * FROM evidence_blocks WHERE document_id=? ORDER BY physical_page,paragraph_index', (str(document_id),))
        for row in rows:
            if section and section.casefold() not in (row['section'] or '').casefold():
                continue
            if query and query.casefold() not in row['text'].casefold():
                continue
            if len(selected) == MAX_BLOCKS or remaining <= 0:
                break
            values = dict(row)
            values['bbox'] = tuple(values.pop(key) for key in ('x0', 'top', 'x1', 'bottom'))
            values['text'] = values['text'][:remaining]
            remaining -= len(values['text'])
            selected.append(EvidenceBlock.model_validate(values))
    return selected
