"""Deterministic text extraction. Paper text is never executed as instructions."""

from contextlib import closing
import hashlib
from io import BytesIO
import re
from threading import Lock
from typing import Literal
from uuid import UUID

import pdfplumber
from pdfplumber.utils import cluster_objects
from pydantic import BaseModel, Field

from app import db
from app.config import Settings
from app.schemas import Document, EvidenceBlock, Paper
from app.services.pdf_metadata import AI_TEXT_LIMIT, MetadataField, MetadataPreview, inspect_metadata, suggest_metadata
from app.services.storage import document_path, store_document

MAX_BYTES = 20 * 1024 * 1024
MAX_PAGES = 200
PARSER_VERSION = f"papertrail-lines-2/pdfplumber-{pdfplumber.__version__}"
IMPORT_LOCK = Lock()


class ImportRejected(ValueError):
    def __init__(self, message: str, status_code: int = 422):
        super().__init__(message)
        self.status_code = status_code


class ParseReport(BaseModel):
    status: Literal['parsed', 'limited', 'failed']
    scope: str = '仅文字行候选；启发式顺序，不保证通用版式或图表解析'
    parser_version: str = PARSER_VERSION
    page_count: int | None = None
    extracted_pages: list[int] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)
    error: str | None = None
    metadata_candidates: dict[str, str | None] = Field(default_factory=dict)
    metadata: MetadataPreview = Field(default_factory=MetadataPreview)


class ImportResult(BaseModel):
    document: Document
    reused: bool
    report: ParseReport
    evidence: list[EvidenceBlock]


def ordered_lines(page, words):
    rows = [sorted(row, key=lambda word: word['x0']) for row in cluster_objects(words, 'top', 3)]
    if not rows:
        return [], False, 0

    tops = [min(word['top'] for word in row) for row in rows]
    min_gap = max(8, page.width * .013)
    gaps = [[(left['x1'], right['x0']) for left, right in zip(row, row[1:])
             if right['x0'] - left['x1'] >= min_gap] for row in rows]
    best = None
    # One gutter must recur across at least three rows. Separate sections with a large vertical gap.
    for x in range(round(page.width * .38), round(page.width * .62) + 1, 2):
        bands = []
        anchors = []
        for index, row_gaps in enumerate(gaps):
            if not any(left <= x <= right for left, right in row_gaps):
                continue
            if anchors and tops[index] - tops[anchors[-1]] > 132:
                if len(anchors) >= 3:
                    bands.append(anchors)
                anchors = []
            anchors.append(index)
        if len(anchors) >= 3:
            bands.append(anchors)
        if not bands:
            continue
        crossings = sum(any(word['x0'] < x < word['x1'] for word in rows[i])
                        for band in bands for i in range(band[0], band[-1] + 1))
        score = (sum(map(len, bands)), -crossings, -abs(x - page.width / 2))
        if best is None or score > best[0]:
            best = score, x, bands

    def line(row):
        return (' '.join(word['text'] for word in row),
                (row[0]['x0'], min(word['top'] for word in row),
                 max(word['x1'] for word in row), max(word['bottom'] for word in row)))

    def ambiguous(index):
        return any(left <= page.width * .62 and right >= page.width * .38
                   and right - left > page.width * .10 for left, right in gaps[index])

    lines, skipped = [], 0

    def append_full(start, stop):
        nonlocal skipped
        for index in range(start, stop):
            if ambiguous(index):
                skipped += 1
            else:
                lines.append(line(rows[index]))

    if best is None:
        append_full(0, len(rows))
        return lines, False, skipped

    _, gutter, bands = best

    def one_side(index):
        return all(word['x1'] <= gutter for word in rows[index]) or rows[index][0]['x0'] >= gutter

    cursor = 0
    for band in bands:
        start, end = band[0], band[-1]
        while start > cursor and tops[start] - tops[start - 1] < 26 and one_side(start - 1):
            start -= 1
        while end + 1 < len(rows) and tops[end + 1] - tops[end] < 26 and one_side(end + 1):
            end += 1
        append_full(cursor, start)
        left_lines, right_lines = [], []
        for index in range(start, end + 1):
            row = rows[index]
            if any(word['x0'] < gutter < word['x1'] for word in row) or (
                not one_side(index) and not any(left <= gutter <= right for left, right in gaps[index])
            ) or any(
                right - left > page.width * .10 and not left <= gutter <= right for left, right in gaps[index]
            ):
                skipped += 1
                continue
            left, right = [w for w in row if w['x1'] <= gutter], [w for w in row if w['x0'] >= gutter]
            if left:
                left_lines.append(line(left))
            if right:
                right_lines.append(line(right))
        lines.extend(left_lines)
        lines.extend(right_lines)
        cursor = end + 1
    append_full(cursor, len(rows))
    return lines, True, skipped


