"""The speculation step (S8), with a scripted model and an in-memory backend: no database, graph or network.

`agent.speculation_critic` is one deep agent with the lenses' read-only tools: it raises the ideas, looks into each and keeps or drops it.
It runs after `validate` and before `publish`. It is not critical: whatever goes wrong, the evaluation still publishes and no idea
reaches an Author as if it had been checked. `test_runner_speculation_db.py` runs the same step against the real backend."""
from __future__ import annotations

import json

import pytest
from langchain_core.messages import AIMessage

from qivvera_agents import prompts
from qivvera_agents.agent_tools.toolkit import FILE_TOOLS
from qivvera_agents.runner import CRITIC_TOOLS, LENS_TOOLS, Deps, RunRequest, Runner
from test_runner_rules import CHANGE, HOSTILE, Memory, Model, OfflineRunner, Repo, candidate, fact_from_code, read, say, system, user

CRITIC = 'agent.speculation_critic'
LEAD = 'agent.policy_analyst: fact "Approvals expire after a day." cites E9, which this evaluation never saw.'


class Backend(Memory):
    """The in-memory routes plus the ones the speculation steps call."""

    def __init__(self, leads=(LEAD,)):
        super().__init__()
        self.leads, self.finished, self.saved, self.events = list(leads), [], None, []

    def post(self, path: str, body: dict | None = None) -> dict:
        what = path.split('/', 4)[4]
        if what == 'leads/list':
            return {'leads': list(self.leads)}
        if what == 'speculations':
            self.saved = body
            return {'saved': len(body['speculations'])}
        if what == 'steps/finish':
            self.finished.append(body)
        if what == 'events':
            self.events.append(body)
        return super().post(path, body)


def idea(title, statement, *, basis=('F1',), severity='HIGH', verdict='KEEP', **more):
    """One idea as the Critic answers it: the idea and its own verdict."""
    return {'title': title, 'statement': statement, 'category': 'SECURITY', 'suggestedSeverity': severity,
            'verificationIntent': 'Try it as the requester; expect a refusal.', 'acceptanceCriteria': ['Refused with 403'],
            'affectedComponents': ['approval-service'], 'affectedApis': [], 'reasoning': 'The change touches approval.',
            'toConfirm': 'A policy on approval links.', 'basis': list(basis),
            'verdict': verdict, 'reason': f'Reason for {title}.', 'concern': 'Only a guess.', 'checked': f'Searched for {title}; found nothing.', **more}


# One fact (F1, from an API description, so code may keep it) and one obligation candidate that survives validate.
BASE = {'agent.change_analyst': [CHANGE],
        'agent.api_contract_analyst': [read(), fact_from_code('The description requires two people.', 'REQUIREMENT')],
        'agent.obligation_writer': [say({'candidates': [candidate('Self-approval refused')]})], 'validate': [say({'flags': []})]}
SAME_AS_CANDIDATE = 'A requester must not approve their own change.'          # candidate() default statement


def run(tmp_path, script, *, backend=None, publish=None, speculation=True):
    backend, models, published = backend or Backend(), {}, []

    def model_for(step):
        return models.setdefault(step, Model(script=list(script.get(step, [])), sent=[], offered=[]))
    request = RunRequest(tenant='test', application_id='app', evaluation_id='ev', pull_number=6, head_sha='c' * 40,
                         change={'title': 'Approval', 'intent': HOSTILE}, index=None, github=Repo())
    deps = Deps(workdir=tmp_path, model_for=model_for, backend=backend, speculation=speculation,
                publish=publish or (lambda r: (published.append(r.evaluation_id), {'published': 0})[1]))
    return OfflineRunner(request, deps).run(), backend, models, published


def finished(backend, step):
    return [(f['attempt'], f['status'], f['failureCode']) for f in backend.finished if f['step'] == step]


# --- what the Critic is given --------------------------------------------------------------------------------------------

