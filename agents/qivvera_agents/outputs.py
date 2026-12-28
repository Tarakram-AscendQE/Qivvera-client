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
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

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


class DeclaredOut(Strict):
    """What a developer's spec file says about this change, and what the analyst saw of it. A claim: never a fact,
    so it can never become an obligation. Code checks the path and the quote (spec_files.check_declared)."""
    path: str = Field(min_length=1, max_length=500)
    quote: str = Field(min_length=1, max_length=300)
    status: Literal['SEEN_IN_CODE', 'NOT_SEEN', 'DIFFERS', 'NOT_CHECKED']
    note: str = Field(default='', max_length=500)


class ChangeOut(Strict):
    summary: str = Field(min_length=1, max_length=4000)
    changedFunctions: list[str] = Field(default_factory=list, max_length=100)
    changedRoutes: list[str] = Field(default_factory=list, max_length=100)
    changedTables: list[str] = Field(default_factory=list, max_length=100)
    components: list[str] = Field(default_factory=list, max_length=50)
    facts: list[FactOut] = Field(max_length=40)      # the impact findings; required, so leaving them out fails the attempt
    declaredIntent: list[DeclaredOut] = Field(default_factory=list, max_length=20)      # only asked for when a spec matches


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
    changes: list[str] = Field(default_factory=list, max_length=30)   # X1, X2 … the changed items this is about; optional, checked by code


class WriterOut(Strict):
    candidates: list[CandidateOut] = Field(default_factory=list, max_length=60)


class CriticFlag(Strict):
    candidate: str = Field(pattern=r'^C[1-9][0-9]{0,3}$')
    kind: Literal['VAGUE', 'NOT_ATOMIC', 'CONFLICT', 'QUESTION', 'DUPLICATE']
    detail: str = Field(min_length=1, max_length=2000)
    drop: bool = False


class CriticOut(Strict):
    flags: list[CriticFlag] = Field(default_factory=list, max_length=200)


FactLabel = Annotated[str, Field(pattern=r'^F[1-9][0-9]{0,3}$')]


class IdeaOut(Strict):
    """One speculated obligation: a full draft, why it was raised and what would confirm it. It has no confidence and no citation field,
    because nothing supports it: a guess must never look like a finding."""
    title: str = Field(min_length=1, max_length=300)
    statement: str = Field(min_length=1, max_length=4000)
    category: str = Field(min_length=1, max_length=100)
    suggestedSeverity: Literal['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']
    verificationIntent: str = Field(min_length=1, max_length=2000)
    acceptanceCriteria: list[str] = Field(min_length=1, max_length=20)
    affectedComponents: list[str] = Field(default_factory=list, max_length=30)
    affectedApis: list[str] = Field(default_factory=list, max_length=30)
    reasoning: str = Field(min_length=1, max_length=1000)    # why this change makes it relevant, and nothing a source was not shown to say
    toConfirm: str = Field(min_length=1, max_length=1000)    # what a person could look at or decide to find out whether it is required
    basis: list[FactLabel] = Field(default_factory=list, max_length=20)      # F1, F2 … as shown to the Speculator; may be empty


class SpeculationIdeas(Strict):
    ideas: list[IdeaOut] = Field(max_length=10)       # required: leaving it out fails the attempt; [] is a good answer


class Verdict(Strict):
    idea: str = Field(pattern=r'^S[1-9][0-9]{0,2}$')
    verdict: Literal['KEEP', 'DROP']
    reason: str = Field(min_length=1, max_length=1500)
    concern: str | None = Field(default=None, max_length=800)
    checked: str = Field(min_length=1, max_length=800)       # what it looked at and found: never empty, so a verdict always says how it was reached


class CriticIdeaOut(IdeaOut):
    """An idea the Critic raised, with its own verdict on it after looking. One shape, so no idea is left without a verdict or has two."""
    verdict: Literal['KEEP', 'DROP']
    reason: str = Field(min_length=1, max_length=1500)
    concern: str | None = Field(default=None, max_length=800)
    checked: str = Field(min_length=1, max_length=800)       # what it looked at and found: never empty, so a verdict always says how it was reached


class CriticIdeas(Strict):
    ideas: list[CriticIdeaOut] = Field(max_length=10)       # required: leaving it out fails the attempt; [] is a good answer


