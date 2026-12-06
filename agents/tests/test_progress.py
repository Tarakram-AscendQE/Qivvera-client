"""Saved progress: event and attempt numbers never collide under parallel writers, a step has at most 3 attempts,
and a cancelled evaluation takes no more status changes."""
from __future__ import annotations

import threading

import psycopg
import pytest

from conftest import make_evaluation
from qivvera_agents.progress import EvaluationGone, Progress


def test_parallel_writers_get_distinct_gapless_event_numbers(tenant_db):
    evaluation = make_evaluation(tenant_db)
    errors = []

    def writer(n):
        try:
            with psycopg.connect(tenant_db['agentsUrl'], autocommit=True) as conn:
                progress = Progress(conn, 'test', evaluation)
                for i in range(10):
                    progress.event('TOOL_CALLED', f'writer {n} call {i}', step=f'agent.lens_{n}')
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


def test_steps_attempts_status_and_resume_outputs(tenant_db):
    evaluation = make_evaluation(tenant_db)
    with psycopg.connect(tenant_db['agentsUrl'], autocommit=True) as conn:
        progress = Progress(conn, 'test', evaluation)
        progress.set_status('ANALYSING', 'Agents working.')
        for attempt in (1, 2, 3):
            assert progress.start_step('agent.change_analyst') == attempt
            progress.finish_step('agent.change_analyst', attempt, 'FAILED' if attempt < 3 else 'DONE', failure_code='MODEL_ERROR' if attempt < 3 else None,
                                 output={'changed': ['approve']} if attempt == 3 else None)
        with pytest.raises(ValueError, match='at most 3'):
            progress.start_step('agent.change_analyst')
        assert progress.done_outputs() == {'agent.change_analyst': {'changed': ['approve']}}
        with pytest.raises(ValueError):
            progress.set_status('FROZEN', 'not ours to set')
        # The author cancels (the backend's write): the runner's next status change stops it; events may still record why.
        with psycopg.connect(tenant_db['url'], autocommit=True) as owner:
            owner.execute(f"UPDATE {tenant_db['schema']}.evaluations SET status = 'CANCELLED', finished_at = 'x', updated_at = 'x' WHERE id = %s", (evaluation,))
        assert progress.state() == 'CANCELLED'
        for call in (lambda: progress.set_status('AWAITING_REVIEW', 'done'), lambda: progress.start_step('agent.policy_analyst'), progress.heartbeat):
            with pytest.raises(EvaluationGone):
                call()
        progress.event('STOPPED', 'Stopped: the evaluation was cancelled.')
