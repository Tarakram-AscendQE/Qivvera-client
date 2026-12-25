"""POST /v1/policy-mapping-rounds/{round_id}/run: the token first, a strict body exactly as the backend sends it, one job per round
at a time, 202 at once, and the credentials only in the job (never in a response, the job's request or a log line)."""
from __future__ import annotations

import io
import logging
import uuid

import pytest
from fastapi.testclient import TestClient

from conftest import TOKEN
from qivvera_agents.app import create_app
from qivvera_agents.config import load_settings
from test_index_api import Later

ROUND = str(uuid.uuid4())
GITHUB_TOKEN = 'github_pat_mapping_api_secret'
OPENROUTER_KEY = 'sk-or-v1-mapping-api-secret'
SECRETS = (GITHUB_TOKEN, OPENROUTER_KEY)
AUTH = {'Authorization': 'Bearer ' + TOKEN}


def body(**over) -> dict:
    """As the backend's start builds it (backend/server/evaluation/policy-mapping.mjs)."""
    base = {'tenant': 'test', 'applicationId': str(uuid.uuid4()), 'frozenSetId': str(uuid.uuid4()), 'roundId': ROUND, 'round': 1,
            'policies': {'repository': 'acme/vendorpay-policies', 'defaultBranch': 'main', 'ref': 'COMMIT', 'commit': 'e' * 40},
            'model': 'anthropic/claude-sonnet-4.5',
            'obligations': [{'id': str(uuid.uuid4()), 'version': 1, 'title': 'Prevent requester self-approval', 'statement': 'The requester cannot approve.',
                             'acceptanceCriteria': ['Refused with 403'], 'components': ['bank-changes'], 'apis': ['POST /approve'],
                             'facts': [{'id': str(uuid.uuid4()), 'statement': 'FIN-001 applies.', 'step': 'agent.policy_analyst'}]}],
            'secrets': {'githubPolicies': GITHUB_TOKEN, 'openrouterApiKey': OPENROUTER_KEY}}
    return {**base, **over}


@pytest.fixture
def service(settings_env):
    seen, executor = [], Later()

    def job(request, secrets):
        key = secrets.get('openrouterApiKey') if secrets.has('openrouterApiKey') else 'no key'
        logging.getLogger('qivvera_agents').info('job saw %s and %s', secrets.get('githubPolicies'), key)
        seen.append((request, secrets))
        if request['round'] == 13:
            raise RuntimeError(f'boom with {secrets.get("githubPolicies")}')
        return 'SAVED'
    app = create_app(load_settings(settings_env), mapping_executor=executor, mapping_job=job)
    stream = io.StringIO()
    logging.getLogger('qivvera_agents').handlers[0].setStream(stream)
    return TestClient(app, raise_server_exceptions=False), seen, executor, stream


def post(client, b, round_id=ROUND, headers=AUTH):
    return client.post(f'/v1/policy-mapping-rounds/{round_id}/run', headers=headers, json=b)


def test_the_token_is_checked_before_anything_else(service):
    client, _, executor, _ = service
    for headers in ({}, {'Authorization': 'Bearer not-the-token'}, {'Authorization': TOKEN}):
        for b in (body(), {'nonsense': True}):
            response = post(client, b, headers=headers)
            assert (response.status_code, response.json()['error']) == (401, 'SERVICE_TOKEN_REQUIRED')
    assert not executor.jobs


def with_policies(**over):
    return body(policies={**body()['policies'], **over})


@pytest.mark.parametrize('b', [
    body(extra=1),
    body(model=None),                                                       # a key without the model the Author confirmed
    body(secrets={'githubPolicies': GITHUB_TOKEN}),                         # a model without its key
    body(secrets={'githubPolicies': GITHUB_TOKEN, 'openrouterApiKey': OPENROUTER_KEY, 'jiraApiToken': 'x'}),
    body(secrets={'githubPolicies': '', 'openrouterApiKey': OPENROUTER_KEY}),
    with_policies(commit=None),                                             # round 1 names its commit
    with_policies(ref='HEAD'),                                              # Check again reads the head; it names none
    with_policies(ref='MAIN'), with_policies(commit='E' * 40), with_policies(repository='https://evil.example/x'),
    with_policies(defaultBranch='main..x/../../'), with_policies(defaultBranch='a b'),
    body(model='anthropic/claude sonnet'), body(obligations=[]), body(roundId=str(uuid.uuid4())), body(applicationId='app-1'),
    body(obligations=[{**body()['obligations'][0], 'id': 'ob-1'}]), body(obligations=[{**body()['obligations'][0], 'version': 0}]),
    body(obligations=[{**body()['obligations'][0], 'facts': [{'id': 'fact-1', 'statement': 'x', 'step': None}]}]),
    body(obligations=[{**body()['obligations'][0], 'confidence': 1}]),
])
def test_a_strict_body(service, b):
    client, _, executor, _ = service
    response = post(client, b)
    assert response.status_code == 400, response.text
    assert not any(s in response.text for s in SECRETS)
    assert not executor.jobs


def test_the_path_names_the_round_of_the_body(service):
    client, _, executor, _ = service
    assert post(client, body(), round_id='not-a-uuid').status_code == 400
    assert post(client, body(), round_id=str(uuid.uuid4())).json()['error'] == 'INVALID_REQUEST'
    assert not executor.jobs


def test_a_head_round_and_a_round_without_ai_are_accepted(service):
    client, seen, executor, _ = service
    head = with_policies(ref='HEAD', commit=None) | {'round': 2}
    assert post(client, head).status_code == 202
    executor.run_all()
    no_ai = body(roundId=(other := str(uuid.uuid4())), model=None, secrets={'githubPolicies': GITHUB_TOKEN})
    assert post(client, no_ai, round_id=other).status_code == 202
    executor.run_all()
    assert [r['policies']['ref'] for r, _ in seen] == ['HEAD', 'COMMIT'] and seen[1][0]['model'] is None
    assert not seen[1][1].has('openrouterApiKey')


def test_accepted_once_per_round_with_the_credentials_only_in_the_job(service):
    client, seen, executor, stream = service
    first = post(client, body())
    assert (first.status_code, first.json()) == (202, {'accepted': True})
    busy = post(client, body())
    assert (busy.status_code, busy.json()['error']) == (409, 'RUN_ALREADY_ACTIVE')
    assert post(client, body(tenant='other')).status_code == 202, 'a round is one per tenant: the same id in another tenant is its own'
    executor.run_all()
    request, secrets = seen[0]
    assert 'secrets' not in request and request['roundId'] == ROUND and request['obligations'][0]['facts'][0]['step'] == 'agent.policy_analyst'
    assert secrets.get('githubPolicies') == GITHUB_TOKEN and 'RunSecrets(<2 redacted>)' == repr(secrets)
    logged = stream.getvalue()
    assert 'job saw [redacted] and [redacted]' in logged and not any(s in logged for s in SECRETS)
    assert '"roundId": "' + ROUND in logged and '"tenant": "test"' in logged
    assert post(client, body()).status_code == 202, 'free again after the job'


def test_a_job_that_raises_is_logged_by_type_only_and_frees_the_round(service):
    client, _, executor, stream = service
    assert post(client, body(round=13)).status_code == 202
    executor.run_all()
    logged = stream.getvalue()
    assert 'Policy mapping round failed: RuntimeError' in logged and 'boom' not in logged and GITHUB_TOKEN not in logged
    assert post(client, body(round=13)).status_code == 202
