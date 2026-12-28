"""One failed test compared with its obligation (D30, spec/verification-workflow/SPEC-disposition.md): the route and the job, with a fake
automation repository, a scripted model and a fake backend, through the real GitHub and backend clients. The analyst reads the test as it was
at the commit it ran at, and is not told that it failed. Every comparison ends in one save or one fail."""
import io
import json
import logging
import uuid

import httpx
import pytest
from fastapi.testclient import TestClient

from conftest import TOKEN
from qivvera_agents.app import create_app
from qivvera_agents.backend_client import BackendClient
from qivvera_agents.config import load_settings
from qivvera_agents.coverage import SCRIPT_LIMIT
from qivvera_agents.coverage_api import ComparisonBody
from qivvera_agents.coverage_job import run_comparison
from test_coverage import HELPERS, SPEC
from test_coverage_job import MODEL, Model
from test_index_api import Later
from test_mapping_job import COMMIT, GITHUB_TOKEN, HEAD, OPENROUTER_KEY, SERVICE_TOKEN, GitHub

CHECK, OB = str(uuid.uuid4()), str(uuid.uuid4())
AUTH = {'Authorization': 'Bearer ' + TOKEN}
OBLIGATION = {'id': OB, 'version': 1, 'title': 'Approval', 'statement': 'A Finance Approver may approve a bank account change.', 'acceptanceCriteria': [],
              'apis': [], 'jiraKeys': [], 'policies': ['The person who requested a bank account change cannot approve it.']}
FILES = {'tests/bank.spec.ts': SPEC.encode(), 'tests/helpers.ts': HELPERS.encode(), 'tests/other.spec.ts': b"test('not asked about', async () => {});\n"}
CONFLICT = {'test': 'S1', 'verdict': 'CONFLICT', 'quote': 'expect(res.status()).toBe(200)', 'obligationQuote': OBLIGATION['policies'][0],
            'reason': 'It expects the approval to pass; the policy refuses it.'}


def body(**over) -> dict:
    """As the backend's ask builds it (backend/server/evaluation/test-conflicts.mjs)."""
    return {'tenant': 'acme', 'applicationId': str(uuid.uuid4()), 'checkId': CHECK, 'automation': {'repository': 'acme/verifiers', 'commit': COMMIT},
            'model': MODEL, 'obligation': OBLIGATION, 'test': {'path': 'tests/bank.spec.ts', 'line': 2, 'title': 'approves a change VP-17'},
            'secrets': {'githubAutomation': GITHUB_TOKEN, 'openrouterApiKey': OPENROUTER_KEY}, **over}


def answer(*matches):
    return Model({'obligations': [{'obligation': 'O1', 'matches': list(matches)}]})


def run(model=None, *, files=None, save=None, external_ai=True, hub=None, **over):
    """What happened, the one call the backend got, the model and the repository."""
    hub = hub or GitHub(repository='acme/verifiers')
    hub.commits = {COMMIT: FILES if files is None else files, HEAD: {'tests/bank.spec.ts': b'// changed since\n'}}
    model, calls = model or answer(), []

    def handler(request):
        what = request.url.path.removeprefix(f'/internal/conflict-checks/{CHECK}/')
        calls.append((what, json.loads(request.content)))
        return save if save is not None and what == 'save' else httpx.Response(200, json={'status': 'DONE'})
    backend = BackendClient('http://backend.test', SERVICE_TOKEN, 'acme', transport=httpx.MockTransport(handler))
    request = ComparisonBody.model_validate(body(**over)).model_dump(exclude={'secrets'})
    return run_comparison(request, github=hub.reader(), backend=backend, model_for=lambda: model, external_ai=external_ai), calls, model, hub


def test_a_disagreement_is_saved_with_both_texts_from_the_commit_the_test_ran_at():
    outcome, calls, model, hub = run(answer(CONFLICT))
    assert calls == [('save', {'tenant': 'acme', 'model': MODEL, 'conflict': {k: CONFLICT[k] for k in ('quote', 'obligationQuote', 'reason')}})]
    assert outcome == 'SAVED a disagreement' and len(model.asked) == 1
    assert not any('ref/heads' in path for path in hub.calls), 'never the newest commit'
    shown = model.asked[0][1].content
    assert OBLIGATION['policies'][0] in shown and 'bank-change-requests/${id}/approve' in shown, 'the policy and the helper it calls'
    assert 'not asked about' not in shown and '"S2"' not in shown and OB not in shown and GITHUB_TOKEN not in shown
    assert 'failed' not in shown.lower()


@pytest.mark.parametrize('matches', [[], [{'test': 'S1', 'verdict': 'COVERS', 'quote': 'expect(res.status()).toBe(200)', 'reason': 'Checks it.'}],
                                     [{'test': 'S1', 'verdict': 'PARTIAL', 'quote': 'expect(res.status()).toBe(999)', 'reason': 'Made up, but no disagreement.'}]])
