"""What the agents answer, read and checked by code (spec §3, P-15).

Every agent ends with one JSON object. Code parses it strictly (unknown keys, wrong types and sizes fail the
attempt, so the runner retries), and then checks every citation: the evidence label must belong to this
evaluation and the quote must appear in that evidence's text exactly — case, Unicode and inner spacing all count.
A fact with any citation that fails is not saved; a validation flag says why. Model severity and confidence are
suggestions only.
"""
from __future__ import annotations

import json
import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

FACT_KINDS = ('REQUIREMENT', 'CONSTRAINT', 'RISK', 'BEHAVIOUR', 'COVERAGE_GAP', 'CONFLICT')


class OutputInvalid(Exception):
    """The agent's answer is not the JSON its step needs (the step attempt fails and may be retried)."""


class Strict(BaseModel):
    model_config = ConfigDict(extra='forbid')


class Citation(Strict):
    evidence: str = Field(pattern=r'^E[1-9][0-9]{0,5}$')
    quote: str = Field(min_length=1, max_length=2000)


class FactOut(Strict):
    statement: str = Field(min_length=1, max_length=2000)
    kind: Literal['REQUIREMENT', 'CONSTRAINT', 'RISK', 'BEHAVIOUR', 'COVERAGE_GAP', 'CONFLICT']
    confidence: float = Field(ge=0, le=1)
    citations: list[Citation] = Field(min_length=1, max_length=10)


class LensOut(Strict):
    facts: list[FactOut] = Field(default_factory=list, max_length=40)


class ChangeOut(Strict):
    summary: str = Field(min_length=1, max_length=4000)
    changedFunctions: list[str] = Field(default_factory=list, max_length=100)
    changedRoutes: list[str] = Field(default_factory=list, max_length=100)
    changedTables: list[str] = Field(default_factory=list, max_length=100)
    components: list[str] = Field(default_factory=list, max_length=50)
    facts: list[FactOut] = Field(max_length=40)      # the impact findings; required, so leaving them out fails the attempt


class CandidateOut(Strict):
    title: str = Field(min_length=1, max_length=300)
    statement: str = Field(min_length=1, max_length=4000)
    category: str = Field(min_length=1, max_length=100)
    suggestedSeverity: Literal['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']
    verificationIntent: str = Field(min_length=1, max_length=2000)
    acceptanceCriteria: list[str] = Field(min_length=1, max_length=20)
    affectedComponents: list[str] = Field(default_factory=list, max_length=30)
    affectedApis: list[str] = Field(default_factory=list, max_length=30)
    facts: list[str] = Field(min_length=1, max_length=50)      # F1, F2 … as shown to the writer
    confidence: float = Field(ge=0, le=1)


class WriterOut(Strict):
    candidates: list[CandidateOut] = Field(default_factory=list, max_length=60)


class CriticFlag(Strict):
    candidate: str = Field(pattern=r'^C[1-9][0-9]{0,3}$')
    kind: Literal['VAGUE', 'NOT_ATOMIC', 'CONFLICT', 'QUESTION', 'DUPLICATE']
    detail: str = Field(min_length=1, max_length=2000)
    drop: bool = False


class CriticOut(Strict):
    flags: list[CriticFlag] = Field(default_factory=list, max_length=200)


def parse(text: object, schema: type[BaseModel]) -> BaseModel:
    """The one JSON object in an answer (a ```json fence is allowed), validated against `schema`."""
    if not isinstance(text, str):
        text = ''.join(p.get('text', '') if isinstance(p, dict) else str(p) for p in text) if isinstance(text, list) else str(text)
    fenced = re.search(r'```(?:json)?\s*(\{.*\})\s*```', text, re.DOTALL)
    candidate = fenced.group(1) if fenced else text[text.find('{'): text.rfind('}') + 1] if '{' in text else ''
    try:
        return schema.model_validate(json.loads(candidate))
    except ValidationError as error:     # a ValueError too, so it is caught first
        raise OutputInvalid(f'The answer is not the expected JSON ({_problems(error)}).') from error
    except ValueError as error:
        raise OutputInvalid('The answer is not the expected JSON (no readable JSON object).') from error


def _problems(error: ValidationError) -> str:
    """Where and why, for the retry: never the values, and field names cut to plain characters (a model can invent them)."""
    def where(location) -> str:
        return '.'.join(re.sub(r'[^A-Za-z0-9_]', '', str(part))[:40] for part in location) or 'answer'
    found = error.errors(include_url=False, include_input=False, include_context=False)
    return '; '.join(f"{where(e['loc'])}: {e['msg']}" for e in found[:3])[:240]


def check_citations(fact: FactOut, evidence: dict) -> str | None:
    """None when every citation names this evaluation's evidence and its quote is in that text exactly; else why not."""
    for citation in fact.citations:
        item = evidence.get(citation.evidence)
        if item is None:
            return f'cites {citation.evidence}, which this evaluation never saw'
        if citation.quote not in item.content:
            return f'quotes text that is not in {citation.evidence} exactly: "{citation.quote[:120]}"'
    return None


def normalized(text: str) -> str:
    """For spotting duplicate candidates only (never for citations): case and spacing folded."""
    return ' '.join(text.lower().split())
