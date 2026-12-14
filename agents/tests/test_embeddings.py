"""The two embeddings providers: the same model through OpenAI or through OpenRouter, chosen by configuration."""
import json

import httpx
import pytest

from qivvera_agents.config import ConfigError, load_settings
from qivvera_agents.embeddings import DIMENSIONS, OpenAIEmbedder, OpenRouterEmbedder, build_embedder
from qivvera_agents.outbound import UpstreamError

ENV = {'QIVVERA_AGENTS_SERVICE_TOKEN': 't' * 40, 'QIVVERA_BACKEND_URL': 'http://127.0.0.1:4000'}


def answering(seen: list, vectors=None):
    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        seen.append((str(request.url), request.headers['authorization'], body))
        out = vectors if vectors is not None else [[0.5] * DIMENSIONS for _ in body['input']]
        return httpx.Response(200, json={'data': [{'index': i, 'embedding': v} for i, v in enumerate(out)]})
    return httpx.MockTransport(handler)


def test_openrouter_uses_its_own_host_path_and_model_name_but_stores_the_same_model():
    seen: list = []
    vectors = OpenRouterEmbedder('sk-or-v1-test', transport=answering(seen)).embed(['a', 'b'])
    assert len(vectors) == 2 and len(vectors[0]) == DIMENSIONS
    url, auth, body = seen[0]
    assert url == 'https://openrouter.ai/api/v1/embeddings' and auth == 'Bearer sk-or-v1-test'
    assert body == {'model': 'openai/text-embedding-3-small', 'input': ['a', 'b']}
    assert OpenRouterEmbedder.model == OpenAIEmbedder.model == 'text-embedding-3-small'


def test_openai_still_sends_its_own_request():
    seen: list = []
    OpenAIEmbedder('sk-test', transport=answering(seen)).embed(['a'])
    url, _, body = seen[0]
    assert url == 'https://api.openai.com/v1/embeddings'
    assert body == {'model': 'text-embedding-3-small', 'input': ['a'], 'dimensions': DIMENSIONS}


def test_a_wrong_sized_vector_is_refused_and_named_for_the_provider():
    with pytest.raises(UpstreamError, match='OpenRouter returned a vector of the wrong size'):
        OpenRouterEmbedder('k', transport=answering([], vectors=[[0.1] * 3])).embed(['a'])


def test_a_401_is_reported_for_the_provider_asked():
    transport = httpx.MockTransport(lambda request: httpx.Response(401, json={'error': 'no'}))
    with pytest.raises(UpstreamError) as caught:
        OpenRouterEmbedder('bad', transport=transport).embed(['a'])
    assert caught.value.code == 'UPSTREAM_HTTP_401' and 'OpenRouter' in str(caught.value)


def test_the_provider_and_its_own_key_are_chosen_by_configuration():
    off = load_settings({**ENV, 'QIVVERA_EMBEDDINGS_PROVIDER': 'openrouter', 'OPENROUTER_API_KEY': 'sk-or-v1-x'})
    assert build_embedder(off) is None   # external embeddings are still off
    on = load_settings({**ENV, 'QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED': 'true', 'QIVVERA_EMBEDDINGS_PROVIDER': 'openrouter', 'OPENROUTER_API_KEY': 'sk-or-v1-x'})
    assert isinstance(build_embedder(on), OpenRouterEmbedder) and 'sk-or-v1-x' not in repr(on)
    assert 'sk-or-v1-x' in on.secret_values()
    default = load_settings({**ENV, 'QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED': 'true', 'OPENAI_API_KEY': 'sk-test'})
    assert isinstance(build_embedder(default), OpenAIEmbedder)
    # Each provider reads only its own key: an OpenRouter key under the OpenAI name is not picked up for OpenRouter.
    with pytest.raises(ConfigError, match='OPENROUTER_API_KEY'):
        load_settings({**ENV, 'QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED': 'true', 'QIVVERA_EMBEDDINGS_PROVIDER': 'openrouter', 'OPENAI_API_KEY': 'sk-or-v1-x'})
    with pytest.raises(ConfigError, match='QIVVERA_EMBEDDINGS_PROVIDER'):
        load_settings({**ENV, 'QIVVERA_EMBEDDINGS_PROVIDER': 'other'})
