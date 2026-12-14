"""The agents service skeleton: configuration fails closed, secrets stay in request scope and out of logs, outbound
HTTP goes to fixed hosts only, and every /v1 route needs the service token."""
from __future__ import annotations

import io
import json
import logging
import os

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import BaseModel

from conftest import TOKEN
from qivvera_agents import logs
from qivvera_agents.app import create_app
from qivvera_agents.config import ConfigError, load_settings
from qivvera_agents.outbound import FixedHostClient, UpstreamError, allowed_host, checked_path
from qivvera_agents.run_secrets import RunSecrets


# --- configuration -------------------------------------------------------------------------------------------

def test_config_refuses_to_start_without_a_strong_token_and_names_variables_not_values(settings_env):
    for token in ('', 'short-token'):
        with pytest.raises(ConfigError) as error:
            load_settings({**settings_env, 'QIVVERA_AGENTS_SERVICE_TOKEN': token})
        assert 'QIVVERA_AGENTS_SERVICE_TOKEN' in str(error.value)
        assert 'short-token' not in str(error.value)
    # No database login (P-32): a leftover one stops the start, and its value is never echoed.
    with pytest.raises(ConfigError, match='QIVVERA_AGENTS_DATABASE_URL') as error:
        load_settings({**settings_env, 'QIVVERA_AGENTS_DATABASE_URL': 'postgresql://agents:s3cret-pw@db:5432/qivvera'})
    assert 's3cret-pw' not in str(error.value)
    # The backend is where every PostgreSQL read and write goes: required, an origin only.
    for backend in ('', 'ftp://backend', 'http://backend:3000/internal', 'http://user:pw@backend'):
        with pytest.raises(ConfigError, match='QIVVERA_BACKEND_URL'):
            load_settings({**settings_env, 'QIVVERA_BACKEND_URL': backend})
    with pytest.raises(ConfigError, match='QIVVERA_AGENTS_WORKDIR'):
        load_settings({**settings_env, 'QIVVERA_AGENTS_WORKDIR': 'relative/dir'})


def test_external_embeddings_are_off_unless_exactly_true_and_the_key_is_read_only_then(settings_env):
    off = load_settings({**settings_env, 'OPENAI_API_KEY': 'sk-should-not-be-read', 'QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED': 'TRUE'})
    assert (off.embeddings_enabled, off.embeddings_api_key) == (False, None)
    with pytest.raises(ConfigError, match='OPENAI_API_KEY'):
        load_settings({**settings_env, 'QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED': 'true'})
    on = load_settings({**settings_env, 'QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED': 'true', 'OPENAI_API_KEY': 'sk-live-0123456789'})
    assert on.embeddings_enabled and 'sk-live-0123456789' not in repr(on) and TOKEN not in repr(on)
    with pytest.raises(ConfigError, match='text-embedding-3-small'):
        load_settings({**settings_env, 'QIVVERA_EMBEDDING_MODEL': 'text-embedding-3-large'})


def test_start_runs_the_built_app_and_reloads_only_when_asked_exactly(settings_env, monkeypatch, capsys):
    from qivvera_agents import __main__ as entry
    calls = []
    monkeypatch.setattr(entry.uvicorn, 'run', lambda app, **options: calls.append((app, options)))
    for name in ('QIVVERA_AGENTS_RELOAD', 'QIVVERA_AGENTS_HOST', 'QIVVERA_AGENTS_PORT'):
        monkeypatch.delenv(name, raising=False)
    for name, value in settings_env.items():
        monkeypatch.setenv(name, value)

    monkeypatch.setenv('QIVVERA_AGENTS_RELOAD', 'TRUE')          # anything but exactly "true" keeps the deployed behaviour
    assert entry.main() == 0
    app, options = calls.pop()
    assert not isinstance(app, str) and 'reload' not in options
    assert (options['host'], options['port'], options['access_log'], options['server_header'], options['proxy_headers']) == ('127.0.0.1', 8700, False, False, False)

    monkeypatch.setenv('QIVVERA_AGENTS_RELOAD', 'true')          # local development (npm run agents:dev)
    assert entry.main() == 0
    app, options = calls.pop()
    assert app == 'qivvera_agents.__main__:app_from_env' and options['factory'] is True and options['reload'] is True
    assert options['reload_dirs'] == [str(entry.Path(entry.__file__).parent)] and options['host'] == '127.0.0.1'
    assert entry.app_from_env().title is not None                 # the factory builds the app from the environment

    monkeypatch.setenv('QIVVERA_AGENTS_SERVICE_TOKEN', 'short')   # settings are still checked first, in both modes
    assert entry.main() == 2 and calls == []
    assert 'QIVVERA_AGENTS_SERVICE_TOKEN' in capsys.readouterr().err


