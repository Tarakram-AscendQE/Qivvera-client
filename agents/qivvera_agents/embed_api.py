"""POST /v1/embed-query: the meaning of one search the author typed, asked for by the backend.

The backend sends only `{text}` (no tenant, application or person). Embeddings must be switched on here
(QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED plus a provider key); the backend has already checked the application's EMBEDDING
consent. The typed text is never logged and never echoed in an answer or an error.
"""
from __future__ import annotations

import logging
from typing import Annotated

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict, StringConstraints, field_validator

from .config import Settings
from .embeddings import Embedder, build_embedder
from .outbound import UpstreamError

log = logging.getLogger('qivvera_agents')
MAX_TEXT = 100   # the backend's search limit


class EmbedBody(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    text: Annotated[str, StringConstraints(min_length=1, max_length=MAX_TEXT)]

    @field_validator('text')
    @classmethod
    def no_control_characters(cls, value: str) -> str:
        if any(ord(c) < 32 or ord(c) == 127 for c in value):
            raise ValueError('control characters')   # the message never reaches the client: only field names do
        return value


def embed_router(settings: Settings, require_service, *, embedder: Embedder | None = None) -> APIRouter:
    """`embedder` replaces the configured provider in tests only."""
    from .app import ServiceError
    router = APIRouter()
    built: list[Embedder | None] = []

    def current() -> Embedder | None:
        if embedder is not None:
            return embedder
        if not built:
            built.append(build_embedder(settings))
        return built[0]

    @router.post('/v1/embed-query', dependencies=[require_service])
    def embed_query(body: EmbedBody) -> dict:
        active = current()
        if active is None:
            raise ServiceError(409, 'EMBEDDINGS_DISABLED', 'External embeddings are switched off for this service.')
        try:
            vector = active.embed([body.text])[0]
        except UpstreamError as error:
            log.warning('Query embedding failed: %s', error.code)   # the code only: a message could quote the text
            raise ServiceError(503, 'EMBEDDING_UNAVAILABLE', 'The embedding provider did not answer. Try again later.')
        return {'model': active.model, 'embedding': vector}

    return router
