"""The backend client (P-32): the agents service's only way to PostgreSQL data. Against the real backend: the token,
the tenant (added last, so a body cannot name another) and the backend's own error codes. Against a fake network:
redirects, oversized and unreadable answers, and an unreachable backend, none of which leak the token."""
from __future__ import annotations

import uuid

import httpx
import pytest

from conftest import TOKEN, make_evaluation
from qivvera_agents.backend_client import BackendClient, BackendError
from qivvera_agents.outbound import UpstreamError


def publish_path(evaluation: str) -> str:
    return f'/internal/evaluations/{evaluation}/publish'


def test_the_real_backend_checks_the_token_and_the_tenant_and_answers_with_its_own_codes(tenant_db, backend):
    with pytest.raises(BackendError) as error:
        backend.post(publish_path(str(uuid.uuid4())))
    assert (error.value.status, error.value.code) == (404, 'EVALUATION_NOT_FOUND')
    assert isinstance(error.value, UpstreamError)                       # a step records and retries it like any upstream failure

    evaluation = make_evaluation(tenant_db)                               # QUEUED: the agents have not finished
    with pytest.raises(BackendError) as error:
        backend.post(publish_path(evaluation))
    assert (error.value.status, error.value.code) == (409, 'EVALUATION_NOT_ANALYSING')

    with BackendClient(tenant_db['backendUrl'], 'not-the-token-' + 'x' * 32, 'test') as wrong:
        with pytest.raises(BackendError) as error:
            wrong.post(publish_path(evaluation))
    assert (error.value.status, error.value.code) == (401, 'SERVICE_TOKEN_REQUIRED')

    with BackendClient(tenant_db['backendUrl'], TOKEN, 'other') as other:
        for body in (None, {'tenant': 'test'}):                         # the client's tenant always wins over the body's
            with pytest.raises(BackendError) as error:
                other.post(publish_path(evaluation), body)
            assert (error.value.status, error.value.code) == (409, 'TENANT_MISMATCH')


def fake(handler) -> BackendClient:
    return BackendClient('http://backend.test:3000', TOKEN, 'test', transport=httpx.MockTransport(handler), max_bytes=1000)


def test_redirects_big_or_unreadable_answers_and_an_unreachable_backend_are_refused_in_words():
    seen = []

    def answer(response):
        def handler(request):
            seen.append(request)
            return response
        return handler
    cases = [
        (httpx.Response(307, headers={'Location': 'http://elsewhere.test/'}), 'BACKEND_REDIRECT_REFUSED'),
        (httpx.Response(200, content=b'[' + b'1,' * 1000 + b'1]'), 'BACKEND_RESPONSE_TOO_LARGE'),
        (httpx.Response(200, content=b'<html>'), 'BACKEND_INVALID_RESPONSE'),
        (httpx.Response(502, content=b'{"error": "lower case is not a code", "message": 7}'), 'BACKEND_HTTP_502'),
    ]
    for response, code in cases:
        with fake(answer(response)) as client, pytest.raises(BackendError) as error:
            client.post('/internal/evaluations/x/progress', {'secretish': 'value'})
        assert error.value.code == code and TOKEN not in str(error.value) and 'value' not in str(error.value)
    assert all(r.headers['Authorization'] == f'Bearer {TOKEN}' for r in seen) and len({r.url.host for r in seen}) == 1

    # A backend without an agents service configured (or an older one) has no internal routes: said in plain words.
    for code, status in (('ORIGIN_REJECTED', 403), ('NOT_FOUND', 404)):
        with fake(answer(httpx.Response(status, json={'error': code, 'message': 'browser words'}))) as client, pytest.raises(BackendError) as error:
            client.post('/internal/evaluations/x/progress')
        assert (error.value.code, error.value.status) == ('BACKEND_ROUTES_MISSING', status) and 'QIVVERA_AGENTS_URL' in str(error.value)

    def down(request):
        raise httpx.ConnectError('refused', request=request)
    with fake(down) as client, pytest.raises(BackendError) as error:
        client.post('/internal/evaluations/x/progress')
    assert error.value.code == 'BACKEND_UNREACHABLE' and TOKEN not in str(error.value)


def test_only_internal_paths_are_sent():
    sent = []
    with fake(lambda request: sent.append(request) or httpx.Response(200, json={})) as client:
        for path in ('/v1/evaluations/x/run', '/internal/../v1/x', '/internal/x?tenant=other', 'http://elsewhere.test/internal/x',
                     '/internal/', '/internal/x/../y'):
            with pytest.raises(ValueError):
                client.post(path)
        assert client.post('/internal/evaluations/x/steps') == {}
    assert len(sent) == 1 and sent[0].url.path == '/internal/evaluations/x/steps'