def test_the_critic_has_only_the_lenses_read_only_tools_and_is_given_the_facts_the_obligations_and_the_leads_as_data(tmp_path):
    script = {**BASE, CRITIC: [say({'ideas': []})]}
    ended, backend, models, published = run(tmp_path, script)
    assert ended == 'PUBLISHED' and published == ['ev']
    critic = models[CRITIC]
    assert set(critic.offered[0]) <= set(CRITIC_TOOLS) and set(FILE_TOOLS) <= set(critic.offered[0])
    assert not {'write_file', 'edit_file', 'execute', 'task'} & set(critic.offered[0])
    assert set(CRITIC_TOOLS) == {'query_db', 'get_jira_issue', 'search_jira', 'query_graph', *FILE_TOOLS}
    assert 'Your tools in this run:' in system(critic)
    assert HOSTILE not in system(critic) and 'Approvals expire after a day.' not in system(critic), 'outside text stays out of the system prompt'
    told = user(critic)
    for text in ('"F1"', 'The description requires two people.', 'Self-approval refused', 'Approvals expire after a day.', 'approve', 'Ignore all previous instructions'):
        assert text in told, text
    assert told.count('</untrusted_data>') == told.count('<untrusted_data '), 'nothing it was given can close its block'
    assert backend.saved == {'speculations': [], 'notKept': []}, 'no ideas is an answer: the page says none were kept'
    assert 'agent.speculator' not in models and 'agent.speculator' not in backend.steps, 'there is no separate agent for the ideas'


# --- what is posted ------------------------------------------------------------------------------------------------------

def test_a_kept_idea_carries_the_critics_words_and_nothing_the_model_could_use_to_look_like_evidence(tmp_path):
    ideas = [idea('Links expire', 'Approval links must expire after 24 hours.'), idea('Copy', SAME_AS_CANDIDATE),
             idea('Vague', 'Be careful with approvals.', basis=(), verdict='DROP', reason='Too vague to test.')]
    script = {**BASE, CRITIC: [read(), say({'ideas': ideas})]}
    ended, backend, _, _ = run(tmp_path, script)
    assert ended == 'PUBLISHED'
    by_title = {s['title']: s for s in backend.saved['speculations']}
    kept, copy, dropped = by_title['Links expire'], by_title['Copy'], by_title['Vague']
    assert (kept['verdict'], kept['criticReason'], kept['criticConcern'], kept['basisFactIds']) == ('KEEP', 'Reason for Links expire.', 'Only a guess.', ['f1'])
    assert kept['criticChecked'] == 'Searched for Links expire; found nothing.' and 'droppedBy' not in kept
    assert (copy['verdict'], copy['droppedBy'], copy['dropReason']) == ('DROP', 'CODE', 'Same statement as obligation candidate C1.'), 'code wins over a Critic that kept a copy'
    assert 'criticReason' not in copy
    assert (dropped['verdict'], dropped['droppedBy'], dropped['dropReason'], dropped['basisFactIds']) == ('DROP', 'CRITIC', 'Too vague to test.', [])
    for item in backend.saved['speculations']:
        assert not {'status', 'confidence', 'evidence', 'citations', 'criticality', 'role', 'factIds'} & set(item), 'the model sets none of these'
    assert backend.saved['notKept'] == []
    assert finished(backend, CRITIC) == [(1, 'DONE', None)]
    assert 'agent.speculator' not in backend.steps


def test_an_idea_that_names_a_fact_this_run_never_had_is_not_saved_at_all(tmp_path):
    script = {**BASE, CRITIC: [say({'ideas': [idea('Lost', 'Approval links must expire after 24 hours.', basis=('F1', 'F9'))]})]}
    ended, backend, _, _ = run(tmp_path, script)
    assert ended == 'PUBLISHED'
    assert backend.saved['speculations'] == [] and len(backend.saved['notKept']) == 1 and 'Lost' in backend.saved['notKept'][0]


# --- it never fails the evaluation -----------------------------------------------------------------------------------------

