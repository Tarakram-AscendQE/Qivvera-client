"""The two speculation steps (S8) against the real backend and PostgreSQL: what is saved, what a resume reuses, what the Critic's reads
leave in the evidence ledger (and that nothing can rest on it), and the switch. `test_runner_speculation.py` covers the rules with an
in-memory backend. Run through `npm run test:agents` (the database fixture)."""
from __future__ import annotations

import json

import psycopg
import pytest
from langchain_core.messages import AIMessage

from conftest import make_evaluation
from qivvera_agents.backend_client import BackendError
from test_runner import q, runner, scripts, tool

SPECULATOR, CRITIC = 'agent.speculator', 'agent.speculation_critic'
LENSES = ('agent.change_analyst', 'agent.business_analyst', 'agent.policy_analyst', 'agent.risk_historian', 'agent.api_contract_analyst')


def say(value) -> AIMessage:
    return AIMessage(content=json.dumps(value))


def idea(title, statement, basis=('F1',)):
    return {'title': title, 'statement': statement, 'category': 'SECURITY', 'suggestedSeverity': 'HIGH', 'verificationIntent': 'Try it as the requester.',
            'acceptanceCriteria': ['Refused with 403'], 'affectedComponents': ['approval-service'], 'affectedApis': [], 'reasoning': 'The change touches approval.',
            'toConfirm': 'A policy on approval links.', 'basis': list(basis)}


def verdict(label, kind):
    return {'idea': label, 'verdict': kind, 'reason': f'Why {label}.', 'concern': 'Only a guess.', 'checked': f'Looked for {label} in the stories.'}


SQL_THE_LENSES_NEVER_RAN = 'SELECT issue_key FROM rag_jira_stories ORDER BY issue_key'


def with_speculation(run, on=True):
    run.d.speculation = on
    return run


def test_ideas_are_saved_once_with_the_critics_words_and_what_the_critic_read_is_never_evidence_for_anything(tenant_db, neo4j_driver, tmp_path, backend):
    evaluation = make_evaluation(tenant_db)
    script = {**scripts(),
              SPECULATOR: [say({'ideas': [idea('Links expire', 'Approval links must expire after 24 hours.'),
                                          idea('Copy', 'The requester of a bank-account change cannot approve it.')]})],
              CRITIC: [tool('query_db', {'sql': SQL_THE_LENSES_NEVER_RAN}), say({'verdicts': [verdict('S1', 'KEEP')]})]}
    run = with_speculation(runner(tenant_db, neo4j_driver, tmp_path, evaluation, script=script)[0])
    assert run.run() == 'PUBLISHED'
    saved = {r[0]: r[1:] for r in q(tenant_db, 'SELECT title, status, dropped_by, critic_reason, critic_checked, basis_fact_ids FROM speculated_obligations WHERE evaluation_id = %s', (evaluation,))}
    assert saved['Links expire'][0] == 'PROPOSED' and saved['Links expire'][2:4] == ('Why S1.', 'Looked for S1 in the stories.')
    assert saved['Copy'][:2] == ('DROPPED', 'CODE')
    assert len(saved['Links expire'][4]) == 1, 'the idea is tied to the fact that prompted it'
    assert q(tenant_db, "SELECT count(*) FROM evaluation_events WHERE evaluation_id = %s AND kind = 'SPECULATION_SAVED'", (evaluation,))[0][0] == 1
    order = [r[0] for r in q(tenant_db, "SELECT step_key FROM evaluation_steps WHERE evaluation_id = %s AND status = 'DONE' ORDER BY started_at, step_key", (evaluation,))]
    assert order.index('validate') < order.index(SPECULATOR) < order.index(CRITIC) < order.index('publish')

    # What the Critic's tools wrote: its calls carry its step key, and the item it alone fetched is in the ledger under a label.
    calls = q(tenant_db, "SELECT tool, status, evidence_ids FROM tool_calls WHERE evaluation_id = %s AND step_key = %s", (evaluation, CRITIC))
    assert [(c[0], c[1]) for c in calls] == [('query_db', 'OK')]
    [critic_item] = calls[0][2]
    other = {i for (ids,) in q(tenant_db, "SELECT evidence_ids FROM tool_calls WHERE evaluation_id = %s AND step_key <> %s", (evaluation, CRITIC)) for i in ids}
    assert critic_item not in other, 'no lens fetched this item: it exists only because the Critic looked'
    [(label,)] = q(tenant_db, 'SELECT label FROM evidence_items WHERE id = %s', (critic_item,))

    # ...and nothing rests on it: no citation, no fact, no candidate, no obligation, no idea's basis.
    assert q(tenant_db, 'SELECT count(*) FROM fact_citations WHERE evidence_item_id = %s', (critic_item,))[0][0] == 0
    assert {r[0] for r in q(tenant_db, 'SELECT step_key FROM facts WHERE evaluation_id = %s', (evaluation,))} <= set(LENSES)
    facts = {r[0] for r in q(tenant_db, 'SELECT id FROM facts WHERE evaluation_id = %s', (evaluation,))}
    used = {i for (ids,) in q(tenant_db, 'SELECT fact_ids FROM obligation_candidates WHERE evaluation_id = %s', (evaluation,)) for i in ids}
    used |= {i for (ids,) in q(tenant_db, 'SELECT basis_fact_ids FROM speculated_obligations WHERE evaluation_id = %s', (evaluation,)) for i in ids}
    assert used and used <= facts
    assert q(tenant_db, 'SELECT count(*) FROM obligation_facts of JOIN fact_citations c ON c.fact_id = of.fact_id WHERE c.evidence_item_id = %s', (critic_item,))[0][0] == 0

    # No fact can point at it either: the backend does not find it by label, and refuses a citation of it.
    assert backend.post(f'/internal/evaluations/{evaluation}/evidence/lookup', {'labels': [label]}) == {'items': []}
    with pytest.raises(BackendError) as refused:
        backend.post(f'/internal/evaluations/{evaluation}/facts', {'step': 'agent.business_analyst', 'dropped': [], 'facts': [
            {'statement': 'Rests on what the Critic read.', 'kind': 'REQUIREMENT', 'confidence': 0.5, 'citations': [{'evidenceId': critic_item, 'quote': 'VP'}]}]})
    assert refused.value.code == 'CITATION_INVALID'
    assert q(tenant_db, "SELECT count(*) FROM facts WHERE evaluation_id = %s AND statement = 'Rests on what the Critic read.'", (evaluation,))[0][0] == 0


