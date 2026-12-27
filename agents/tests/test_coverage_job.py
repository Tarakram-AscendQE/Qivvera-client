"""A coverage check's job (spec/verification-workflow/SPEC-test-coverage.md) with a fake automation repository, a scripted
model and a fake backend, through the real GitHub and backend clients: the tests read at the branch head, one model call per
batch, one save, and every failure ending in one fail with a code."""
import json
import logging
import uuid

import httpx
from langchain_core.messages import AIMessage

from qivvera_agents.backend_client import BackendClient
from qivvera_agents.coverage_api import CoverageBody
from qivvera_agents.coverage_job import run_check
from test_coverage import CASE, HELPERS, SPEC, obligation
from test_mapping_job import GITHUB_TOKEN, OPENROUTER_KEY, SERVICE_TOKEN, GitHub, HEAD

CHECK = str(uuid.uuid4())
MODEL = 'anthropic/claude-sonnet-4.5'
OB = str(uuid.uuid4())
REPO = {'tests/bank.spec.ts': SPEC.encode(), 'tests/helpers.ts': HELPERS.encode(), 'README.md': b'not code'}


class Backend:
    def __init__(self, save=None):
        self.save, self.calls = save or httpx.Response(200, json={'status': 'DONE'}), []

    def client(self):
        def handler(request):
            action = request.url.path.rsplit('/', 1)[1]
            assert request.url.path == f'/internal/coverage-checks/{CHECK}/{action}'
            self.calls.append((action, json.loads(request.content)))
            return self.save if action == 'save' else httpx.Response(200, json={'status': 'FAILED'})
        return BackendClient('http://backend.test', SERVICE_TOKEN, 'acme', transport=httpx.MockTransport(handler))


class Model:
    def __init__(self, answer):
        self.answer, self.asked = answer, []

    def invoke(self, messages):
        self.asked.append(messages)
        if isinstance(self.answer, Exception):
            raise self.answer
        return AIMessage(content=json.dumps(self.answer))


def github(files=None):
    hub = GitHub(repository='acme/verifiers')
    hub.commits[HEAD] = files if files is not None else REPO
    return hub


def request(**over):
    body = {'tenant': 'acme', 'applicationId': str(uuid.uuid4()), 'checkId': CHECK,
            'automation': {'repository': 'acme/verifiers', 'defaultBranch': 'main'}, 'model': MODEL,
            'obligations': [obligation(id=OB)], 'caseNote': None, 'cases': [CASE],
            'secrets': {'githubAutomation': GITHUB_TOKEN, 'openrouterApiKey': OPENROUTER_KEY}, **over}
    return CoverageBody.model_validate(body).model_dump(exclude={'secrets'})      # exactly as the route hands it to the job


def run(req=None, *, hub=None, model=None, backend=None, external_ai=True):
    hub, backend = hub or github(), backend or Backend()
    model = model or Model({'obligations': [{'obligation': 'O1', 'matches': []}]})
    outcome = run_check(req or request(), github=hub.reader(), backend=backend.client(), model_for=lambda: model, external_ai=external_ai)
    return outcome, backend, model, hub


def test_the_job_reads_the_head_asks_once_and_saves_statuses_with_a_checked_quote():
    answer = {'obligations': [{'obligation': 'O1', 'matches': [
        {'test': 'S2', 'verdict': 'COVERS', 'quote': 'expect(res.status()).toBe(403)', 'reason': 'Refuses the requester.'},
        {'test': 'T1', 'verdict': 'PARTIAL', 'quote': 'Approve. Expect 403.', 'reason': 'Does not say who else may not.'},
        {'test': 'S1', 'verdict': 'COVERS', 'quote': 'expect(res.status()).toBe(999)', 'reason': 'Made up.'}]}]}
    outcome, backend, model, hub = run(model=Model(answer))
    assert outcome.startswith('SAVED') and len(model.asked) == 1
    [(action, saved)] = backend.calls
    assert action == 'save'
    assert (saved['tenant'], saved['commit'], saved['model'], saved['tests']) == ('acme', HEAD, MODEL, 3)
    assert '1 answer' in saved['note']
    # Every test it read, so a person can later add one by name: its own title and its full one.
    assert [(t['path'], t['title'], t['fullTitle'], t['startLine'], t['endLine'], t['modifier']) for t in saved['testList']] == [
        ('tests/bank.spec.ts', 'approves a change VP-17', 'approves a change VP-17', 2, 5, ''),
        ('tests/bank.spec.ts', 'a requester cannot approve', 'a requester cannot approve', 6, 9, ''),
        ('tests/bank.spec.ts', 'old check', 'old check', 10, 12, 'skip')]
    [item] = saved['items']
    assert (item['obligationId'], item['obligationVersion'], item['scriptStatus'], item['caseStatus']) == (OB, 1, 'COVERED', 'NEEDS_UPDATE')
    assert hub.blobs_read() == 2                                        # the README is not test code
    shown = model.asked[0][1].content
    assert 'expect(res.status()).toBe(403)' in shown and OB not in shown and GITHUB_TOKEN not in shown