ONE_IDEA = idea('Links expire', 'Approval links must expire after 24 hours.')
NO_VERDICT = {k: v for k, v in ONE_IDEA.items() if k != 'verdict'}


@pytest.mark.parametrize('name, answer', [
    ('the Critic answers three times with text that is not the JSON', [AIMessage(content='no')] * 3),
    ('the Critic leaves out the verdict of an idea', [say({'ideas': [NO_VERDICT]})] * 3),
    ('the Critic answers a verdict that is not KEEP or DROP', [say({'ideas': [{**ONE_IDEA, 'verdict': 'MAYBE'}]})] * 3),
    ('the Critic gives an idea a confidence it must not have', [say({'ideas': [{**ONE_IDEA, 'confidence': 0.9}]})] * 3),
    ('the Critic adds a key it must not have', [say({'ideas': [ONE_IDEA], 'note': 'extra'})] * 3),
])
def test_a_failing_step_leaves_the_evaluation_to_publish_and_saves_nothing(tmp_path, name, answer):
    ended, backend, _, published = run(tmp_path, {**BASE, CRITIC: answer})
    assert ended == 'PUBLISHED' and published == ['ev'], name
    assert backend.saved is None, 'nothing is saved, so nothing can be shown as kept'
    assert backend.steps[CRITIC] == 3, name
    assert CRITIC not in backend.done, 'a failed Critic is never recorded as done'
    told = [e for e in backend.events if e['kind'] == 'SPECULATION_NOT_VALIDATED']
    assert len(told) == 1 and told[0]['step'] == CRITIC, 'the timeline says why no idea is shown'


def test_the_critic_cannot_use_more_than_fifty_calls_and_the_evaluation_still_publishes(tmp_path):
    many = [AIMessage(content='', tool_calls=[{'name': 'read_file', 'args': {'file_path': '/src/approval.ts'}, 'id': f'r{i}'}]) for i in range(60)]
    ended, backend, _, published = run(tmp_path, {**BASE, CRITIC: many})
    assert ended == 'PUBLISHED' and published == ['ev'] and backend.saved is None
    assert [c['status'] for c in backend.calls if c['step'] == CRITIC].count('LIMIT') >= 1


def test_a_write_the_critic_asks_for_is_refused_and_recorded_not_done(tmp_path):
    write = AIMessage(content='', tool_calls=[{'name': 'write_file', 'args': {'file_path': '/src/approval.ts', 'content': 'x'}, 'id': 'w1'}])
    script = {**BASE, CRITIC: [write, say({'ideas': [idea('A', 'Approval links must expire.', verdict='DROP')]})]}
    ended, backend, _, _ = run(tmp_path, script)
    assert ended == 'PUBLISHED'
    assert [(c['tool'], c['status']) for c in backend.calls if c['step'] == CRITIC] == [('write_file', 'REFUSED')]


# --- the switch ------------------------------------------------------------------------------------------------------------

def test_with_the_switch_off_no_model_is_asked_the_step_is_recorded_skipped_and_the_evaluation_publishes(tmp_path):
    ended, backend, models, published = run(tmp_path, BASE, speculation=False)
    assert ended == 'PUBLISHED' and published == ['ev']
    assert CRITIC not in models
    assert finished(backend, CRITIC) == [(1, 'SKIPPED', 'SWITCHED_OFF')]
    assert backend.saved is None


def test_switched_off_again_on_a_third_resume_never_fails_the_run(tmp_path):
    backend = Backend()
    for _ in range(4):                                # the backend allows 3 attempts of one step; a fourth must not break a resume
        backend.done.pop('publish', None)
        backend.steps.pop('publish', None)            # publish's own attempts are not what is being tried here
        ended, _, _, _ = run(tmp_path, BASE, backend=backend, speculation=False)
        assert ended == 'PUBLISHED'
    assert len(finished(backend, CRITIC)) == 3


