"""A coverage check end to end: the real backend starts it, the request it sent is posted to this service's real route, the job
runs with a scripted model and a fake automation repository, and the backend's real internal save accepts the result. So both
directions of the contract are the real ones. Run through `npm run test:agents`."""
import subprocess
from contextlib import contextmanager

import pytest
from fastapi.testclient import TestClient

from conftest import REPO
from qivvera_agents.app import create_app
from qivvera_agents.backend_client import BackendClient
from qivvera_agents.config import load_settings
from qivvera_agents.coverage_job import run_check
from test_coverage_job import REPO as FILES, Model, github
from test_index_api import Later
from test_mapping_end_to_end import RoundServer


@contextmanager
def check_server(mode, tmp_path):
    errors = open(tmp_path / 'check-server.log', 'w')
    process = subprocess.Popen(['node', 'test/coverage-round-server.mjs', mode], cwd=REPO / 'backend', stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=errors, text=True)
    try:
        yield RoundServer(process)
    finally:
        if process.poll() is None:
            process.stdin.close()
            try:
                process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                process.kill()
        errors.close()


@pytest.mark.parametrize('mode', ['ai', 'no-ai'])
def test_what_the_job_saves_is_accepted_by_the_real_backend(mode, tmp_path):
    with check_server(mode, tmp_path) as server:
        started = server.started
        request = started['request']
        settings = load_settings({'QIVVERA_AGENTS_SERVICE_TOKEN': started['token'], 'QIVVERA_BACKEND_URL': started['backendUrl'],
                                  'QIVVERA_AGENTS_WORKDIR': str(tmp_path)})
        hub = github()
        hub.token, hub.repository = request['secrets']['githubAutomation'], request['automation']['repository']
        model = Model({'obligations': [{'obligation': 'O1', 'matches': [
            {'test': 'S2', 'verdict': 'COVERS', 'quote': 'expect(res.status()).toBe(403)', 'reason': 'Refuses.'},
            {'test': 'S1', 'verdict': 'CONFLICT', 'quote': 'expect(res.status()).toBe(200)', 'reason': 'Expects the approval to pass.',
             'obligationQuote': request['obligations'][0]['policies'][0]},
            {'test': 'T1', 'verdict': 'COVERS', 'quote': 'Approve your own change. Expect 403.', 'reason': 'Refuses.'}]}]})
        outcomes, executor = [], Later()

        def job(req, secrets):
            backend = BackendClient(settings.backend_url, settings.service_token, req['tenant'])
            try:
                outcomes.append(run_check(req, github=hub.reader(), backend=backend, model_for=lambda: model, external_ai=True))
            finally:
                backend.close()
            return outcomes[-1]
        app = create_app(settings, coverage_executor=executor, coverage_job=job)
        res = TestClient(app).post(f'/v1/coverage-checks/{request["checkId"]}/run', headers={'Authorization': 'Bearer ' + started['token']},
                                   json=request)
        assert res.status_code == 202, res.text
        executor.run_all()
        assert outcomes == ['SAVED 1 obligations']
        [check] = server.ask('view')['checks']
        [item] = check['items']
        assert (check['status'], check['automationTests'], len(FILES)) == ('DONE', 3, 3)
        expected = ('COVERED', 'COVERED') if mode == 'ai' else ('NOT_CONFIRMED', 'NOT_CONFIRMED')
        assert (item['scriptStatus'], item['caseStatus']) == expected
        disagreeing = [(m['quote'], m['obligationQuote']) for m in item['matches'] if m['verdict'] == 'CONFLICT']
        if mode == 'no-ai':
            assert model.asked == [] and disagreeing == []
        else:       # the policy's words reached the analyst, and the backend found them again in the policy the Author linked
            assert disagreeing == [('expect(res.status()).toBe(200)', 'The person who requested a bank account change cannot approve it.')]
