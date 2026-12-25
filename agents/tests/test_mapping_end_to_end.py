"""Start verification to saved proposals, end to end (spec/verification-workflow/SPEC-policy-mapping.md, Checkpoint B).

A real backend (backend/test/policy-mapping-round-server.mjs) starts a verification round through its start route, and the request
it sent this service is posted to this service's real route. The round's job then runs here, with a scripted model and a fake GitHub
serving VendorPay's policies, and answers through the backend's real internal routes, which check every rule again. So both
directions of the contract are the real ones: what the backend sends, and what it accepts.

Run through `npm run test:agents` (node scripts/with-postgres.mjs); without its database the tests fail, never skip."""
from __future__ import annotations

import json
import os
import queue
import subprocess
import threading
from contextlib import contextmanager

import httpx
import pytest
from fastapi.testclient import TestClient

from conftest import REPO
from qivvera_agents.app import create_app
from qivvera_agents.backend_client import BackendClient
from qivvera_agents.config import load_settings
from qivvera_agents.github import GitHubReader
from qivvera_agents.mapping_job import NO_AI_NOTE, run_round
from test_index_api import Later
from test_mapping_job import HEAD, GitHub, Model, answer_for, vendorpay
from test_policy_mapping import COMMIT

PREFIX = 'ROUND_SERVER '


class RoundServer:
    def __init__(self, process: subprocess.Popen):
        self.process, self.lines = process, queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()
        self.started = self._next(timeout=180)

    def _read(self):
        for line in self.process.stdout:
            if line.startswith(PREFIX):
                self.lines.put(json.loads(line[len(PREFIX):]))
        self.lines.put(None)

    def _next(self, timeout: float = 30):
        try:
            value = self.lines.get(timeout=timeout)
        except queue.Empty:
            value = None
        if value is None:
            pytest.fail('The round server gave no answer.')
        return value

    def ask(self, command: str):
        self.process.stdin.write(command + '\n')
        self.process.stdin.flush()
        return self._next()


@contextmanager
def round_server(mode: str, tmp_path):
    if not os.environ.get('QIVVERA_TEST_POSTGRES_URL'):
        pytest.fail('No test PostgreSQL. Run through `npm run test:agents` (node scripts/with-postgres.mjs).')
    errors = open(tmp_path / 'round-server.log', 'w')
    process = subprocess.Popen(['node', 'test/policy-mapping-round-server.mjs', mode], cwd=REPO / 'backend', stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=errors, text=True)
    try:
        try:
            server = RoundServer(process)
        except BaseException:
            process.kill()
            errors.close()
            raise AssertionError('The round server did not start: ' + (tmp_path / 'round-server.log').read_text()[-2000:]) from None
        yield server
    finally:
        if process.poll() is None:
            process.stdin.close()
            try:
                process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                process.kill()
        errors.close()


def run_through_the_service(server: RoundServer, tmp_path, *, files=None, model=None, body=None, started=None) -> list[str]:
    """Posts the backend's request to this service's route and runs the job it accepted. Returns what the job reported."""
    started = started or server.started
    request = body or started['request']
    settings = load_settings({'QIVVERA_AGENTS_SERVICE_TOKEN': started['token'], 'QIVVERA_BACKEND_URL': started['backendUrl'],
                              'QIVVERA_AGENTS_WORKDIR': str(tmp_path)})
    github = GitHub(files, token=request['secrets']['githubPolicies'], repository=request['policies']['repository'])
    outcomes, executor = [], Later()

    def job(round_request, secrets):
        reader = GitHubReader(secrets.get('githubPolicies'), round_request['policies']['repository'], transport=httpx.MockTransport(github.handler))
        with reader, BackendClient(settings.backend_url, settings.service_token, round_request['tenant']) as backend:
            outcomes.append(run_round(round_request, github=reader, backend=backend, model_for=lambda: model, external_ai=True))
        return outcomes[-1]
    client = TestClient(create_app(settings, mapping_executor=executor, mapping_job=job), raise_server_exceptions=False)
    response = client.post(f'/v1/policy-mapping-rounds/{started["roundId"]}/run', headers={'Authorization': 'Bearer ' + started['token']}, json=request)
    assert (response.status_code, response.json()) == (202, {'accepted': True}), 'the backend\'s own request is accepted as it is sent'
    executor.run_all()
    return outcomes


def the_round(server: RoundServer) -> dict:
    [only] = server.ask('view')['rounds']
    return only


def verification_notices(server: RoundServer) -> list[dict]:
    return [n for n in server.ask('notices') if n['kind'].startswith('VERIFICATION_')]