def test_the_service_has_no_database_index_and_run_need_only_the_backend(settings_env, monkeypatch):
    """P-32: no database login or URL. Index and run are checked with the backend before any work starts."""
    import psycopg                                                     # a test-only dependency: the service image has none
    monkeypatch.setattr(psycopg, 'connect', lambda *a, **k: pytest.fail('no database may be touched'))
    settings = load_settings({**settings_env, 'QIVVERA_EXTERNAL_AI_ENABLED': 'true'})   # the backend at 127.0.0.1:9 answers nothing
    assert not hasattr(settings, 'database_url') and settings.secret_values() == (TOKEN,)
    ran = []
    client = TestClient(create_app(settings, index_job=lambda *a: ran.append(a), run_job=lambda *a: ran.append(a)), raise_server_exceptions=False)
    assert client.get('/health').json() == {'status': 'ok'}
    application, evaluation = '0b7c2f8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f', '5d0f6a1e-2b3c-4d5e-8f9a-0b1c2d3e4f5a'
    development = {'repository': 'acme/app', 'defaultBranch': 'main'}
    index = {'tenant': 'test', 'trigger': 'MANUAL', 'embeddingsAllowed': False, 'development': development, 'secrets': {'githubDevelopment': 'github_pat_x'}}
    run = {'tenant': 'test', 'applicationId': application, 'pullNumber': 6, 'headSha': 'a' * 40, 'model': 'anthropic/claude-sonnet-4.5',
           'embeddingsAllowed': False, 'change': {'title': 'Approval'}, 'development': development,
           'secrets': {'githubDevelopment': 'github_pat_x', 'openrouterApiKey': 'sk-or-v1-secret'}}
    # Neither needs a database (P-32), only the backend, which here cannot be reached: refused before any work starts.
    for path, body, code in ((f'/v1/applications/{application}/index', index, 'BACKEND_UNREACHABLE'), (f'/v1/evaluations/{evaluation}/run', run, 'BACKEND_UNREACHABLE')):
        assert client.post(path, json=body).status_code == 401                       # the token still comes first
        assert client.post(path, headers={'Authorization': 'Bearer ' + TOKEN}, json={**body, 'extra': 1}).status_code == 400
        response = client.post(path, headers={'Authorization': 'Bearer ' + TOKEN}, json=body)
        assert (response.status_code, response.json()['error']) == (503, code)
        assert 'github_pat_x' not in response.text and 'sk-or-v1-secret' not in response.text
    assert ran == []


# --- run secrets and logs ------------------------------------------------------------------------------------

def test_run_secrets_never_show_a_value_and_never_touch_the_environment():
    before = dict(os.environ)
    secrets = RunSecrets({'jiraToken': 'ATATT-secret-value', 'githubToken': 'github_pat_secret'})
    assert 'ATATT-secret-value' not in repr(secrets) and 'ATATT-secret-value' not in str(secrets) and 'ATATT-secret-value' not in f'{secrets}'
    assert secrets.get('jiraToken') == 'ATATT-secret-value'
    with pytest.raises(KeyError, match='xraySecret'):
        secrets.get('xraySecret')
    with pytest.raises(AttributeError):
        secrets.extra = 1
    with pytest.raises(ValueError):
        RunSecrets({'empty': ''})
    assert dict(os.environ) == before


def test_logs_redact_every_known_secret_and_keep_ids():
    stream = io.StringIO()
    secret_filter = logs.configure([TOKEN])
    handler = logging.getLogger('qivvera_agents').handlers[0]
    handler.setStream(stream)
    secret_filter.add(7, ['ATATT-run-secret', 'ATATT-run-secret-longer'])
    logging.getLogger('qivvera_agents').info('jira said %s and %s', 'ATATT-run-secret-longer', TOKEN,
                                             extra={'tenant': 'acme', 'applicationId': 'app-1', 'evaluationId': 'ev-1'})
    secret_filter.remove(7)
    logging.getLogger('qivvera_agents').info('after the run: ATATT-run-secret')
    first, second = [json.loads(line) for line in stream.getvalue().splitlines()]
    assert first['message'] == 'jira said [redacted] and [redacted]'
    assert (first['tenant'], first['applicationId'], first['evaluationId']) == ('acme', 'app-1', 'ev-1')
    assert 'ATATT-run-secret' in second['message']  # removed after its run: only that run's values are filtered
    assert logs.redact('a-b-c a-b', ['a-b', 'a-b-c']) == '[redacted] [redacted]'


# --- outbound HTTP -------------------------------------------------------------------------------------------

def client(handler, host='api.github.com', **options):
    return FixedHostClient(host, service='GitHub', transport=httpx.MockTransport(handler), **options)


def test_only_fixed_hosts_and_safe_paths():
    for host in ('api.github.com', 'acme-team.atlassian.net', 'eu.xray.cloud.getxray.app', 'openrouter.ai', 'api.openai.com'):
        assert allowed_host(host)
    for host in ('evil.com', 'atlassian.net', 'acme.atlassian.net.evil.com', '169.254.169.254', 'localhost', 'a_b.atlassian.net', 'github.com'):
        assert not allowed_host(host)
        with pytest.raises(ValueError):
            FixedHostClient(host, service='x')
    assert checked_path('/repos/acme/app/pulls/6') == '/repos/acme/app/pulls/6'
    for path in ('repos', '//evil.com/x', '/a/../b', '/a\\b', 'https://evil.com/', '/a b', '/a\nb'):
        with pytest.raises(ValueError):
            checked_path(path)