def inspect_pdf(stream, document_id: UUID) -> tuple[ParseReport, list[EvidenceBlock]]:
    report = ParseReport(status="failed")
    blocks = []
    try:
        with pdfplumber.open(stream, strict_metadata=True) as pdf:
            report.page_count = len(pdf.pages)
            if not 0 < report.page_count <= MAX_PAGES:
                report.error = f"PDF 页数须为 1—{MAX_PAGES}，未提取"
                if report.page_count == 0:
                    report.page_count = None
                return report, []
            report.metadata = inspect_metadata(pdf)
            for field, key in (('title', 'title'), ('authors', 'author')):
                candidates = report.metadata.candidates.get(field, [])
                report.metadata_candidates[key] = '; '.join(candidates[0].values) if candidates else None
            for page in pdf.pages:
                number = page.page_number
                if page.rotation:
                    report.warnings.append(f"第 {number} 页旋转，未提取；尚不支持可靠旋转定位")
                    continue
                words = page.extract_words()
                if not words:
                    report.warnings.append(f"第 {number} 页无可提取文字（可能为空白或扫描页）；未执行 OCR")
                    continue
                tables = page.find_tables()
                if page.images or tables:
                    report.warnings.append(f"第 {number} 页含图像或表格，跳过检测到的表格，不保证图表内容")
                for table in tables:
                    x0, top, x1, bottom = table.bbox
                    words = [word for word in words if not (
                        word['x0'] < x1 and word['x1'] > x0 and word['top'] < bottom and word['bottom'] > top)]
                lines, columns, skipped = ordered_lines(page, words)
                if columns:
                    report.warnings.append(f"第 {number} 页按确认的列间空白提取，双栏范围按先左后右阅读")
                if skipped:
                    report.warnings.append(f"第 {number} 页跳过 {skipped} 行顺序难以确定的文字")
                section = None
                page_blocks = []
                for index, (text, bbox) in enumerate(lines):
                    text = text.strip()
                    if not text:
                        continue
                    if re.match(r'^(?:\d+(?:\.\d+)*\s+|Abstract\b|Introduction\b|Conclusion\b|References\b)', text, re.I):
                        section = text
                    page_blocks.append(EvidenceBlock(
                        document_id=document_id, physical_page=number, section=section,
                        paragraph_index=index, text=text,
                        bbox=bbox,
                        page_width=page.width, page_height=page.height,
                    ))
                if page_blocks:
                    blocks.extend(page_blocks)
                    report.extracted_pages.append(number)
                page.close()
            report.status = "limited" if report.warnings else "parsed"
            if not blocks:
                report.status = "failed"
                report.error = "没有可可靠定位的文字证据；请查看逐页限制，扫描件需要 OCR"
    except Exception as exc:
        # Parsing errors are persisted and returned, never converted to success.
        report.status = "failed"
        report.error = f"PDF 解析失败（{type(exc).__name__}）；文件可能损坏、加密或含不支持的结构"
        report.extracted_pages = []
        blocks = []
    return report, blocks


def get_result(settings: Settings, document_id: UUID, reused: bool = False) -> ImportResult:
    with closing(db.connect(settings.db_path)) as conn:
        conn.execute('BEGIN')
        row = conn.execute('SELECT * FROM documents WHERE id=?', (str(document_id),)).fetchone()
        if row is None:
            raise LookupError('文档不存在')
        saved = conn.execute('SELECT report_json FROM parse_reports WHERE document_id=?', (str(document_id),)).fetchone()
        if saved is None:
            raise LookupError('文档尚无解析报告')
        report = ParseReport.model_validate_json(saved[0])
        evidence = []
        for item in conn.execute('SELECT * FROM evidence_blocks WHERE document_id=? ORDER BY physical_page,paragraph_index', (str(document_id),)):
            values = dict(item)
            values['bbox'] = tuple(values.pop(key) for key in ('x0', 'top', 'x1', 'bottom'))
            evidence.append(EvidenceBlock.model_validate(values))
    document_path(settings.db_path, settings.data_dir, document_id)
    return ImportResult(document=Document.model_validate(dict(row)), reused=reused, report=report, evidence=evidence)


def recoverable(conn, document_id: UUID):
    row = conn.execute('''SELECT parse_status, sha256,
        EXISTS(SELECT 1 FROM evidence_blocks WHERE document_id=documents.id) AS has_evidence
        FROM documents WHERE id=?''', (str(document_id),)).fetchone()
    if row is None:
        raise ImportRejected('文档不存在', 404)
    if row['parse_status'] != 'failed' or row['has_evidence']:
        raise ImportRejected('仅可重新提取解析失败且没有证据的文件版本', 409)
    return row['sha256']


