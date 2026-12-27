"""Five source-bound writing strategies, not imitation paragraphs."""
from typing import Literal

from pydantic import Field, model_validator

from app.agents.client import complete
from app.agents.reading import ReadingItem, validate_items
from app.schemas import AnalysisItem, EvidenceBlock, Schema

PROMPT_VERSION = 'writing-v1'
FIELDS = ('problem_introduction', 'contribution_organization', 'method_explanation', 'experiment_arrangement', 'limitation_discussion')


class WritingItem(ReadingItem):
    field: Literal['problem_introduction', 'contribution_organization', 'method_explanation', 'experiment_arrangement', 'limitation_discussion']


class WritingOutput(Schema):
    items: list[WritingItem] = Field(min_length=5, max_length=5)

    @model_validator(mode='after')
    def check_fields(self):
        if {item.field for item in self.items} != set(FIELDS):
            raise ValueError('写作分析必须恰好覆盖五个字段')
        return self


def validate_output(content: str, evidence: list[EvidenceBlock]) -> list[AnalysisItem]:
    return validate_items(WritingOutput.model_validate_json(content).items, evidence)
