"""The evidence ledger (spec §3): every tool result an agent sees is saved first, with its exact text, and labelled
E1, E2 … per evaluation. The agent sees the label; a fact may only cite labels of this evaluation, and its quotes
must be found exactly in the labelled text. Every tool call (refused and over-limit ones too) is recorded.

Labels are numbered under the evaluation's row lock, so the six lenses running at once never collide.
"""
from __future__ import annotations

import hashlib
import json
import uuid
from dataclasses import dataclass

import psycopg

from ..progress import now
from ..tenants import tenant_transaction

MAX_CONTENT = 60000
KINDS = ('PR_DIFF', 'CODE_FILE', 'CODE_SEARCH', 'GRAPH_RESULT', 'RAG_RESULT', 'JIRA_ISSUE', 'JIRA_SEARCH', 'XRAY_TEST')


@dataclass(frozen=True)
class Evidence:
    id: str
    label: str
    kind: str
    content: str


class Ledger:
    def __init__(self, conn: psycopg.Connection, tenant: str, evaluation_id: str):
        self.conn, self.tenant, self.evaluation_id = conn, tenant, evaluation_id

    def add(self, kind: str, external_ref: str, source_version: str, title: str, content: str, *, url: str | None = None) -> Evidence:
        """Saves a tool result (or finds the same one already saved) and returns it with its label."""
        if kind not in KINDS:
            raise ValueError('Unknown evidence kind.')
        text = content[:MAX_CONTENT]
        digest = hashlib.sha256(text.encode()).hexdigest()
        ref, version, name = external_ref[:500] or '-', source_version[:200] or '-', (title or external_ref)[:500] or '-'
        with tenant_transaction(self.conn, self.tenant):
            self.conn.execute('SELECT 1 FROM evaluations WHERE id = %s FOR UPDATE', (self.evaluation_id,))
            row = self.conn.execute('SELECT id, label FROM evidence_items WHERE evaluation_id = %s AND kind = %s AND external_ref = %s AND source_version = %s '
                                    'AND content_digest = %s', (self.evaluation_id, kind, ref, version, digest)).fetchone()
            if row:
                return Evidence(row[0], row[1], kind, text)
            count = self.conn.execute('SELECT count(*) FROM evidence_items WHERE evaluation_id = %s', (self.evaluation_id,)).fetchone()[0]
            item = Evidence(str(uuid.uuid4()), f'E{count + 1}', kind, text)
            self.conn.execute('INSERT INTO evidence_items (id, evaluation_id, label, kind, external_ref, source_version, url, title, content, content_digest, first_seen_at) '
                              'VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)',
                              (item.id, self.evaluation_id, item.label, kind, ref, version, url if url and url.startswith('https://') else None, name, text, digest, now()))
            return item

    def record_call(self, step: str, attempt: int, seq: int, tool: str, args: dict, status: str, *, evidence: list[str] = (),
                    error_code: str | None = None, duration_ms: int = 0) -> None:
        text = json.dumps(args, ensure_ascii=False, default=str)
        if len(text) > 19000:
            text = json.dumps({'truncated': text[:18000]})
        with tenant_transaction(self.conn, self.tenant):
            # Every tool call is also a heartbeat, so a long agent step never looks like a lost run.
            self.conn.execute("UPDATE evaluations SET heartbeat_at = %s WHERE id = %s AND status IN ('INDEXING', 'ANALYSING')", (now(), self.evaluation_id))
            self.conn.execute('INSERT INTO tool_calls (id, evaluation_id, step_key, attempt, seq, tool, args, status, evidence_ids, error_code, duration_ms, at) '
                              'VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)',
                              (str(uuid.uuid4()), self.evaluation_id, step, attempt, seq, tool, text, status, list(evidence), error_code, max(0, duration_ms), now()))

    def items(self) -> dict[str, Evidence]:
        """label → evidence, for checking citations."""
        with tenant_transaction(self.conn, self.tenant):
            rows = self.conn.execute('SELECT id, label, kind, content FROM evidence_items WHERE evaluation_id = %s', (self.evaluation_id,)).fetchall()
        return {r[1]: Evidence(r[0], r[1], r[2], r[3]) for r in rows}
