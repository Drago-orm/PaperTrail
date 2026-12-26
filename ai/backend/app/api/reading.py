from contextlib import closing
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field

from app import db
from app.agents import assistant
from app.api.tasks import ResearchConditions, task_errors
from app.config import Settings
from app.schemas import Note, Run, Schema
from app.services.reading_runs import get_run, list_notes, run_from_row, save_manual


class ReadingRequest(Schema):
    mode: Literal['live', 'replay'] = 'live'
    section: str = Field(default='', max_length=200)
    query: str = Field(default='', max_length=200)


class ManualRequest(Schema):
    base_note_id: UUID
    changes: dict[UUID, str]


class VerificationRequest(Schema):
    base_note_id: UUID
    revise: bool = True


class WorkflowRequest(ReadingRequest, ResearchConditions):
    mode: Literal['live'] = 'live'
    revise: bool = True
    include_idea: bool = True


def reading_router(settings: Settings) -> APIRouter:
    router = APIRouter()

    @router.post('/api/research/questions')
    def ask_library(question: assistant.LibraryQuestion):
        with task_errors():
            return assistant.library_answer(settings, question)

    @router.post('/api/documents/{document_id}/assistant')
    def attach_document(document_id: UUID):
        with task_errors():
            attachment = assistant.attach(settings, document_id)
            missing, errors = settings.model_status()
            return {
                'attachment_id': attachment.id, 'title': attachment.title,
                'pages': len({row['physical_page'] for row in attachment.lines}),
                'page_count': attachment.page_count, 'configured': not missing and not errors,
            }

    @router.post('/api/documents/{document_id}/assistant/questions')
    def ask_document(document_id: UUID, question: assistant.Question):
        with task_errors():
            return assistant.answer(settings, document_id, question)

    @router.post('/api/documents/{document_id}/workflow-runs', response_model=Run, status_code=202)
    def workflow(document_id: UUID, request: WorkflowRequest, http_request: Request):
        with task_errors():
            return http_request.app.state.reading_worker.start(
                document_id, 'live', request.section.strip(), request.query.strip(),
                revise=request.revise, conditions=request.conditions(), include_idea=request.include_idea,
            )

    @router.post('/api/workflow-runs/{run_id}/retry', response_model=Run, status_code=202)
    def retry(run_id: UUID, http_request: Request):
        with task_errors():
            return http_request.app.state.reading_worker.retry_workflow(run_id)

    @router.post('/api/documents/{document_id}/verification-runs', response_model=Run, status_code=202)
    def verify(document_id: UUID, request: VerificationRequest, http_request: Request):
        with task_errors():
            return http_request.app.state.reading_worker.start(document_id, 'live', '', '', request.base_note_id, request.revise)

    @router.post('/api/documents/{document_id}/reading-runs', response_model=Run, status_code=202)
    def start(document_id: UUID, request: ReadingRequest, http_request: Request):
        with task_errors():
            return http_request.app.state.reading_worker.start(document_id, request.mode, request.section, request.query)

    @router.get('/api/documents/{document_id}/reading-runs', response_model=list[Run])
    def runs(document_id: UUID):
        with closing(db.connect(settings.db_path)) as conn:
            return [run_from_row(row) for row in conn.execute("SELECT * FROM runs WHERE document_id=? AND json_extract(input_scope,'$.parent_run_id') IS NULL ORDER BY created_at DESC LIMIT 20", (str(document_id),))]

    @router.get('/api/reading-runs/{run_id}', response_model=Run)
    def status(run_id: UUID):
        try:
            return get_run(settings, run_id)
        except LookupError as exc:
            raise HTTPException(404, str(exc)) from exc

    @router.get('/api/documents/{document_id}/notes', response_model=list[Note])
    def notes(document_id: UUID):
        return list_notes(settings, document_id)

    @router.post('/api/documents/{document_id}/notes', response_model=Note, status_code=201)
    def edit(document_id: UUID, request: ManualRequest):
        try:
            return save_manual(settings, document_id, request.base_note_id, request.changes)
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc

    return router
