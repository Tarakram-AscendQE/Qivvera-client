"""The evidence ledger (spec §3): every tool result an agent sees is saved first, with its exact text, and labelled
E1, E2 … per evaluation. The agent sees the label; a fact may only cite labels of this evaluation, and its quotes
must be found exactly in the labelled text. Every tool call (refused and over-limit ones too) is recorded.

Saved by the backend (P-32), which numbers labels under the evaluation's row lock, so the five lenses running at once
never collide, and keeps the first label when the same item comes back.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Iterable

from ..backend_client import BackendClient

MAX_CONTENT = 60000
KINDS = ('PR_DIFF', 'CODE_FILE', 'CODE_SEARCH', 'GRAPH_RESULT', 'RAG_RESULT', 'JIRA_ISSUE', 'JIRA_SEARCH', 'XRAY_TEST')
LABEL = re.compile(r'E[1-9][0-9]{0,5}')
MAX_LOOKUP = 500


@dataclass(frozen=True)
class Evidence:
    id: str
    label: str
    kind: str
    content: str


class Ledger:
    def __init__(self, backend: BackendClient, evaluation_id: str):
        self.backend, self.evaluation_id = backend, evaluation_id

    def _path(self, what: str) -> str:
        return f'/internal/evaluations/{self.evaluation_id}/{what}'

    def add(self, kind: str, external_ref: str, source_version: str, title: str, content: str, *, url: str | None = None) -> Evidence:
        """Saves a tool result (or finds the same one already saved) and returns it with its label."""
        if kind not in KINDS:
            raise ValueError('Unknown evidence kind.')
        text = content[:MAX_CONTENT]
        ref, version, name = external_ref[:500] or '-', source_version[:200] or '-', (title or external_ref)[:500] or '-'
        saved = self.backend.post(self._path('evidence'), {'kind': kind, 'externalRef': ref, 'sourceVersion': version, 'title': name, 'content': text,
                                                           'url': url if url and url.startswith('https://') else None})
        return Evidence(saved['id'], saved['label'], kind, text)

    def record_call(self, step: str, attempt: int, seq: int, tool: str, args: dict, status: str, *, evidence: Iterable[str] = (),
                    error_code: str | None = None, duration_ms: int = 0) -> None:
        text = json.dumps(args, ensure_ascii=False, default=str)
        if len(text) > 19000:
            text = json.dumps({'truncated': text[:18000]})
        self.backend.post(self._path('tool-calls'), {'step': step, 'attempt': attempt, 'seq': seq, 'tool': tool, 'args': text, 'status': status,
                                                     'evidenceIds': list(evidence), 'errorCode': error_code, 'durationMs': max(0, int(duration_ms))})

    def items(self, labels: Iterable[str]) -> dict[str, Evidence]:
        """label → evidence, for checking citations: only the labels asked for (what a lens's facts cite). A label that
        is not a real label (E1, E2 …) is simply not found, so a fact citing it is dropped."""
        wanted = sorted({label for label in labels if isinstance(label, str) and LABEL.fullmatch(label)})[:MAX_LOOKUP]
        if not wanted:
            return {}
        found = self.backend.post(self._path('evidence/lookup'), {'labels': wanted})['items']
        return {i['label']: Evidence(i['id'], i['label'], i['kind'], i['content']) for i in found}
