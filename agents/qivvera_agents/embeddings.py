"""Embeddings for the RAG collections (D8: OpenAI text-embedding-3-small, 1536 dimensions).

Two gates before any text leaves for OpenAI: the backend only asks for an index after the author's recorded
EMBEDDING consent, and this service only builds an embedder when QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED is true.
The provider is OpenAI (default) or OpenRouter (QIVVERA_EMBEDDINGS_PROVIDER); both serve text-embedding-3-small. Tests use FakeEmbedder: deterministic, no network.
"""
from __future__ import annotations

import hashlib
import math
from typing import Protocol

import httpx

from .outbound import FixedHostClient, UpstreamError

DIMENSIONS = 1536
MODEL = 'text-embedding-3-small'
BATCH = 64
MAX_INPUT_CHARS = 24000


class Embedder(Protocol):
    model: str

    def embed(self, texts: list[str]) -> list[list[float]]: ...


class FakeEmbedder:
    """A deterministic unit vector per text (a hash spread over 1536 dimensions). For tests only."""
    model = 'fake-embedding-1536'

    def __init__(self):
        self.calls = 0

    def embed(self, texts: list[str]) -> list[list[float]]:
        self.calls += 1
        out = []
        for text in texts:
            seed = hashlib.sha256(text.encode()).digest()
            raw = [((seed[i % 32] + i * 31) % 251) / 251 - 0.5 for i in range(DIMENSIONS)]
            norm = math.sqrt(sum(v * v for v in raw)) or 1.0
            out.append([v / norm for v in raw])
        return out


class _HttpEmbedder:
    """One OpenAI-style embeddings endpoint on a fixed host. `model` is the name stored beside every vector, so the two
    providers (which serve the same model) write into the same vector space."""
    model = MODEL
    host = ''
    service = ''
    path = ''
    request_model = MODEL
    # Sent only where the provider documents it; the model's default size is already 1536, and the size is checked below anyway.
    send_dimensions = False

    def __init__(self, api_key: str, *, transport: httpx.BaseTransport | None = None):
        self._client = FixedHostClient(self.host, service=self.service, timeout=60.0, max_bytes=64 * 1_048_576, transport=transport,
                                       headers={'Authorization': f'Bearer {api_key}', 'Content-Type': 'application/json'})

    def embed(self, texts: list[str]) -> list[list[float]]:
        vectors: list[list[float]] = []
        for start in range(0, len(texts), BATCH):
            batch = [t[:MAX_INPUT_CHARS] for t in texts[start:start + BATCH]]
            request: dict = {'model': self.request_model, 'input': batch}
            if self.send_dimensions:
                request['dimensions'] = DIMENSIONS
            body = self._client.request('POST', self.path, json_body=request)
            data = body.get('data') if isinstance(body, dict) else None
            if not isinstance(data, list) or len(data) != len(batch):
                raise UpstreamError('EMBEDDING_INVALID_RESPONSE', f'{self.service} returned an unexpected embeddings answer.')
            for item in sorted(data, key=lambda d: d.get('index', 0)):
                vector = item.get('embedding')
                if not isinstance(vector, list) or len(vector) != DIMENSIONS:
                    raise UpstreamError('EMBEDDING_INVALID_RESPONSE', f'{self.service} returned a vector of the wrong size.')
                vectors.append([float(v) for v in vector])
        return vectors


class OpenAIEmbedder(_HttpEmbedder):
    host, service, path, send_dimensions = 'api.openai.com', 'OpenAI', '/v1/embeddings', True


class OpenRouterEmbedder(_HttpEmbedder):
    """The same OpenAI model, reached through OpenRouter with an OpenRouter key."""
    host, service, path, request_model = 'openrouter.ai', 'OpenRouter', '/api/v1/embeddings', f'openai/{MODEL}'


PROVIDERS: dict[str, type[_HttpEmbedder]] = {'openai': OpenAIEmbedder, 'openrouter': OpenRouterEmbedder}


def build_embedder(settings) -> _HttpEmbedder | None:
    """The configured provider's embedder, or None while external embeddings are off or have no key."""
    if not (settings.embeddings_enabled and settings.embeddings_api_key):
        return None
    return PROVIDERS[settings.embeddings_provider](settings.embeddings_api_key)


def vector_literal(vector: list[float]) -> str:
    """pgvector's text form, built from floats only (never from source text)."""
    if len(vector) != DIMENSIONS or not all(isinstance(v, float) and math.isfinite(v) for v in vector):
        raise ValueError('An embedding must be 1536 finite numbers.')
    return '[' + ','.join(repr(v) for v in vector) + ']'
