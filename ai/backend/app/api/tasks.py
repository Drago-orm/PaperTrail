"""Shared input and HTTP error mapping for research tasks."""
from contextlib import contextmanager

from fastapi import HTTPException
from pydantic import Field

from app.agents.client import ModelError
from app.schemas import Schema


class ResearchConditions(Schema):
    interest: str = Field(default='', max_length=1000)
    resources: str = Field(default='', max_length=1000)

    def conditions(self) -> dict[str, str]:
        return {key: getattr(self, key).replace('\r\n', '\n').strip() for key in ('interest', 'resources')}


@contextmanager
def task_errors():
    try:
        yield
    except ModelError as exc:
        raise HTTPException(503, str(exc)) from exc
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
