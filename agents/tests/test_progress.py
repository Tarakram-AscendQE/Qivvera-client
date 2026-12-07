"""Saved progress, through the backend (P-32): event and attempt numbers never collide under parallel writers, a step
has at most 3 attempts, and a cancelled evaluation takes no more status changes."""
from __future__ import annotations

import threading

import psycopg
import pytest

from conftest import TOKEN, make_evaluation
from qivvera_agents.backend_client import BackendClient
from qivvera_agents.progress import EvaluationGone, Progress


def test_parallel_writers_get_distinct_gapless_event_numbers(tenant_db):
    evaluation = make_evaluation(tenant_db)
    errors = []

    def writer(n):
        try:
            with BackendClient(tenant_db['backendUrl'], TOKEN, 'test') as backend:
                progress = Progress(backend, evaluation)
                for i in range(10):
                    progress.event('TOOL_CALLED', f'writer {n} call {i}', step=f'agent.lens_{"abcdefgh"[n]}')
        except Exception as error:   # surfaced below
            errors.append(error)
    threads = [threading.Thread(target=writer, args=(n,)) for n in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []
    with psycopg.connect(tenant_db['url'], autocommit=True) as c:
        seqs = [r[0] for r in c.execute(f"SELECT seq FROM {tenant_db['schema']}.evaluation_events WHERE evaluation_id = %s ORDER BY seq", (evaluation,))]
    assert seqs == list(range(1, 81))


def test_steps_attempts_status_and_resume_outputs(tenant_db, backend):
    evaluation = make_evaluation(tenant_db)
    progress = Progress(backend, evaluation)
    progress.set_status('ANALYSING', 'Agents working.')
    for attempt in (1, 2, 3):
        assert progress.start_step('agent.change_analyst') == attempt
        progress.finish_step('agent.change_analyst', attempt, 'FAILED' if attempt < 3 else 'DONE', failure_code='MODEL_ERROR' if attempt < 3 else None,
                             output={'changed': ['approve']} if attempt == 3 else None, tokens_in=10, tokens_out=5)
    with pytest.raises(ValueError, match='at most 3'):
        progress.start_step('agent.change_analyst')
    assert progress.done_outputs() == {'agent.change_analyst': {'changed': ['approve']}}
    assert progress.heartbeat() == 45                      # the tokens of all three attempts
    with pytest.raises(ValueError):
        progress.set_status('FROZEN', 'not ours to set')
    # The author cancels (the backend's write): the runner's next status change stops it; events may still record why.
    with psycopg.connect(tenant_db['url'], autocommit=True) as owner:
        owner.execute(f"UPDATE {tenant_db['schema']}.evaluations SET status = 'CANCELLED', finished_at = 'x', updated_at = 'x' WHERE id = %s", (evaluation,))
    assert progress.state() == 'CANCELLED'
    for call in (lambda: progress.set_status('AWAITING_REVIEW', 'done'), lambda: progress.start_step('agent.policy_analyst'), progress.heartbeat):
        with pytest.raises(EvaluationGone):
            call()
    assert progress.event('STOPPED', 'Stopped: the evaluation was cancelled.') > 0
    with pytest.raises(EvaluationGone):                    # an evaluation this tenant does not have
        Progress(backend, '00000000-0000-4000-8000-000000000000').state()
