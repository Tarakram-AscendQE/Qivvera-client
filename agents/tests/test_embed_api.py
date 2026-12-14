"""POST /v1/embed-query: the backend asks for the meaning of a search the author typed. Token first, a strict body,
embeddings only while this service has them switched on, and the typed text never in a response, a log line or an error."""
from __future__ import annotations

import io
import json
import logging

import pytest
from fastapi.testclient import TestClient

from conftest import TOKEN
from qivvera_agents.app import create_app
from qivvera_agents.config import load_settings
from qivvera_agents.embeddings import DIMENSIONS, FakeEmbedder
from qivvera_agents.outbound import UpstreamError

TEXT = 'payout approvals for suppliers'
AUTH = {'Authorization': f'Bearer {TOKEN}'}


class Broken:
    model = 'text-embedding-3-small'

    def embed(self, texts):
        raise UpstreamError('EMBEDDING_INVALID_RESPONSE', f'the provider choked on {texts[0]}')


@pytest.fixture
def make(settings_env):
    def build(embedder=None, enabled=True):
        env = {**settings_env, **({'QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED': 'true', 'OPENAI_API_KEY': 'sk-live-0123456789'} if enabled else {})}
        return TestClient(create_app(load_settings(env), embedder=embedder), raise_server_exceptions=False)
    return build


def test_the_service_token_comes_first(make):
    client = make(FakeEmbedder())
    for headers in ({}, {'Authorization': 'Bearer wrong-token'}, {'Authorization': TOKEN}):
        res = client.post('/v1/embed-query', json={'text': TEXT}, headers=headers)
        assert (res.status_code, res.json()['error']) == (401, 'SERVICE_TOKEN_REQUIRED')


def test_returns_the_model_and_one_vector_of_the_expected_size(make):
    embedder = FakeEmbedder()
    res = make(embedder).post('/v1/embed-query', json={'text': TEXT}, headers=AUTH)
    assert res.status_code == 200
    body = res.json()
    assert sorted(body) == ['embedding', 'model']
    assert body['model'] == embedder.model
    assert len(body['embedding']) == DIMENSIONS and all(isinstance(v, float) for v in body['embedding'])
    assert embedder.calls == 1


def test_switched_off_means_a_clear_refusal_and_no_provider_call(make):
    res = make(embedder=None, enabled=False).post('/v1/embed-query', json={'text': TEXT}, headers=AUTH)
    assert (res.status_code, res.json()['error']) == (409, 'EMBEDDINGS_DISABLED')
    assert TEXT not in res.text


@pytest.mark.parametrize('body', [
    {}, {'text': ''}, {'text': 'x' * 101}, {'text': 5}, {'text': None}, {'text': 'two\nlines'}, {'text': 'bell\x07'},
    {'text': TEXT, 'tenant': 'acme'}, {'text': TEXT, 'applicationId': 'a'}, [TEXT],
])
def test_a_strict_body_one_to_a_hundred_characters_without_control_characters(make, body):
    embedder = FakeEmbedder()
    res = make(embedder).post('/v1/embed-query', json=body, headers=AUTH)
    assert (res.status_code, res.json()['error']) == (400, 'INVALID_REQUEST')
    assert embedder.calls == 0


def test_exactly_one_hundred_characters_is_allowed(make):
    assert make(FakeEmbedder()).post('/v1/embed-query', json={'text': 'x' * 100}, headers=AUTH).status_code == 200


def test_a_provider_failure_is_a_503_that_does_not_echo_the_text(make):
    res = make(Broken()).post('/v1/embed-query', json={'text': TEXT}, headers=AUTH)
    assert (res.status_code, res.json()['error']) == (503, 'EMBEDDING_UNAVAILABLE')
    assert TEXT not in res.text and 'choked' not in res.text


def test_the_typed_text_never_reaches_a_log(make):
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    logger = logging.getLogger('qivvera_agents')
    logger.addHandler(handler)
    previous = logger.level
    logger.setLevel(logging.DEBUG)
    try:
        client = make(FakeEmbedder())
        client.post('/v1/embed-query', json={'text': TEXT}, headers=AUTH)
        make(Broken()).post('/v1/embed-query', json={'text': TEXT}, headers=AUTH)
        client.post('/v1/embed-query', json={'text': TEXT, 'extra': 1}, headers=AUTH)
    finally:
        logger.removeHandler(handler)
        logger.setLevel(previous)
    logged = stream.getvalue()
    assert TEXT not in logged and 'choked' not in logged and json.dumps(TEXT) not in logged
