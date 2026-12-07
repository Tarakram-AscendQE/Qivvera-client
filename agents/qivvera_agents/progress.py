"""An evaluation's saved progress (spec §4): status, heartbeat, step attempts and the append-only event timeline the
evaluation page polls. Saved by the backend (P-32): every call here is one internal route, one transaction there.

The backend numbers events and attempts under the evaluation's row lock, so steps running in parallel (the six
lenses) and its own writes (cancel, supersede) never get the same number or leave a gap. A status change, a new
attempt or a heartbeat never touches a final evaluation (FROZEN, CANCELLED, SUPERSEDED): the backend answers
EVALUATION_FINAL, raised here as EvaluationGone, and `state()` lets the runner stop between steps when the author
cancelled or a newer head superseded the run.
"""
from __future__ import annotations

from datetime import datetime, timezone

from .backend_client import BackendClient, BackendError

FINAL = ('FROZEN', 'CANCELLED', 'SUPERSEDED')
RUN_STATUSES = ('INDEXING', 'ANALYSING', 'AWAITING_REVIEW', 'FAILED', 'INTERRUPTED')
GONE = ('EVALUATION_FINAL', 'EVALUATION_NOT_FOUND')


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


class EvaluationGone(Exception):
    """The evaluation is final (cancelled, superseded or frozen) or missing: stop working on it."""


class Progress:
    def __init__(self, backend: BackendClient, evaluation_id: str):
        self.backend, self.id = backend, evaluation_id

    def _post(self, what: str, body: dict | None = None) -> dict:
        try:
            return self.backend.post(f'/internal/evaluations/{self.id}/{what}', body)
        except BackendError as error:
            if error.code in GONE:
                raise EvaluationGone(error.code) from None
            if error.code == 'STEP_ATTEMPTS_USED':
                raise ValueError('A step has at most 3 attempts (the first try and 2 retries).') from None
            raise

    def state(self) -> str:
        return self._post('progress')['status']

    def event(self, kind: str, message: str, *, step: str | None = None, data: dict | None = None) -> int:
        """Appends one event (even to a final evaluation: the timeline may record why work stopped)."""
        return self._post('events', {'kind': kind, 'message': message[:2000], 'step': step, 'data': data or None})['seq']

    def set_status(self, status: str, message: str, *, failure_code: str | None = None) -> None:
        """Moves a non-final evaluation to `status` with an event. Raises EvaluationGone when it is already final."""
        if status not in RUN_STATUSES:
            raise ValueError('Not a status the agents service sets.')
        self._post('status', {'status': status, 'message': message[:2000], 'failureCode': failure_code})

    def heartbeat(self) -> int:
        """A sign of life; the backend also saves the tokens used so far (the sum over every step attempt)."""
        return self._post('heartbeat')['tokensUsed']

    def start_step(self, step: str) -> int:
        """Records the next attempt (1-3) of a step as RUNNING and returns its number."""
        return self._post('steps', {'step': step})['attempt']

    def finish_step(self, step: str, attempt: int, status: str, *, output: dict | None = None, tokens_in: int = 0, tokens_out: int = 0,
                    tool_calls: int = 0, failure_code: str | None = None, message: str | None = None) -> None:
        if status not in ('DONE', 'FAILED', 'SKIPPED'):
            raise ValueError('A step ends DONE, FAILED or SKIPPED.')
        self._post('steps/finish', {'step': step, 'attempt': attempt, 'status': status, 'output': output, 'tokensIn': tokens_in,
                                    'tokensOut': tokens_out, 'toolCalls': tool_calls, 'failureCode': failure_code,
                                    'message': message[:2000] if message else None})

    def done_outputs(self) -> dict[str, dict]:
        """The output of every step whose latest attempt is DONE: what a resume needs no re-run for."""
        return self._post('progress')['doneOutputs']