def save_parse(settings, document_id, report, blocks, *, recovery=False, new_paper_id=None):
    with db.transaction(settings.db_path) as conn:
        if recovery:
            recoverable(conn, document_id)
        for block in blocks:
            conn.execute('''INSERT INTO evidence_blocks
                (id,document_id,physical_page,printed_page,section,paragraph_index,text,x0,top,x1,bottom,page_width,page_height,rotation)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
                (str(block.id), str(document_id), block.physical_page, block.printed_page, block.section,
                 block.paragraph_index, block.text, *block.bbox, block.page_width, block.page_height, block.rotation))
        conn.execute('UPDATE documents SET page_count=?,parse_status=?,parse_version=? WHERE id=?',
                     (report.page_count, 'failed' if report.status == 'failed' else 'parsed', report.parser_version, str(document_id)))
        conn.execute('''INSERT INTO parse_reports VALUES (?,?)
            ON CONFLICT(document_id) DO UPDATE SET report_json=excluded.report_json''',
            (str(document_id), report.model_dump_json()))
        if new_paper_id is not None and (values := report.metadata.fill_values()):
            db.update_metadata(conn, str(new_paper_id), values)


def original_pdf(settings: Settings, document_id: UUID, sha256: str) -> BytesIO:
    with document_path(settings.db_path, settings.data_dir, document_id).open('rb') as stream:
        content = stream.read(MAX_BYTES + 1)
    if len(content) > MAX_BYTES or hashlib.sha256(content).hexdigest() != sha256:
        raise ImportRejected('原文件内容已变化，无法按原版本提取', 409)
    return BytesIO(content)


def metadata_source(settings: Settings, document_id: UUID):
    with closing(db.connect(settings.db_path)) as conn:
        row = conn.execute('''SELECT p.*, d.sha256 FROM documents d
            JOIN paper_owners o ON o.original_id=d.paper_id JOIN papers p ON p.id=o.library_id
            WHERE d.id=?''', (str(document_id),)).fetchone()
    if row is None:
        raise ImportRejected('当前 PDF 附件不存在，请重新选择文件版本', 404)
    try:
        return original_pdf(settings, document_id, row['sha256']), db.paper_values(row)
    except FileNotFoundError as exc:
        raise ImportRejected('原 PDF 文件缺失，无法读取元数据', 404) from exc


def preview_metadata(settings: Settings, document_id: UUID, fields: list[MetadataField] | None = None) -> MetadataPreview:
    content, saved = metadata_source(settings, document_id)
    try:
        with pdfplumber.open(content, strict_metadata=True) as pdf:
            local = inspect_metadata(pdf)
            if fields is None:
                return local
            first_page = (pdf.pages[0].extract_text() or '')[:AI_TEXT_LIMIT] if pdf.pages else ''
    except Exception as exc:
        return MetadataPreview(error=f'PDF 元数据读取失败（{type(exc).__name__}）')
    if not first_page.strip():
        return MetadataPreview(error='首页没有可选文字，请使用文字型 PDF。本次未调用模型。')
    available = local.fill_values()
    missing = [field for field in fields if field not in available and (
        not saved[field].strip() if field == 'title' else not any(value.strip() for value in saved[field])
    )]
    if not missing:
        return MetadataPreview(error='所选字段已有内容或可用本地规则补填。本次未调用模型。')
    return suggest_metadata(settings, first_page, missing)


def reextract_pdf(settings: Settings, document_id: UUID) -> ImportResult:
    with IMPORT_LOCK:
        with closing(db.connect(settings.db_path)) as conn:
            sha256 = recoverable(conn, document_id)
        report, blocks = inspect_pdf(original_pdf(settings, document_id, sha256), document_id)
        save_parse(settings, document_id, report, blocks, recovery=True)
        return get_result(settings, document_id)


def import_pdf(settings: Settings, stream, filename: str, paper_id: UUID | None = None) -> ImportResult:
    digest = hashlib.sha256()
    size = 0
    stream.seek(0)
    header = stream.read(5)
    if header != b'%PDF-':
        raise ImportRejected('文件内容不是 PDF', 415)
    stream.seek(0)
    while chunk := stream.read(1024 * 1024):
        size += len(chunk)
        if size > MAX_BYTES:
            raise ImportRejected('PDF 超过 20 MiB 上限', 413)
        digest.update(chunk)
    stream.seek(0)
    with IMPORT_LOCK:
        with closing(db.connect(settings.db_path)) as conn:
            if paper_id is not None and conn.execute('SELECT id FROM papers WHERE id=?', (str(paper_id),)).fetchone() is None:
                raise ImportRejected('指定文献不存在', 404)
            existing = conn.execute('SELECT * FROM documents WHERE sha256=?', (digest.hexdigest(),)).fetchone()
            saved = conn.execute('SELECT document_id FROM parse_reports WHERE document_id=?', (existing['id'],)).fetchone() if existing else None
        created_paper = False
        if existing:
            # Reuse the original owning paper/document; never silently reparent it.
            if saved:
                return get_result(settings, UUID(existing['id']), reused=True)
            document = Document.model_validate(dict(existing))
        else:
            created_paper = paper_id is None
            if created_paper:
                paper_id = db.create_paper(settings.db_path, Paper()).id
            try:
                document = store_document(settings.db_path, settings.data_dir, paper_id, stream, filename)
            except BaseException:
                if created_paper:
                    with db.transaction(settings.db_path) as conn:
                        conn.execute('DELETE FROM papers WHERE id=?', (str(paper_id),))
                raise
        report, blocks = inspect_pdf(document_path(settings.db_path, settings.data_dir, document.id), document.id)
        save_parse(settings, document.id, report, blocks, new_paper_id=document.paper_id if created_paper else None)
        return get_result(settings, document.id, reused=existing is not None)
