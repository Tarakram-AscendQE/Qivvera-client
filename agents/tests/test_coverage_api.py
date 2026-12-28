"""POST /v1/coverage-checks/{check_id}/run: the token first, a strict body as the backend sends it, one job per check at a time,
202 at once, and the credentials only in the job."""
import io
import logging
import uuid

import pytest
from fastapi.testclient import TestClient

from conftest import TOKEN
from qivvera_agents.app import create_app
from qivvera_agents.config import load_settings
from test_index_api import Later

CHECK = str(uuid.uuid4())
GITHUB_TOKEN = 'github_pat_coverage_api_secret'
OPENROUTER_KEY = 'sk-or-v1-coverage-api-secret'
AUTH = {'Authorization': 'Bearer ' + TOKEN}


def body(**over) -> dict:
    """As the backend's start builds it (backend/server/evaluation/coverage.mjs)."""
    base = {'tenant': 'test', 'applicationId': str(uuid.uuid4()), 'checkId': CHECK,
            'automation': {'repository': 'acme/verifiers', 'defaultBranch': 'main'}, 'model': 'anthropic/claude-sonnet-4.5',
            'obligations': [{'id': str(uuid.uuid4()), 'version': 1, 'title': 't', 'statement': 's', 'acceptanceCriteria': [],
                             'apis': ['POST /approve'], 'jiraKeys': ['VP-9'],
                             'policies': ['The requester must not approve.']}],
            'caseNote': None, 'cases': [{'key': 'VP-30', 'summary': 's', 'steps': '', 'linkedIssueKeys': ['VP-9'], 'updated': '2026-12-01'}],
            'secrets': {'githubAutomation': GITHUB_TOKEN, 'openrouterApiKey': OPENROUTER_KEY}}
    return {**base, **over}


@pytest.fixture
def service(settings_env):
    seen, executor = [], Later()

    def job(request, secrets):
        logging.getLogger('qivvera_agents').info('job saw %s', secrets.get('githubAutomation'), extra={'checkId': request['checkId']})
        seen.append(request)
        return 'SAVED'
    app = create_app(load_settings(settings_env), coverage_executor=executor, coverage_job=job)
    stream = io.StringIO()
    logging.getLogger('qivvera_agents').handlers[0].setStream(stream)
    return TestClient(app, raise_server_exceptions=False), seen, executor, stream


def post(client, b, check_id=CHECK, headers=AUTH):
    return client.post(f'/v1/coverage-checks/{check_id}/run', headers=headers, json=b)


def test_the_token_is_checked_before_anything_else(service):
    client, seen, _, _ = service
    for headers in ({}, {'Authorization': 'Bearer not-the-token'}):
        assert post(client, {'nonsense': True}, headers=headers).status_code == 401
    assert seen == []


def test_a_job_is_accepted_once_runs_with_no_credential_in_its_request_and_never_logs_one(service):
    client, seen, executor, stream = service
    assert post(client, body()).status_code == 202
    again = post(client, body())
    assert (again.status_code, again.json()['error']) == (409, 'RUN_ALREADY_ACTIVE')
    executor.run_all()
    assert len(seen) == 1 and 'secrets' not in seen[0] and GITHUB_TOKEN not in str(seen[0])
    assert CHECK in stream.getvalue() and GITHUB_TOKEN not in stream.getvalue()


@pytest.mark.parametrize('over', [
    {'extra': 1}, {'model': None}, {'secrets': {'githubAutomation': GITHUB_TOKEN}},
    {'automation': {'repository': 'acme/verifiers', 'defaultBranch': 'a/../b'}}, {'obligations': []},
    {'automation': {'repository': 'https://evil.test/x', 'defaultBranch': 'main'}}])
def test_a_body_that_is_not_the_backends_is_refused_without_echoing_secrets(service, over):
    client, seen, _, _ = service
    res = post(client, body(**over))
    assert res.status_code in (400, 422) and GITHUB_TOKEN not in res.text and OPENROUTER_KEY not in res.text and seen == []


def test_the_path_and_the_body_name_the_same_check(service):
    client, _, _, _ = service
    assert post(client, body(), check_id=str(uuid.uuid4())).status_code == 400
