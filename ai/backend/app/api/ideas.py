from contextlib import closing
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field

from app import db
from app.agents.ideas import IdeaDraft, SourceChoice
from app.api.tasks import ResearchConditions, task_errors
from app.schemas import Schema
from app.services import ideas


class GenerateRequest(ResearchConditions):
    sources: list[SourceChoice] = Field(min_length=1, max_length=6)


class SaveRequest(Schema):
    draft: IdeaDraft
    base_idea_id: UUID | None = None
    status: Literal['draft','confirmed','testing','archived'] = 'draft'


def ideas_router(settings):
    router = APIRouter()

    @router.post('/api/documents/{document_id}/idea-runs', status_code=202)
    def generate_from_paper(document_id: UUID, request: ResearchConditions, http_request: Request):
        with task_errors():
            conditions = request.conditions()
            conditions['idea_focus'] = 'future_work_conclusion'
            return http_request.app.state.reading_worker.start(
                document_id, 'live', '', '', conditions=conditions, revise=False, include_idea=True, paper_idea=True,
            )

    @router.get('/api/idea-sources')
    def sources():
        try:
            return ideas.available(settings)
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc

    @router.post('/api/idea-runs', status_code=202)
    def generate(request: GenerateRequest, http_request: Request):
        with task_errors():
            return http_request.app.state.reading_worker.start_idea(request.sources, request.conditions())

    @router.get('/api/ideas')
    def listing(q: str = '', status: Literal['','draft','confirmed','testing','archived'] = ''):
        return ideas.listing(settings,q,status)

    @router.get('/api/ideas/{idea_id}')
    def detail(idea_id: UUID):
        with closing(db.connect(settings.db_path)) as conn:
            row = conn.execute('SELECT * FROM ideas WHERE id=?',(str(idea_id),)).fetchone()
            if row is None:
                raise HTTPException(404,'Idea版本不存在')
            return ideas.view(conn,row)

    @router.get('/api/ideas/{idea_id}/versions')
    def versions(idea_id: UUID):
        with closing(db.connect(settings.db_path)) as conn:
            root = conn.execute('SELECT root_id FROM ideas WHERE id=?',(str(idea_id),)).fetchone()
            if root is None:
                raise HTTPException(404,'Idea版本不存在')
            return [ideas.view(conn,row) for row in conn.execute('SELECT * FROM ideas WHERE root_id=? ORDER BY version DESC',(root['root_id'],))]

    @router.post('/api/ideas', status_code=201)
    def save(request: SaveRequest):
        try:
            idea = ideas.save(settings,request.draft,request.base_idea_id,request.status)
            with closing(db.connect(settings.db_path)) as conn:
                return ideas.view(conn,conn.execute('SELECT * FROM ideas WHERE id=?',(str(idea.id),)).fetchone())
        except LookupError as exc:
            raise HTTPException(404,str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(409,str(exc)) from exc
    return router
