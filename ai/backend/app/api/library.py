import json
from collections import defaultdict
from datetime import date, timedelta
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from pydantic import JsonValue, ValidationError

from app import db
from app.config import Settings
from app.schemas import Document, Paper, Schema
from app.services.paper_deletion import delete_paper, deletion_plan
from app.services.storage import document_path

EDITABLE = db.PAPER_EDITABLE
LIBRARY_ENTRY = "id IN (SELECT library_id FROM paper_owners WHERE original_id=library_id)"
HISTORY_DAYS = 30
local_day = date.today


class LibraryPaper(Paper):
    removed: bool
    documents: list[Document]


class ReadingDay(Schema):
    date: date
    count: int


class ReadingActivity(Schema):
    daily: list[ReadingDay]
    unread: int
    reading: int
    read: int


def library_entries(conn, clauses, parameters):
    rows = conn.execute('SELECT * FROM papers WHERE ' + ' AND '.join(clauses)
                        + ' ORDER BY created_at DESC,id', parameters).fetchall()
    if not rows:
        return []
    # One batched query also picks up all attachments from merged records.
    documents = defaultdict(list)
    ids = json.dumps([row['id'] for row in rows])
    for doc in conn.execute('''SELECT o.library_id, d.* FROM documents d
            JOIN paper_owners o ON o.original_id=d.paper_id
            WHERE o.library_id IN (SELECT value FROM json_each(?))
            ORDER BY d.created_at DESC,d.id''', (ids,)):
        values = dict(doc)
        documents[values.pop('library_id')].append(Document.model_validate(values))
    return [LibraryPaper(**db.paper_values(row), removed=bool(row['removed']),
                         documents=documents[row['id']]) for row in rows]