# Policy mapping (spec/verification-workflow/SPEC-policy-mapping.md): the Policy Analyst's answer for one batch of a frozen set's
# accepted obligations. The schema checks keys, types and sizes; a wrong link is thrown away by code (policy_mapping.check_answer),
# with a reason, so `policy` is a plain bounded string here, not a label pattern.
class PolicyLinkOut(Strict):
    policy: str = Field(min_length=1, max_length=40)         # P1, P2 … as shown; code checks it is in the round's pinned list
    quote: str = Field(min_length=1, max_length=1000)        # copied exactly from that policy obligation's words; code checks it
    reason: str = Field(min_length=1, max_length=1000)


AppliesToName = Annotated[str, Field(min_length=1, max_length=80)]


class AppliesToOut(Strict):
    components: list[AppliesToName] = Field(default_factory=list, max_length=10)
    apis: list[AppliesToName] = Field(default_factory=list, max_length=10)
    dataClasses: list[AppliesToName] = Field(default_factory=list, max_length=10)


class SuggestionReasonOut(Strict):
    text: str = Field(min_length=1, max_length=500)
    facts: list[FactLabel] = Field(default_factory=list, max_length=10)      # F1, F2 … of this obligation, as shown; may be empty


class SuggestionOut(Strict):
    """A policy someone could add. It has no authority: its severity is shown only, and it is never a link."""
    title: str = Field(min_length=1, max_length=300)
    rule: str = Field(min_length=1, max_length=2000)
    severity: Literal['low', 'medium', 'high', 'critical']   # as the policies repository writes it
    appliesTo: AppliesToOut = Field(default_factory=AppliesToOut)
    reasons: list[SuggestionReasonOut] = Field(min_length=1, max_length=5)


class ObligationMappingOut(Strict):
    obligation: str = Field(pattern=r'^O[1-9][0-9]{0,2}$')   # O1, O2 … as shown in this batch
    links: list[PolicyLinkOut] = Field(default_factory=list, max_length=5)
    suggestion: SuggestionOut | None = None

    @model_validator(mode='after')
    def links_or_suggestion(self):
        if bool(self.links) == (self.suggestion is not None):
            raise ValueError('give either links or a suggestion for each obligation, not both and not neither')
        return self


class PolicyMappingOut(Strict):
    obligations: list[ObligationMappingOut] = Field(max_length=30)   # every obligation of the batch exactly once (code checks)


class CoverageMatchOut(Strict):
    test: str = Field(pattern=r'^[ST][1-9][0-9]{0,4}$')     # S1 … a test script, T1 … an Xray test case, as shown
    verdict: Literal['COVERS', 'PARTIAL', 'CONFLICT']
    quote: str = Field(min_length=8, max_length=500)          # copied exactly from that test (code checks)
    obligationQuote: str | None = None                        # CONFLICT: the words it contradicts (code checks; a bad one drops this match only)
    reason: str = Field(min_length=1, max_length=500)


class ObligationCoverageOut(Strict):
    obligation: str = Field(pattern=r'^O[1-9][0-9]{0,2}$')
    matches: list[CoverageMatchOut] = Field(default_factory=list, max_length=10)


class CoverageOut(Strict):
    obligations: list[ObligationCoverageOut] = Field(max_length=10)   # every obligation of the batch exactly once (code checks)


class StepsApplicationOut(Strict):
    node: int
    install: list[str]
    database: str | None
    prepare: list[str]
    start: str
    port: int
    healthPath: str
    versionPath: str
    environment: dict[str, str | int | bool]


class StepsTestsOut(Strict):
    install: list[str]
    environment: dict[str, str | int | bool]


class StepsOut(Strict):
    """Only the shape: what a value may be is the backend's rule (backend/server/execution/start-steps.mjs)."""
    application: StepsApplicationOut
    tests: StepsTestsOut


class StepsSourceOut(Strict):
    repository: Literal['APPLICATION', 'TESTS', 'LOG']
    path: str | None = Field(max_length=500)                  # None: the log of the failed run
    quote: str = Field(min_length=4, max_length=300)          # copied exactly (code checks)
    about: Literal['application.node', 'application.install', 'application.database', 'application.prepare', 'application.start', 'application.port',
                   'application.healthPath', 'application.versionPath', 'application.environment', 'tests.install', 'tests.environment', 'failure']


class StartStepsOut(Strict):
    steps: StepsOut | None                                    # None only after a failed run: then the fault is not in the steps
    explanation: str = Field(min_length=1, max_length=2000)
    sources: list[StepsSourceOut] = Field(min_length=1, max_length=30)
    unsure: list[Annotated[str, Field(min_length=1, max_length=300)]] = Field(max_length=8)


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