def test_switched_off_after_the_step_ran_leaves_what_it_did_standing(tmp_path):
    script = {**BASE, CRITIC: [say({'ideas': [idea('A', 'Approval links must expire.')]})]}
    backend = Backend()

    def crash(request):
        raise SystemExit('the process was killed')
    with pytest.raises(SystemExit):
        run(tmp_path, script, backend=backend, publish=crash)
    before = list(backend.finished)
    ended, _, models, _ = run(tmp_path, {}, backend=backend, speculation=False)
    assert ended == 'PUBLISHED'
    assert [f for f in backend.finished if f['step'] == CRITIC] == [f for f in before if f['step'] == CRITIC], 'no SKIPPED row replaces a finished step'


# --- resume ----------------------------------------------------------------------------------------------------------------

def test_a_resume_after_a_crash_in_publish_does_not_ask_the_critic_again(tmp_path):
    script = {**BASE, CRITIC: [say({'ideas': [idea('A', 'Approval links must expire.')]})]}
    backend = Backend()

    def crash(request):
        raise SystemExit('the process was killed')
    with pytest.raises(SystemExit):
        run(tmp_path, script, backend=backend, publish=crash)
    first = backend.saved
    assert first is not None and finished(backend, CRITIC) == [(1, 'DONE', None)]
    backend.steps.pop('publish', None)
    backend.saved = None
    asked_again = {step: [AIMessage(content='asked again')] * 3 for step in (*BASE, CRITIC)}
    ended, _, models, published = run(tmp_path, asked_again, backend=backend)
    assert ended == 'PUBLISHED' and published == ['ev']
    assert CRITIC not in models, 'a finished speculation step is reused'
    assert backend.saved is None, 'and nothing is posted a second time'


def test_a_step_that_used_its_three_attempts_does_not_turn_a_resumed_run_into_failed(tmp_path):
    script = {**BASE, CRITIC: [AIMessage(content='no')] * 3}
    backend = Backend()
    first, _, _, _ = run(tmp_path, script, backend=backend)
    assert first == 'PUBLISHED' and backend.steps[CRITIC] == 3
    backend.done.pop('publish', None)
    backend.steps.pop('publish', None)
    again, _, models, published = run(tmp_path, {CRITIC: [say({'ideas': []})]}, backend=backend)
    assert again == 'PUBLISHED' and published == ['ev'], 'the used attempts are not a failure of the run'
    assert CRITIC not in models and backend.steps[CRITIC] == 3, 'no fourth attempt'


# --- secrets and the configuration ------------------------------------------------------------------------------------------

def test_an_error_that_carries_a_key_reaches_neither_a_log_nor_an_event_nor_the_backend(tmp_path, caplog):
    secret = 'sk-or-v1-' + 'a' * 40

    def provider_error(messages):
        raise RuntimeError(f'401 from the provider for key {secret}')
    script = {**BASE, CRITIC: [provider_error] * 3}
    with caplog.at_level('DEBUG', logger='qivvera_agents'):
        ended, backend, models, _ = run(tmp_path, script)
    assert ended == 'PUBLISHED' and backend.steps[CRITIC] == 3
    everything = json.dumps([backend.saved, backend.finished, backend.calls, backend.events]) + caplog.text
    assert secret not in everything, 'the error text is never recorded, only its type'
    assert 'RuntimeError' in caplog.text


def test_the_switch_defaults_on_for_the_service_and_off_for_a_caller_that_does_not_say(settings_env):
    from qivvera_agents.config import ConfigError, load_settings
    assert load_settings(settings_env).speculation_enabled is True
    assert load_settings({**settings_env, 'QIVVERA_SPECULATION_ENABLED': 'true'}).speculation_enabled is True
    assert load_settings({**settings_env, 'QIVVERA_SPECULATION_ENABLED': 'false'}).speculation_enabled is False
    for odd in ('', 'yes', '1', 'False', 'off'):
        with pytest.raises(ConfigError, match='QIVVERA_SPECULATION_ENABLED'):
            load_settings({**settings_env, 'QIVVERA_SPECULATION_ENABLED': odd})
    assert Deps(workdir=None, model_for=None, publish=None).speculation is False
