"""Embeddings for the RAG collections (D8: OpenAI text-embedding-3-small, 1536 dimensions).

Two gates before any text leaves for OpenAI: the backend only asks for an index after the author's recorded
EMBEDDING consent, and this service only builds an OpenAIEmbedder when QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED is true
(off until Q7 is answered). Tests use FakeEmbedder: deterministic, no network.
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


class OpenAIEmbedder:
    model = MODEL

    def __init__(self, api_key: str, *, transport: httpx.BaseTransport | None = None):
        self._client = FixedHostClient('api.openai.com', service='OpenAI', timeout=60.0, max_bytes=64 * 1_048_576, transport=transport,
                                       headers={'Authorization': f'Bearer {api_key}', 'Content-Type': 'application/json'})

    def embed(self, texts: list[str]) -> list[list[float]]:
        vectors: list[list[float]] = []
        for start in range(0, len(texts), BATCH):
            batch = [t[:MAX_INPUT_CHARS] for t in texts[start:start + BATCH]]
            body = self._client.request('POST', '/v1/embeddings', json_body={'model': MODEL, 'input': batch, 'dimensions': DIMENSIONS})
            data = body.get('data') if isinstance(body, dict) else None
            if not isinstance(data, list) or len(data) != len(batch):
                raise UpstreamError('EMBEDDING_INVALID_RESPONSE', 'OpenAI returned an unexpected embeddings answer.')
            for item in sorted(data, key=lambda d: d.get('index', 0)):
                vector = item.get('embedding')
                if not isinstance(vector, list) or len(vector) != DIMENSIONS:
                    raise UpstreamError('EMBEDDING_INVALID_RESPONSE', 'OpenAI returned a vector of the wrong size.')
                vectors.append([float(v) for v in vector])
        return vectors


def vector_literal(vector: list[float]) -> str:
    """pgvector's text form, built from floats only (never from source text)."""
    if len(vector) != DIMENSIONS or not all(isinstance(v, float) and math.isfinite(v) for v in vector):
        raise ValueError('An embedding must be 1536 finite numbers.')
    return '[' + ','.join(repr(v) for v in vector) + ']'
