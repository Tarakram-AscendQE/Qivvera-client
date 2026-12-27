"""POST /v1/applications/{id}/index: token first, a strict body, the tenant checked against the registry, one pass
per application at a time, and credentials kept to the job (never in a response or a log line)."""
from __future__ import annotations

import io
import json
import logging

import psycopg
import pytest
from fastapi.testclient import TestClient

from conftest import TOKEN
from qivvera_agents.app import create_app
from qivvera_agents.config import load_settings

APP = '0b7c2f8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f'
SECRET_VALUES = ['github_pat_index_dev_secret', 'ATATT_index_jira_secret', 'neo4j_index_password']


def body(**over):
    base = {'tenant': 'test', 'trigger': 'MANUAL', 'embeddingsAllowed': True,
            'development': {'repository': 'acme/app', 'defaultBranch': 'main', 'apiSpecPath': 'openapi.yaml'},
            'jira': {'site': 'acme-team.atlassian.net', 'email': 'reader@acme.example', 'projectKeys': ['VP'], 'mapping': {'acceptanceCriteriaField': 'customfield_10034'}},
            'graphStore': {'uri': 'bolt://127.0.0.1:7687', 'user': 'neo4j', 'password': SECRET_VALUES[2]},
            'secrets': {'githubDevelopment': SECRET_VALUES[0], 'jiraApiToken': SECRET_VALUES[1]}}
    return {**base, **over}


class Later:
    """An executor that runs nothing until told to."""
    def __init__(self):
        self.jobs = []

    def submit(self, fn):
        self.jobs.append(fn)

    def run_all(self):
        while self.jobs:
            self.jobs.pop(0)()


@pytest.fixture
def service(tenant_db, settings_env):
    seen, executor = [], Later()

    def job(request, graph, embeddings_allowed):
        logging.getLogger('qivvera_agents').info('job saw %s and %s', request.secrets.get('jiraApiToken'), graph.password)
        seen.append((request, graph, embeddings_allowed))
        return []
    # The backend checks the tenant and the application before a pass is accepted (P-32), so APP must exist there.
    with psycopg.connect(tenant_db['url'], autocommit=True) as c:
        c.execute(f"INSERT INTO {tenant_db['schema']}.applications (id, name, normalized_name, description, repository_url, created_at) "
                  "VALUES (%s, 'Index API', %s, '', '', '2026-12-07T00:00:00.000Z') ON CONFLICT (id) DO NOTHING", (APP, f'index-api-{APP}'))
    settings = load_settings({**settings_env, 'QIVVERA_BACKEND_URL': tenant_db['backendUrl']})
    app = create_app(settings, index_executor=executor, index_job=job)
    stream = io.StringIO()
    logging.getLogger('qivvera_agents').handlers[0].setStream(stream)
    return TestClient(app, raise_server_exceptions=False), seen, executor, stream


AUTH = {'Authorization': 'Bearer ' + TOKEN}


def test_the_token_is_checked_before_anything_else(service):
    client, seen, executor, _ = service
    for b in (body(), {'nonsense': True}):
        response = client.post(f'/v1/applications/{APP}/index', json=b)
        assert (response.status_code, response.json()['error']) == (401, 'SERVICE_TOKEN_REQUIRED')
    assert not executor.jobs


def test_a_strict_body_and_a_ready_tenant(service):
    client, seen, executor, _ = service
    for b, code in ((body(extra=1), 400), (body(trigger='NIGHTLY'), 400), (body(targets=['EVERYTHING']), 400),
                    (body(graphStore={'uri': 'http://169.254.169.254/', 'user': 'neo4j', 'password': 'x'}), 400),
                    (body(xray={'region': 'mars', 'clientId': 'x'}), 400), (body(tenant='pending'), 404), (body(tenant='nobody'), 404),
                    (body(tenant='test; DROP SCHEMA x'), 404), (body(jira={**body()['jira'], 'site': 'evil.example'}), 400),
                    (body(development={**body()['development'], 'apiSpec': {'source': 'TEXT', 'text': 'openapi: 3.0.0'}}), 400),
                    (body(development={'repository': 'acme/app', 'defaultBranch': 'main', 'apiSpec': {'source': 'URL', 'text': 'openapi: 3.0.0'}}), 400),
                    (body(development={'repository': 'acme/app', 'defaultBranch': 'main', 'apiSpec': {'source': 'TEXT', 'text': ''}}), 400),
                    (body(development={'repository': 'acme/app', 'defaultBranch': 'main', 'apiSpec': {'source': 'TEXT', 'text': 'x' * 524_289}}), 400)):
        response = client.post(f'/v1/applications/{APP}/index', headers=AUTH, json=b)
        assert response.status_code == code, (b, response.text)
        assert not any(s in response.text for s in SECRET_VALUES)
    assert client.post('/v1/applications/not-a-uuid/index', headers=AUTH, json=body()).status_code == 400
    assert not executor.jobs


def test_accepted_once_per_application_with_credentials_only_in_the_job(service):
    client, seen, executor, stream = service
    first = client.post(f'/v1/applications/{APP}/index', headers=AUTH, json=body())
    assert (first.status_code, first.json()) == (202, {'accepted': True, 'targets': ['CODE_GRAPH', 'POLICY_GRAPH', 'API_DOCS', 'JIRA', 'XRAY', 'AUTOMATION_GRAPH']})
    busy = client.post(f'/v1/applications/{APP}/index', headers=AUTH, json=body())
    assert (busy.status_code, busy.json()['error']) == (409, 'INDEX_ALREADY_RUNNING')
    executor.run_all()
    request, graph, allowed = seen[0]
    assert (request.tenant, request.application_id, request.trigger, allowed) == ('test', APP, 'MANUAL', True)
    assert request.jira.acceptance_field == 'customfield_10034' and graph.uri == 'bolt://127.0.0.1:7687'
    assert SECRET_VALUES[0] not in repr(request) and 'RunSecrets(<' in repr(request.secrets)
    logged = stream.getvalue()
    assert 'job saw [redacted] and [redacted]' in logged and not any(s in logged for s in SECRET_VALUES)
    assert client.post(f'/v1/applications/{APP}/index', headers=AUTH, json=body()).status_code == 202, 'free again after the pass'


def test_the_automation_repository_and_its_token_reach_the_job_only(service):
    client, seen, executor, stream = service
    sent = body(automation={'repository': 'acme/tests', 'defaultBranch': 'main'}, targets=['AUTOMATION_GRAPH'])
    sent['secrets']['githubAutomation'] = 'github_pat_index_aut_secret'
    response = client.post(f'/v1/applications/{APP}/index', headers=AUTH, json=sent)
    assert response.status_code == 202, response.text
    executor.run_all()
    request = seen[0][0]
    assert request.automation == {'repository': 'acme/tests', 'defaultBranch': 'main'} and request.targets == ('AUTOMATION_GRAPH',)
    assert request.secrets.get('githubAutomation') == 'github_pat_index_aut_secret'
    assert 'github_pat_index_aut_secret' not in repr(request) + response.text + stream.getvalue()