def test_no_disagreement_is_saved_as_none(matches):
    outcome, calls, _, _ = run(answer(*matches))
    assert (outcome, calls) == ('SAVED no disagreement', [('save', {'tenant': 'acme', 'model': MODEL, 'conflict': None})])


@pytest.mark.parametrize('change', [{'quote': 'expect(res.status()).toBe(999)'}, {'obligationQuote': 'Nobody may ever approve it.'}, {'obligationQuote': None}, {'test': 'S2'}])
def test_a_disagreement_that_code_cannot_find_again_ends_as_failed_so_it_can_be_asked_again(change):
    _, calls, _, _ = run(answer({**CONFLICT, **change}))
    [(what, sent)] = calls
    assert (what, sent['code']) == ('fail', 'ANSWER_INVALID') and 'Ask again.' in sent['message']


def test_every_other_end_is_one_fail_with_its_code_and_no_secret():
    too_long = {**FILES, 'tests/bank.spec.ts': SPEC.encode() + b'// ' + b'x' * SCRIPT_LIMIT}
    cases = [('TEST_NOT_FOUND', {'test': {'path': 'tests/bank.spec.ts', 'line': 3, 'title': 'x'}}), ('TEST_NOT_FOUND', {'files': {'README.md': b'no code'}}),
             ('TESTS_TOO_LARGE', {'files': too_long}), ('AUTOMATION_READ_FAILED', {'hub': GitHub(repository='acme/verifiers', status=403)}),
             ('EXTERNAL_AI_DISABLED', {'external_ai': False}), ('MODEL_FAILED', {'model': Model(RuntimeError('sk-or-secret'))}),
             ('ANSWER_INVALID', {'model': Model({'obligations': []})}), ('JOB_FAILED', {'files': {'tests/bank.spec.ts': None}}),
             ('SAVE_REFUSED', {'save': httpx.Response(400, json={'error': 'QUOTE_NOT_EXACT'})}), ('SAVE_FAILED', {'save': httpx.Response(500, json={})})]
    for code, given in cases:
        outcome, calls, model, _ = run(**{'model': answer(CONFLICT), **given})
        what, sent = calls[-1]
        assert (what, sent['code'], outcome) == ('fail', code, f'FAILED {code}'), code
        assert len(calls) == (2 if code.startswith('SAVE') else 1) and len(model.asked) <= 1, code
        assert 'sk-or-secret' not in str(sent) and GITHUB_TOKEN not in str(sent), code


def test_an_answer_the_backend_no_longer_waits_for_is_not_followed_by_a_fail():
    outcome, calls, _, _ = run(answer(CONFLICT), save=httpx.Response(409, json={'error': 'CHECK_TIMED_OUT'}))
    assert (outcome, [what for what, _ in calls]) == ('SAVE_REFUSED CHECK_TIMED_OUT', ['save'])


@pytest.fixture
def service(settings_env):
    seen, executor = [], Later()

    def job(request, secrets):
        logging.getLogger('qivvera_agents').info('job saw %s', secrets.get('githubAutomation'), extra={'checkId': request['checkId']})
        seen.append(request)
        return 'SAVED'
    app = create_app(load_settings(settings_env), coverage_executor=executor, comparison_job=job)
    stream = io.StringIO()
    logging.getLogger('qivvera_agents').handlers[0].setStream(stream)
    return TestClient(app, raise_server_exceptions=False), seen, executor, stream


def post(client, sent, check_id=CHECK, headers=AUTH):
    return client.post(f'/v1/conflict-checks/{check_id}/run', headers=headers, json=sent)


def test_the_route_wants_the_token_and_runs_one_job_without_a_credential_in_its_request_or_the_log(service):
    client, seen, executor, stream = service
    for headers in ({}, {'Authorization': 'Bearer not-the-token'}):
        assert post(client, {'nonsense': True}, headers=headers).status_code == 401
    assert post(client, body(), check_id=str(uuid.uuid4())).status_code == 400
    assert post(client, body()).status_code == 202
    again = post(client, body())
    assert (again.status_code, again.json()['error']) == (409, 'RUN_ALREADY_ACTIVE')
    executor.run_all()
    assert len(seen) == 1 and 'secrets' not in seen[0] and GITHUB_TOKEN not in str(seen[0])
    assert CHECK in stream.getvalue() and GITHUB_TOKEN not in stream.getvalue()


@pytest.mark.parametrize('over', [
    {'extra': 1}, {'model': None}, {'secrets': {'githubAutomation': GITHUB_TOKEN}}, {'failure': 'Expected: 403'},
    {'automation': {'repository': 'acme/verifiers', 'commit': 'main'}}, {'automation': {'repository': 'https://evil.test/x', 'commit': COMMIT}},
    {'test': {'path': 'tests/bank.spec.ts', 'line': 0, 'title': 'x'}}])
def test_a_body_that_is_not_the_backends_is_refused_without_echoing_secrets(service, over):
    client, seen, _, _ = service
    res = post(client, body(**over))
    assert res.status_code in (400, 422) and GITHUB_TOKEN not in res.text and OPENROUTER_KEY not in res.text and seen == []
