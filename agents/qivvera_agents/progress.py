"""An evaluation's saved progress, written by the agents service (spec §4): status, heartbeat, step attempts and the
append-only event timeline the evaluation page polls.

Event numbers and attempt numbers are taken while holding the evaluation's row lock, so steps running in parallel
(the six lenses) and the backend's own writes (cancel, supersede) never get the same number or leave a gap.
A status change never touches a final evaluation (FROZEN, CANCELLED, SUPERSEDED); the database refuses it anyway,
and `state()` lets the runner stop between steps when the author cancelled or a newer head superseded the run.
"""
from __future__ import annotations

import json
from datetime import datetime, timezone

import psycopg

from .tenants import tenant_transaction

FINAL = ('FROZEN', 'CANCELLED', 'SUPERSEDED')
RUN_STATUSES = ('INDEXING', 'ANALYSING', 'AWAITING_REVIEW', 'FAILED', 'INTERRUPTED')


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


class EvaluationGone(Exception):
    """The evaluation is final (cancelled, superseded or frozen) or missing: stop working on it."""


class Progress:
    def __init__(self, conn: psycopg.Connection, tenant: str, evaluation_id: str):
        self.conn, self.tenant, self.id = conn, tenant, evaluation_id

    def _locked(self, c) -> str:
        row = c.execute('SELECT status FROM evaluations WHERE id = %s FOR UPDATE', (self.id,)).fetchone()
        if row is None:
            raise EvaluationGone('EVALUATION_NOT_FOUND')
        return row[0]

    def state(self) -> str:
        with tenant_transaction(self.conn, self.tenant):
            row = self.conn.execute('SELECT status FROM evaluations WHERE id = %s', (self.id,)).fetchone()
        if row is None:
            raise EvaluationGone('EVALUATION_NOT_FOUND')
        return row[0]

    def _event(self, kind: str, message: str, step: str | None, data: dict | None) -> int:
        seq = self.conn.execute('SELECT COALESCE(MAX(seq), 0) + 1 FROM evaluation_events WHERE evaluation_id = %s', (self.id,)).fetchone()[0]
        self.conn.execute('INSERT INTO evaluation_events (evaluation_id, seq, step_key, kind, message, data, at) VALUES (%s, %s, %s, %s, %s, %s, %s)',
                          (self.id, seq, step, kind, message[:2000], json.dumps(data) if data else None, now()))
        return seq

    def event(self, kind: str, message: str, *, step: str | None = None, data: dict | None = None) -> int:
        """Appends one event (even to a final evaluation: the timeline may record why work stopped)."""
        with tenant_transaction(self.conn, self.tenant):
            self._locked(self.conn)
            return self._event(kind, message, step, data)

    def set_status(self, status: str, message: str, *, failure_code: str | None = None) -> None:
        """Moves a non-final evaluation to `status` with an event. Raises EvaluationGone when it is already final."""
        if status not in RUN_STATUSES:
            raise ValueError('Not a status the agents service sets.')
        with tenant_transaction(self.conn, self.tenant):
            if self._locked(self.conn) in FINAL:
                raise EvaluationGone('EVALUATION_FINAL')
            at = now()
            self.conn.execute('UPDATE evaluations SET status = %s, failure_code = %s, updated_at = %s, heartbeat_at = %s WHERE id = %s',
                              (status, failure_code if status in ('FAILED', 'INTERRUPTED') else None, at, at, self.id))
            self._event(status, message, None, {'failureCode': failure_code} if failure_code else None)

    def heartbeat(self, tokens_used: int | None = None) -> None:
        with tenant_transaction(self.conn, self.tenant):
            if self._locked(self.conn) in FINAL:
                raise EvaluationGone('EVALUATION_FINAL')
            if tokens_used is None:
                self.conn.execute('UPDATE evaluations SET heartbeat_at = %s WHERE id = %s', (now(), self.id))
            else:
                self.conn.execute('UPDATE evaluations SET heartbeat_at = %s, tokens_used = %s WHERE id = %s', (now(), tokens_used, self.id))

    def start_step(self, step: str) -> int:
        """Records the next attempt (1-3) of a step as RUNNING and returns its number."""
        with tenant_transaction(self.conn, self.tenant):
            if self._locked(self.conn) in FINAL:
                raise EvaluationGone('EVALUATION_FINAL')
            attempt = self.conn.execute('SELECT COALESCE(MAX(attempt), 0) + 1 FROM evaluation_steps WHERE evaluation_id = %s AND step_key = %s',
                                        (self.id, step)).fetchone()[0]
            if attempt > 3:
                raise ValueError('A step has at most 3 attempts (the first try and 2 retries).')
            self.conn.execute("INSERT INTO evaluation_steps (evaluation_id, step_key, attempt, status, started_at) VALUES (%s, %s, %s, 'RUNNING', %s)",
                              (self.id, step, attempt, now()))
            self._event('STEP_STARTED', f'{step} started' + (f' (attempt {attempt})' if attempt > 1 else '') + '.', step, {'attempt': attempt})
            return attempt

    def finish_step(self, step: str, attempt: int, status: str, *, output: dict | None = None, tokens_in: int = 0, tokens_out: int = 0,
                    tool_calls: int = 0, failure_code: str | None = None, message: str | None = None) -> None:
        if status not in ('DONE', 'FAILED', 'SKIPPED'):
            raise ValueError('A step ends DONE, FAILED or SKIPPED.')
        with tenant_transaction(self.conn, self.tenant):
            self._locked(self.conn)
            self.conn.execute("UPDATE evaluation_steps SET status = %s, output = %s, tokens_in = %s, tokens_out = %s, tool_calls = %s, failure_code = %s, "
                              "finished_at = %s WHERE evaluation_id = %s AND step_key = %s AND attempt = %s AND status = 'RUNNING'",
                              (status, json.dumps(output) if output is not None else None, tokens_in, tokens_out, tool_calls, failure_code, now(),
                               self.id, step, attempt))
            kind = {'DONE': 'STEP_DONE', 'FAILED': 'STEP_FAILED', 'SKIPPED': 'STEP_SKIPPED'}[status]
            self._event(kind, message or f'{step} {status.lower()}.', step, {'attempt': attempt, **({'failureCode': failure_code} if failure_code else {})})

    def done_outputs(self) -> dict[str, dict]:
        """The output of every step whose latest attempt is DONE: what a resume needs no re-run for."""
        with tenant_transaction(self.conn, self.tenant):
            rows = self.conn.execute('SELECT DISTINCT ON (step_key) step_key, status, output FROM evaluation_steps WHERE evaluation_id = %s '
                                     'ORDER BY step_key, attempt DESC', (self.id,)).fetchall()
        return {key: json.loads(output) if output else {} for key, status, output in rows if status == 'DONE'}