def test_redirects_oversized_bodies_timeouts_and_errors_are_refused_in_words():
    redirect = client(lambda r: httpx.Response(302, headers={'location': 'https://evil.com/'}))
    with pytest.raises(UpstreamError) as error:
        redirect.request('GET', '/repos/acme/app')
    assert error.value.code == 'REDIRECT_REFUSED'
    big = client(lambda r: httpx.Response(200, content=b'x' * 2048, headers={'content-type': 'text/plain'}), max_bytes=1024)
    with pytest.raises(UpstreamError, match='more than 1024 bytes'):
        big.request('GET', '/x')

    def slow(request):
        raise httpx.ReadTimeout('slow', request=request)
    with pytest.raises(UpstreamError) as error:
        client(slow).request('GET', '/x')
    assert error.value.code == 'UPSTREAM_TIMEOUT'
    missing = client(lambda r: httpx.Response(404, json={'message': 'Not Found'}))
    assert missing.request('GET', '/x', missing_ok=True) is None
    with pytest.raises(UpstreamError) as error:
        missing.request('GET', '/x')
    assert (error.value.code, error.value.status) == ('UPSTREAM_HTTP_404', 404)
    seen = []
    ok = client(lambda r: (seen.append(r), httpx.Response(200, json={'id': 1}))[1], headers={'Authorization': 'Bearer github_pat_x'})
    assert ok.request('GET', '/repos/acme/app', params={'q': 'a&b=c'}) == {'id': 1}
    assert str(seen[0].url) == 'https://api.github.com/repos/acme/app?q=a%26b%3Dc'


def test_proxy_settings_in_the_environment_are_ignored(monkeypatch):
    monkeypatch.setenv('HTTPS_PROXY', 'http://127.0.0.1:9')
    assert httpx.Client(trust_env=True)._mounts  # what the environment would do to a default client
    real = FixedHostClient('api.github.com', service='GitHub')  # the real transport, not a mock
    assert not real._client._mounts  # no proxy transport was mounted from the environment
    real.close()


# --- the service ---------------------------------------------------------------------------------------------

class Body(BaseModel):
    apiToken: str
    count: int


def service(settings_env):
    app = create_app(load_settings(settings_env))

    @app.post('/v1/test-body')
    def body(value: Body) -> dict:
        return {'count': value.count}
    return TestClient(app, raise_server_exceptions=False)


def test_every_v1_route_needs_the_service_token(settings_env):
    api = service(settings_env)
    assert api.get('/health').json() == {'status': 'ok'}
    for headers in ({}, {'Authorization': 'Bearer wrong'}, {'Authorization': TOKEN}, {'Authorization': 'Bearer ' + TOKEN + 'x'}):
        response = api.get('/v1/ping', headers=headers)
        assert (response.status_code, response.json()['error']) == (401, 'SERVICE_TOKEN_REQUIRED')
    assert api.get('/v1/ping', headers={'Authorization': 'Bearer ' + TOKEN}).json() == {'status': 'ok', 'embeddingsEnabled': False}
    for path in ('/openapi.json', '/docs', '/redoc', '/v1/nothing'):
        assert api.get(path).status_code == 404


def test_bodies_are_capped_and_validation_never_echoes_a_value(settings_env):
    api = service(settings_env)
    auth = {'Authorization': 'Bearer ' + TOKEN}
    response = api.post('/v1/test-body', headers=auth, json={'apiToken': 'ATATT-do-not-echo', 'count': 'many'})
    assert response.status_code == 400 and 'ATATT-do-not-echo' not in response.text and 'many' not in response.text
    assert response.json()['fields'] == ['count']
    big = api.post('/v1/test-body', headers={**auth, 'content-type': 'application/json'}, content=b'{"a":"' + b'x' * 1_100_000 + b'"}')
    assert (big.status_code, big.json()['error']) == (413, 'BODY_TOO_LARGE')


def test_tracing_variables_stop_the_start_and_real_model_calls_are_off_by_default(settings_env):
    for name in ('LANGSMITH_TRACING', 'LANGCHAIN_TRACING_V2', 'LANGCHAIN_API_KEY'):
        with pytest.raises(ConfigError, match=name):
            load_settings({**settings_env, name: 'true'})
    settings = load_settings(settings_env)
    assert (settings.agents_enabled, settings.backend_url) == (False, 'http://127.0.0.1:9')
    assert load_settings({**settings_env, 'QIVVERA_EXTERNAL_AI_ENABLED': 'true'}).agents_enabled is True
    with pytest.raises(ConfigError, match='QIVVERA_BACKEND_URL'):
        load_settings({**settings_env, 'QIVVERA_BACKEND_URL': 'http://backend/internal?x=1'})