def library_router(settings: Settings) -> APIRouter:
    router = APIRouter()

    @router.get('/api/papers', response_model=list[LibraryPaper])
    def list_papers(q: str = '', title: str = '', author: str = '', abstract: str = '',
                    keyword: str = '', tag: str = '', reading_status: str = '', removed: bool = False,
                    read_on: date | None = None):
        clauses = ['removed=?', LIBRARY_ENTRY]
        parameters: list[str | int] = [int(removed)]
        for column, value in [('title', title), ('authors', author), ('abstract', abstract),
                              ('keywords', keyword), ('tags', tag), ('reading_status', reading_status)]:
            if value:
                clauses.append(f'{column}=?' if column == 'reading_status' else f'instr(lower({column}),lower(?))>0')
                parameters.append(value)
        if q:
            clauses.append("instr(lower(title||authors||abstract||keywords||tags),lower(?))>0")
            parameters.append(q)
        if read_on:
            clauses.append('id IN (SELECT library_id FROM library_readings WHERE read_on=?)')
            parameters.append(read_on.isoformat())
        with db.transaction(settings.db_path, write=False) as conn:
            return library_entries(conn, clauses, parameters)

    @router.get('/api/papers/{paper_id}', response_model=LibraryPaper)
    def read_paper(paper_id: UUID):
        with db.transaction(settings.db_path, write=False) as conn:
            rows = library_entries(conn, ('id=?', LIBRARY_ENTRY), (str(paper_id),))
        if not rows:
            raise HTTPException(404, '文献不存在或已合并')
        return rows[0]

    @router.put('/api/documents/{document_id}/reading-day')
    def record_reading(document_id: UUID, progress: Literal['reading', 'read'] | None = None):
        today = local_day().isoformat()
        with db.transaction(settings.db_path) as conn:
            doc = conn.execute('''SELECT d.paper_id, o.library_id FROM documents d
                JOIN paper_owners o ON o.original_id=d.paper_id WHERE d.id=?''', (str(document_id),)).fetchone()
            if doc is None:
                raise HTTPException(404, '文档不存在')
            conn.execute('''INSERT INTO reading_days(read_on,paper_id) VALUES (?,?)
                            ON CONFLICT(read_on,paper_id) DO NOTHING''', (today, doc['paper_id']))
            if progress:
                conn.execute("""UPDATE papers SET reading_status=? WHERE id=? AND removed=0
                    AND (reading_status='unread' OR (reading_status='reading' AND ?='read'))""",
                    (progress, doc['library_id'], progress))
            status = conn.execute('SELECT reading_status FROM papers WHERE id=?', (doc['library_id'],)).fetchone()[0]
        return {'date': today, 'paper_id': doc['library_id'], 'reading_status': status}

    @router.get('/api/reading-activity')
    def reading_activity() -> ReadingActivity:
        today = local_day()
        start = today - timedelta(days=HISTORY_DAYS - 1)
        with db.transaction(settings.db_path, write=False) as conn:
            counts = dict(conn.execute('''SELECT read_on, count(*) FROM library_readings
                WHERE read_on BETWEEN ? AND ? GROUP BY read_on''', (start.isoformat(), today.isoformat())))
            statuses = dict(conn.execute(f'''SELECT reading_status, count(*) FROM papers
                WHERE removed=0 AND {LIBRARY_ENTRY} GROUP BY reading_status'''))
        days = (start + timedelta(days=i) for i in range(HISTORY_DAYS))
        return ReadingActivity(
            daily=[ReadingDay(date=day, count=counts.get(day.isoformat(), 0)) for day in days],
            unread=statuses.get('unread', 0), reading=statuses.get('reading', 0), read=statuses.get('read', 0),
        )

    @router.patch('/api/papers/{paper_id}', response_model=Paper)
    def edit_paper(paper_id: UUID, metadata: dict[str, JsonValue]):
        if set(metadata) - set(EDITABLE):
            raise HTTPException(422, '包含不可编辑字段')
        with db.transaction(settings.db_path) as conn:
            row = conn.execute('SELECT * FROM papers WHERE id=?', (str(paper_id),)).fetchone()
            if row is None:
                raise HTTPException(404, '文献不存在')
            if conn.execute("SELECT 1 FROM merge_events WHERE secondary_paper_id=? AND status='applied'", (str(paper_id),)).fetchone():
                raise HTTPException(409, '该条目已合并，请编辑主条目或先撤销合并')
            try:
                paper = Paper.model_validate({**db.paper_values(row), **metadata})
            except ValidationError as exc:
                raise HTTPException(422, '元数据类型或阅读状态无效') from exc
            db.update_metadata(conn, str(paper_id), paper.model_dump(include=set(EDITABLE)))
        return paper

    @router.put('/api/papers/{paper_id}/visibility')
    def visibility(paper_id: UUID, removed: bool):
        with db.transaction(settings.db_path) as conn:
            if conn.execute("SELECT 1 FROM merge_events WHERE secondary_paper_id=? AND status='applied'", (str(paper_id),)).fetchone():
                raise HTTPException(409, '该条目已合并，请操作主条目或先撤销合并')
            if conn.execute('UPDATE papers SET removed=? WHERE id=?', (int(removed), str(paper_id))).rowcount != 1:
                raise HTTPException(404, '文献不存在')
        return {'removed': removed}

    @router.get('/api/papers/{paper_id}/deletion')
    def preview_deletion(paper_id: UUID):
        try:
            with db.transaction(settings.db_path, write=False) as conn:
                return deletion_plan(conn, paper_id)[0]
        except LookupError as exc:
            raise HTTPException(404, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc

    @router.delete('/api/papers/{paper_id}')
    def permanently_delete(paper_id: UUID, confirmation_token: str):
        try:
            return delete_paper(settings, paper_id, confirmation_token)
        except LookupError as exc:
            raise HTTPException(404, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        except OSError as exc:
            raise HTTPException(500, '文件清理未完成，请检查文件占用和数据目录权限，再刷新移除区') from exc

    @router.get('/api/documents/{document_id}/file')
    def file(document_id: UUID):
        try:
            path = document_path(settings.db_path, settings.data_dir, document_id)
        except (LookupError, FileNotFoundError) as exc:
            raise HTTPException(404, str(exc)) from exc
        return FileResponse(path, media_type='application/pdf', filename=f'{document_id}.pdf', content_disposition_type='inline')

    return router
