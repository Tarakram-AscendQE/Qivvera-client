"""What the jobs that answer one question of the backend share: started once each by a route, and ended with one save or one fail.

- A save is never sent twice, and a refused or uncertain one is followed by one fail (P-32: the backend keeps the record).
- A fail message is a fixed sentence for its code: never an exception's text, which could carry a credential.
- Credentials live only in the job's RunSecrets and the log filter while it runs.
"""
from __future__ import annotations

import logging
import threading
from concurrent.futures import Executor
from dataclasses import dataclass
from typing import Callable

from .backend_client import BackendClient, BackendError
from .index_api import UUID
from .run_secrets import RunSecrets

log = logging.getLogger('qivvera_agents')

NOT_OURS = ('CHECK_NOT_RUNNING', 'CHECK_TIMED_OUT', 'CHECK_NOT_FOUND', 'PROPOSAL_NOT_RUNNING', 'PROPOSAL_TIMED_OUT', 'PROPOSAL_NOT_FOUND', 'TENANT_MISMATCH')


class CheckFailed(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(code)
        self.code, self.message = code, message


@dataclass(frozen=True)
class Kind:
    route: str                  # the backend's internal routes for it
    name: str
    again: str                  # what a person can do after a failure
    id_field: str = 'checkId'   # its id in the request, and in the log


def end_once(kind: Kind, request: dict, backend: BackendClient, work: Callable[[], tuple[dict, str]]) -> str:
    """Does the work and sends its one save, or its one fail."""
    job_id, where = request[kind.id_field], {'tenant': request['tenant'], kind.id_field: request[kind.id_field]}

    def fail(code: str, message: str) -> str:
        try:
            backend.post(f'/internal/{kind.route}/{job_id}/fail', {'code': code, 'message': message[:500]})
        except BackendError as error:        # the backend ends it as timed out
            log.error('The failure %s of a %s was not recorded: %s', code, kind.name, error.code, extra=where)
            return f'FAIL_NOT_RECORDED {code} ({error.code})'
        return f'FAILED {code}'
    try:
        saved, done = work()
    except CheckFailed as failed:
        return fail(failed.code, failed.message)
    except Exception as error:
        log.error('The %s failed: %s', kind.name, type(error).__name__, extra=where)
        return fail('JOB_FAILED', f'The {kind.name} stopped unexpectedly ({type(error).__name__}), so nothing was saved. {kind.again}')
    try:
        backend.post(f'/internal/{kind.route}/{job_id}/save', saved)
    except BackendError as error:
        if error.code in NOT_OURS:
            log.error('The save of a %s was refused: %s', kind.name, error.code, extra=where)
            return f'SAVE_REFUSED {error.code}'
        # A refusal stores nothing; an unknown outcome is never sent again, and a fail is refused if the save did land.
        refused = error.status is not None and 400 <= error.status < 500
        return fail('SAVE_REFUSED' if refused else 'SAVE_FAILED', f'Qivvera did not store the results of the {kind.name} ({error.code}). {kind.again}')
    return f'SAVED {done}'


class Jobs:
    """Runs each job once, in the background: one at a time for each id."""

    def __init__(self, pool: Executor, secret_filter):
        self._pool, self._filter = pool, secret_filter
        self._running: set[tuple[str, str]] = set()
        self._lock = threading.Lock()

    def start(self, work: Callable[[dict, RunSecrets], str], what: str, job_id: str, body, id_field: str = 'checkId') -> dict:
        from .app import ServiceError
        if not UUID.fullmatch(job_id) or job_id != getattr(body, id_field):
            raise ServiceError(400, 'INVALID_REQUEST', f'The {what}\'s id is not valid.')
        secrets = RunSecrets({k: v for k, v in body.secrets.model_dump().items() if v})
        request = body.model_dump(exclude={'secrets'})
        key = (body.tenant, job_id)
        with self._lock:
            if key in self._running:
                raise ServiceError(409, 'RUN_ALREADY_ACTIVE', f'This {what} is already running.')
            self._running.add(key)
        where = {'tenant': body.tenant, id_field: job_id}
        filter_key = id(secrets)
        self._filter.add(filter_key, secrets.values())

        def go():
            try:
                log.info('The %s ended: %s', what, work(request, secrets), extra=where)
            except Exception as error:
                log.error('The %s failed: %s', what, type(error).__name__, extra=where)
            finally:
                self._filter.remove(filter_key)
                with self._lock:
                    self._running.discard(key)
        self._pool.submit(go)
        return {'accepted': True}