def test_what_a_lens_also_fetched_stays_citable_when_the_critic_reads_it_again(tenant_db, neo4j_driver, tmp_path, backend):
    evaluation = make_evaluation(tenant_db)
    same_as_the_business_analyst = 'SELECT issue_key, summary FROM rag_jira_stories ORDER BY issue_key'
    script = {**scripts(), SPECULATOR: [say({'ideas': [idea('Links expire', 'Approval links must expire after 24 hours.')]})],
              CRITIC: [tool('query_db', {'sql': same_as_the_business_analyst}), say({'verdicts': [verdict('S1', 'DROP')]})]}
    run = with_speculation(runner(tenant_db, neo4j_driver, tmp_path, evaluation, script=script)[0])
    assert run.run() == 'PUBLISHED'
    [(shared,)] = q(tenant_db, "SELECT e.label FROM evidence_items e JOIN fact_citations c ON c.evidence_item_id = e.id WHERE e.evaluation_id = %s", (evaluation,))
    assert backend.post(f'/internal/evaluations/{evaluation}/evidence/lookup', {'labels': [shared]})['items'][0]['label'] == shared


def test_a_failing_speculator_leaves_the_run_published_and_the_page_with_nothing_to_show(tenant_db, neo4j_driver, tmp_path):
    evaluation = make_evaluation(tenant_db)
    script = {**scripts(), SPECULATOR: [AIMessage(content='not json')] * 3}
    run, published = runner(tenant_db, neo4j_driver, tmp_path, evaluation, script=script)
    assert with_speculation(run).run() == 'PUBLISHED' and published == [evaluation]
    steps = q(tenant_db, "SELECT step_key, attempt, status FROM evaluation_steps WHERE evaluation_id = %s AND step_key IN (%s, %s) ORDER BY step_key, attempt", (evaluation, SPECULATOR, CRITIC))
    assert steps == [(SPECULATOR, 1, 'FAILED'), (SPECULATOR, 2, 'FAILED'), (SPECULATOR, 3, 'FAILED')]
    assert q(tenant_db, 'SELECT count(*) FROM speculated_obligations WHERE evaluation_id = %s', (evaluation,))[0][0] == 0
    assert q(tenant_db, "SELECT count(*) FROM evaluation_events WHERE evaluation_id = %s AND kind = 'SPECULATION_SAVED'", (evaluation,))[0][0] == 0
    assert q(tenant_db, 'SELECT status FROM evaluations WHERE id = %s', (evaluation,)) == [('ANALYSING',)], 'the evaluation was not failed by it'


def test_the_switch_off_records_both_steps_skipped_and_asks_no_model(tenant_db, neo4j_driver, tmp_path):
    evaluation = make_evaluation(tenant_db)
    run, published = runner(tenant_db, neo4j_driver, tmp_path, evaluation, script=scripts())
    assert with_speculation(run, on=False).run() == 'PUBLISHED' and published == [evaluation]
    rows = q(tenant_db, "SELECT step_key, status, failure_code FROM evaluation_steps WHERE evaluation_id = %s AND step_key IN (%s, %s) ORDER BY step_key", (evaluation, SPECULATOR, CRITIC))
    assert rows == [(CRITIC, 'SKIPPED', 'SWITCHED_OFF'), (SPECULATOR, 'SKIPPED', 'SWITCHED_OFF')]
    assert q(tenant_db, 'SELECT count(*) FROM speculated_obligations WHERE evaluation_id = %s', (evaluation,))[0][0] == 0


