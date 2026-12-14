"""Focused, grounded article analysis for the paper-to-Idea path only."""
import json
from typing import Literal
from uuid import UUID

from pydantic import Field, model_validator

from app.agents import reading, verification
from app.config import PROJECT_ROOT
from app.schemas import AnalysisItem, EvidenceQuote, Schema

PROMPT_VERSION = 'paper-reading-v1'
FIELDS = ('method', 'conclusion', 'limitation', 'future_work')
VERIFICATION_PROMPT_VERSION = 'paper-verification-v1'


class PaperItem(Schema):
    field: Literal['method', 'conclusion', 'limitation', 'future_work']
    content_type: Literal['author_statement', 'system_analysis']
    content: str = Field(min_length=1, max_length=1500)
    verification_status: Literal['unchecked', 'not_reported'] = 'unchecked'
    evidence_ids: list[UUID] = Field(default_factory=list, max_length=4)


class PaperReadingOutput(Schema):
    items: list[PaperItem] = Field(min_length=4, max_length=4)

    @model_validator(mode='after')
    def fields_match(self):
        if {item.field for item in self.items} != set(FIELDS):
            raise ValueError('文章 Idea 分析必须覆盖方法、结论、局限和未来工作')
        return self


def read(settings, evidence):
    system = (PROJECT_ROOT / f'prompts/{PROMPT_VERSION}.md').read_text(encoding='utf-8')
    system += '\nJSON Schema:\n' + json.dumps(PaperReadingOutput.model_json_schema(), ensure_ascii=False)
    context = [{'id': str(block.id), 'physical_page': block.physical_page, 'section': block.section, 'text': block.text} for block in evidence]
    return reading.complete(settings, system, json.dumps({'paper_content': context}, ensure_ascii=False),
                            timeout_seconds=reading.READING_TIMEOUT_SECONDS)


def validate_output(content, evidence):
    items = PaperReadingOutput.model_validate_json(content).items
    return reading.validate_items([AnalysisItem(**item.model_dump(), quotes=original_quotes(item.evidence_ids, evidence))
                                  for item in items], evidence)


def original_quotes(keys, evidence):
    sources = {block.id: block.text for block in evidence}
    if len(set(keys)) != len(keys) or set(keys) - sources.keys():
        raise ValueError('分析引用的证据ID不存在于本次原文或重复')
    return [EvidenceQuote(evidence_id=key, text=sources[key][:1200]) for key in keys]


class PaperVerdict(Schema):
    item_id: UUID
    status: Literal['supported', 'partially_supported', 'unsupported', 'not_reported', 'unchecked']
    reason: str = Field(min_length=1, max_length=1500)
    evidence_ids: list[UUID] = Field(default_factory=list, max_length=4)


class PaperVerdicts(Schema):
    items: list[PaperVerdict] = Field(min_length=1, max_length=14)


def request_verification(settings, items, evidence):
    system = (PROJECT_ROOT / f'prompts/{VERIFICATION_PROMPT_VERSION}.md').read_text(encoding='utf-8')
    system += '\nJSON Schema:\n' + json.dumps(PaperVerdicts.model_json_schema(), ensure_ascii=False)
    payload = {'claims': [item.model_dump(mode='json') for item in items],
               'paper_content': [{'id': str(block.id), 'physical_page': block.physical_page, 'text': block.text} for block in evidence]}
    return verification.complete(settings, system, json.dumps(payload, ensure_ascii=False))


def validate_verification(content, items, evidence):
    verdicts = PaperVerdicts.model_validate_json(content).items
    payload = {'items': [verification.Verdict(**verdict.model_dump(),
                       quotes=original_quotes(verdict.evidence_ids, evidence)).model_dump(mode='json') for verdict in verdicts]}
    return verification.validate(json.dumps(payload, ensure_ascii=False), items, evidence)