def test_without_ai_nothing_is_sent_and_nothing_is_called_covered_or_missing():
    outcome, backend, model, _ = run(request(model=None, secrets={'githubAutomation': GITHUB_TOKEN}))
    assert outcome.startswith('SAVED') and model.asked == []
    [(_, saved)] = backend.calls
    assert (saved['model'], saved['items'][0]['scriptStatus'], saved['items'][0]['caseStatus']) == (None, 'NOT_CONFIRMED', 'NOT_CONFIRMED')


def test_a_file_too_large_to_read_means_nothing_is_missing():
    _, backend, _, _ = run(hub=github({**REPO, 'tests/huge.spec.ts': b'x' * (600 * 1024)}))
    [(_, saved)] = backend.calls
    assert saved['items'][0]['scriptStatus'] == 'NOT_CHECKED' and 'could not be read' in saved['note']


def test_every_failure_ends_in_one_fail_and_never_in_a_partial_save(caplog):
    caplog.set_level(logging.INFO)
    cases = [
        (dict(model=Model(RuntimeError(f'key {OPENROUTER_KEY}'))), 'MODEL_FAILED'),
        (dict(model=Model({'obligations': []})), 'ANSWER_INVALID'),
        (dict(hub=GitHub(repository='acme/verifiers', status=404)), 'AUTOMATION_READ_FAILED'),
        (dict(external_ai=False), 'EXTERNAL_AI_DISABLED'),
    ]
    for kwargs, code in cases:
        outcome, backend, _, _ = run(**kwargs)
        assert [(a, d['code']) for a, d in backend.calls] == [('fail', code)], outcome
        assert OPENROUTER_KEY not in json.dumps(backend.calls) + caplog.text and GITHUB_TOKEN not in json.dumps(backend.calls) + caplog.text


def test_a_test_inside_a_group_keeps_its_own_title_beside_the_full_one():
    grouped = b"test.describe('bank changes', () => {\n  test('V1/self', async () => {});\n});\n"
    _, backend, _, _ = run(hub=github({'tests/group.spec.ts': grouped}))
    [(_, saved)] = backend.calls
    assert [(t['title'], t['fullTitle']) for t in saved['testList']] == [('V1/self', 'bank changes > V1/self')]


def test_a_repository_with_too_many_tests_sends_no_list_rather_than_a_cut_one(monkeypatch):
    monkeypatch.setattr('qivvera_agents.coverage_job.MAX_LISTED_TESTS', 2)
    _, backend, _, _ = run()
    [(_, saved)] = backend.calls
    assert saved['testList'] is None and saved['tests'] == 3 and 'too many tests to list' in saved['note']


def test_a_save_the_backend_refuses_ends_in_a_fail():
    outcome, backend, _, _ = run(backend=Backend(save=httpx.Response(400, json={'error': 'STATUS_MISMATCH', 'message': 'no'})))
    assert [a for a, _ in backend.calls] == ['save', 'fail'] and backend.calls[1][1]['code'] == 'SAVE_REFUSED'
    outcome, backend, _, _ = run(backend=Backend(save=httpx.Response(409, json={'error': 'CHECK_NOT_RUNNING', 'message': 'no'})))
    assert [a for a, _ in backend.calls] == ['save'] and outcome == 'SAVE_REFUSED CHECK_NOT_RUNNING'