def test_a_resume_reuses_the_finished_speculation_steps_through_the_database(tenant_db, neo4j_driver, tmp_path):
    evaluation = make_evaluation(tenant_db)
    script = {**scripts(), SPECULATOR: [say({'ideas': [idea('Links expire', 'Approval links must expire after 24 hours.')]})],
              CRITIC: [say({'verdicts': [verdict('S1', 'KEEP')]})]}

    def crash(request):
        raise SystemExit('the process was killed')
    first, _ = runner(tenant_db, neo4j_driver, tmp_path, evaluation, script=script, publish=crash)
    with pytest.raises(SystemExit):
        with_speculation(first).run()
    before = q(tenant_db, 'SELECT id, status FROM speculated_obligations WHERE evaluation_id = %s', (evaluation,))
    assert len(before) == 1
    # On resume no agent may be asked again: every answer would be an error.
    second, published = runner(tenant_db, neo4j_driver, tmp_path, evaluation, script={k: [AIMessage(content='asked again')] * 3 for k in [*scripts(), SPECULATOR, CRITIC]})
    assert with_speculation(second).run() == 'PUBLISHED' and published == [evaluation]
    assert q(tenant_db, "SELECT count(*) FROM evaluation_steps WHERE evaluation_id = %s AND step_key IN (%s, %s)", (evaluation, SPECULATOR, CRITIC))[0][0] == 2
    assert q(tenant_db, 'SELECT id, status FROM speculated_obligations WHERE evaluation_id = %s', (evaluation,)) == before


def test_a_run_with_fake_agents_reaches_review_through_the_real_publish_with_the_kept_idea_waiting_for_its_author(tenant_db, neo4j_driver, tmp_path, backend):
    """The whole flow the Author will meet: agents, speculation, the backend's own publish. Only the models and outside services are stand-ins."""
    evaluation = make_evaluation(tenant_db)
    script = {**scripts(),
              SPECULATOR: [say({'ideas': [idea('Links expire', 'Approval links must expire after 24 hours.'), idea('Vague', 'Be careful with approvals.', basis=())]})],
              CRITIC: [say({'verdicts': [verdict('S1', 'KEEP'), verdict('S2', 'DROP')]})]}
    run = with_speculation(runner(tenant_db, neo4j_driver, tmp_path, evaluation, script=script,
                                  publish=lambda r: backend.post(f'/internal/evaluations/{r.evaluation_id}/publish'))[0])
    assert run.run() == 'PUBLISHED'
    assert q(tenant_db, 'SELECT status FROM evaluations WHERE id = %s', (evaluation,)) == [('AWAITING_REVIEW',)]
    assert q(tenant_db, "SELECT count(*) FROM obligation_details WHERE evaluation_id = %s AND origin = 'GENERATED'", (evaluation,))[0][0] == 1, 'the evidence-backed draft'
    assert q(tenant_db, "SELECT count(*) FROM obligation_details WHERE evaluation_id = %s AND origin = 'SPECULATED'", (evaluation,))[0][0] == 0, 'no idea is an obligation until an Author submits it'
    assert sorted(q(tenant_db, 'SELECT title, status, dropped_by FROM speculated_obligations WHERE evaluation_id = %s', (evaluation,))) == [
        ('Links expire', 'PROPOSED', None), ('Vague', 'DROPPED', 'CRITIC')]
    kinds = [r[0] for r in q(tenant_db, 'SELECT kind FROM evaluation_events WHERE evaluation_id = %s ORDER BY seq', (evaluation,))]
    assert kinds.index('SPECULATION_SAVED') < kinds.index('PUBLISHED')


def test_the_publish_tells_the_requester_when_an_idea_is_kept_and_says_nothing_when_none_is(tenant_db, neo4j_driver, tmp_path, backend):
    told = {}
    for name, verdicts in (('kept', [verdict('S1', 'KEEP')]), ('none', [verdict('S1', 'DROP')])):
        evaluation = make_evaluation(tenant_db)
        with psycopg.connect(tenant_db['url'], autocommit=True) as c:
            c.execute(f"SET search_path TO {tenant_db['schema']}")
            c.execute("INSERT INTO workspace_users (id, email, password_hash, status, created_by, created_at, updated_at, password_changed_at) "
                      "VALUES (%s, %s, 'scrypt:test', 'ACTIVE', 'test', 'now', 'now', 'now') ON CONFLICT (email) DO NOTHING", ('user-' + name, 'author@example.test'))
        script = {**scripts(), SPECULATOR: [say({'ideas': [idea('Links expire', 'Approval links must expire after 24 hours.')]})], CRITIC: [say({'verdicts': verdicts})]}
        run = with_speculation(runner(tenant_db, neo4j_driver, tmp_path, evaluation, script=script,
                                      publish=lambda r: backend.post(f'/internal/evaluations/{r.evaluation_id}/publish'))[0])
        assert run.run() == 'PUBLISHED'
        told[name] = [r[0] for r in q(tenant_db, "SELECT kind FROM notifications WHERE ref = %s ORDER BY kind", (evaluation,))]
    assert 'SPECULATION_READY' in told['kept'] and 'REVIEW_WAITING' in told['kept']
    assert 'SPECULATION_READY' not in told['none'] and 'REVIEW_WAITING' in told['none']