def test_a_round_started_by_the_backend_is_saved_with_the_policy_analysts_checked_link(tmp_path):
    model = Model(answer_for([{'obligation': 'O1', 'links': [{'policy': 'FIN-001.1', 'quote': 'cannot approve it',
                                                              'reason': 'A requester approving their own change is what FIN-001.1 forbids.'}]}]))
    with round_server('ai', tmp_path) as server:
        assert server.started['request']['model'] and server.started['request']['policies']['commit'] == COMMIT
        assert run_through_the_service(server, tmp_path, model=model) == ['SAVED 1 proposals, 0 suggestions']
        saved = the_round(server)
        assert (saved['status'], saved['model'], saved['policiesCommit'], saved['note']) == ('AWAITING_AUTHOR', server.started['request']['model'], COMMIT, None)
        assert len(saved['policies']) == 14 and {p['commitSha'] for p in saved['policies']} == {COMMIT}
        [proposal] = saved['proposals']
        obligation = server.started['request']['obligations'][0]
        assert (proposal['obligationId'], proposal['obligationVersion'], proposal['quote'], proposal['proposedBy']) == (
            obligation['id'], obligation['version'], 'cannot approve it', 'agent.policy_analyst')
        assert (proposal['policy']['policyObligationId'], proposal['policy']['statement']) == (
            'FIN-001.1', 'The person who requested a bank account change cannot approve it.')
        [notice] = verification_notices(server)
        assert (notice['kind'], notice['ref']) == ('VERIFICATION_LINKS_READY', server.started['request']['frozenSetId'])
    assert len(model.asked) == 1


def test_a_round_without_ai_is_saved_with_its_note_and_nothing_proposed(tmp_path):
    with round_server('no-ai', tmp_path) as server:
        assert server.started['request']['model'] is None and 'openrouterApiKey' not in server.started['request']['secrets']
        assert run_through_the_service(server, tmp_path, model=None) == ['SAVED 0 proposals, 0 suggestions']
        saved = the_round(server)
        assert (saved['status'], saved['model'], saved['note'], saved['aiConfirmed'], saved['proposals']) == ('AWAITING_AUTHOR', None, NO_AI_NOTE, False, [])
        assert len(saved['policies']) == 14
        [notice] = verification_notices(server)
        assert notice['kind'] == 'VERIFICATION_LINKS_READY' and 'Nothing was sent to a model' in notice['message']


def test_an_unreadable_policy_file_fails_the_round_and_the_backend_names_it(tmp_path):
    files = vendorpay({'policies/finance/broken.yaml': b'id: [unclosed'})
    with round_server('ai', tmp_path) as server:
        assert run_through_the_service(server, tmp_path, files=files, model=Model()) == ['FAILED POLICY_FILES_UNREADABLE']
        failed = the_round(server)
        assert (failed['status'], failed['failureCode'], failed['policies'], failed['proposals']) == ('FAILED', 'POLICY_FILES_UNREADABLE', [], [])
        assert 'policies/finance/broken.yaml (Not readable YAML.)' in failed['failureMessage']
        [notice] = verification_notices(server)
        assert notice['kind'] == 'VERIFICATION_FAILED' and 'broken.yaml' in notice['message']


def test_check_again_reads_the_head_and_the_backend_brings_back_the_confirmed_link(tmp_path):
    fin = {'policy': 'FIN-001.1', 'quote': 'cannot approve it', 'reason': 'A requester approving their own change is what FIN-001.1 forbids.'}
    sec = {'policy': 'SEC-001.1', 'quote': 'Screens show only the last four digits of any bank account.', 'reason': 'Same rule.'}
    with round_server('two', tmp_path) as server:
        obligations = server.started['request']['obligations']
        assert len(obligations) == 2
        first = Model(answer_for([{'obligation': 'O1', 'links': [fin]}, {'obligation': 'O2', 'links': [sec]}]))
        assert run_through_the_service(server, tmp_path, model=first) == ['SAVED 2 proposals, 0 suggestions']
        next_round = server.ask('again')       # O1's link confirmed, O2's removed: STOPPED, then Check again
        sent = next_round['request']
        assert (sent['round'], sent['policies']['ref'], sent['policies']['commit']) == (2, 'HEAD', None)
        second = Model(answer_for([{'obligation': 'O1', 'links': [sec]}, {'obligation': 'O2', 'links': [sec]}]))
        assert run_through_the_service(server, tmp_path, model=second, started={**server.started, **next_round}) == ['SAVED 2 proposals, 0 suggestions']
        earlier, latest = server.ask('view')['rounds']
        assert (earlier['status'], earlier['policiesCommit']) == ('STOPPED', COMMIT)
        assert (latest['status'], latest['policiesCommit']) == ('AWAITING_AUTHOR', HEAD)
        links = {(p['obligationId'], p['policy']['policyObligationId'], p['unchangedSinceRound']) for p in latest['proposals']}
        one, two = (o['id'] for o in obligations)
        assert links == {(one, 'FIN-001.1', 1), (one, 'SEC-001.1', None), (two, 'SEC-001.1', None)}
        assert {p['policy']['commitSha'] for p in latest['proposals']} == {HEAD}


def test_a_request_naming_another_tenant_changes_nothing_in_this_one(tmp_path):
    with round_server('ai', tmp_path) as server:
        other = {**server.started['request'], 'tenant': 'other'}
        model = Model(answer_for([{'obligation': 'O1', 'links': [{'policy': 'FIN-001.1', 'quote': 'cannot approve it', 'reason': 'x'}]}]))
        assert run_through_the_service(server, tmp_path, model=model, body=other) == ['SAVE_REFUSED TENANT_MISMATCH']
        untouched = the_round(server)
        assert (untouched['status'], untouched['policies'], untouched['proposals'], untouched['failureCode']) == ('RUNNING', [], [], None)
        assert verification_notices(server) == []
