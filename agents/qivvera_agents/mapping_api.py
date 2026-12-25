"""POST /v1/policy-mapping-rounds/{round_id}/run: the backend starts one verification round's job (policy mapping,
spec/verification-workflow/SPEC-policy-mapping.md).

As for an evaluation run: the token first, a strict body, the credentials only in the job's RunSecrets and the log filter, one job
per round at a time in this process, and 202 at once. The job answers only through the backend's internal routes (save or fail),
which check the tenant and the round on every call (P-32). A round whose job never answers times out there after 60 minutes.
"""
from __future__ import annotations

import logging
import threading
from concurrent.futures import Executor, ThreadPoolExecutor
from typing import Annotated, Callable, Literal

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .backend_client import BackendClient
from .config import Settings
from .github import REPOSITORY, SHA, GitHubReader
from .index_api import UUID
from .mapping_job import run_round
from .models import MODEL_ID, openrouter_model
from .run_secrets import RunSecrets

log = logging.getLogger('qivvera_agents')
Text = Annotated[str, Field(max_length=4000)]


class Strict(BaseModel):
    model_config = ConfigDict(extra='forbid')


class RoundPolicies(Strict):
    repository: str = Field(pattern=REPOSITORY.pattern)
    defaultBranch: str = Field(pattern=r'^[A-Za-z0-9._/-]{1,255}$')
    ref: Literal['COMMIT', 'HEAD']              # COMMIT: round 1, at the frozen set's policies commit; HEAD: Check again
    commit: str | None = Field(default=None, pattern=SHA.pattern)

    @field_validator('defaultBranch')
    @classmethod
    def no_parent_step(cls, value: str) -> str:
        if '..' in value:
            raise ValueError('not a branch name')
        return value

    @model_validator(mode='after')
    def commit_for_ref(self):
        if (self.ref == 'COMMIT') != (self.commit is not None):
            raise ValueError('a COMMIT round names its commit; a HEAD round reads the branch head')
        return self


class RoundFact(Strict):
    id: str = Field(pattern=UUID.pattern)
    statement: str = Field(max_length=20000)
    step: str | None = Field(default=None, max_length=100)


class RoundObligation(Strict):
    id: str = Field(pattern=UUID.pattern)
    version: int = Field(ge=1, le=2147483647)
    title: str = Field(max_length=1000)
    statement: str = Field(max_length=20000)
    acceptanceCriteria: list[Text] = Field(max_length=200)
    components: list[Text] = Field(max_length=200)
    apis: list[Text] = Field(max_length=200)
    facts: list[RoundFact] = Field(max_length=500)


class RoundSecrets(Strict):
    githubPolicies: str = Field(min_length=1, max_length=500)
    openrouterApiKey: str | None = Field(default=None, min_length=1, max_length=500)


class RoundBody(Strict):
    tenant: str = Field(max_length=41)
    applicationId: str = Field(pattern=UUID.pattern)
    frozenSetId: str = Field(pattern=UUID.pattern)
    roundId: str = Field(pattern=UUID.pattern)
    round: int = Field(ge=1, le=100000)
    policies: RoundPolicies
    model: str | None = Field(pattern=MODEL_ID.pattern)     # None: the Author did not confirm AI for this round
    obligations: list[RoundObligation] = Field(min_length=1, max_length=5000)
    secrets: RoundSecrets

    @model_validator(mode='after')
    def key_with_model(self):
        if (self.model is None) != (self.secrets.openrouterApiKey is None):
            raise ValueError('the model key comes with the confirmed model, and only with it')
        return self


def mapping_router(settings: Settings, secret_filter, require_service, *, executor: Executor | None = None,
                   job: Callable[[dict, RunSecrets], str] | None = None) -> APIRouter:
    from .app import ServiceError
    pool = executor or ThreadPoolExecutor(max_workers=2, thread_name_prefix='mapping')
    running: set[tuple[str, str]] = set()
    lock = threading.Lock()
    router = APIRouter()

    def real_job(request: dict, secrets: RunSecrets) -> str:
        github = GitHubReader(secrets.get('githubPolicies'), request['policies']['repository'])
        backend = BackendClient(settings.backend_url, settings.service_token, request['tenant'])
        try:
            return run_round(request, github=github, backend=backend, external_ai=settings.agents_enabled,
                             model_for=lambda: openrouter_model(secrets.get('openrouterApiKey'), request['model']))
        finally:
            backend.close()
            github.close()
    work = job or real_job

    @router.post('/v1/policy-mapping-rounds/{round_id}/run', status_code=202, dependencies=[require_service])
    def run(round_id: str, body: RoundBody) -> dict:
        if not UUID.fullmatch(round_id) or round_id != body.roundId:
            raise ServiceError(400, 'INVALID_REQUEST', 'The round id is not valid.')
        secrets = RunSecrets({k: v for k, v in body.secrets.model_dump().items() if v})
        request = body.model_dump(exclude={'secrets'})
        key = (body.tenant, round_id)
        with lock:
            if key in running:
                raise ServiceError(409, 'RUN_ALREADY_ACTIVE', 'This verification round is already running.')
            running.add(key)
        where = {'tenant': body.tenant, 'roundId': round_id}
        filter_key = id(secrets)
        secret_filter.add(filter_key, secrets.values())

        def go():
            try:
                log.info('Policy mapping round ended: %s', work(request, secrets), extra=where)
            except Exception as error:
                log.error('Policy mapping round failed: %s', type(error).__name__, extra=where)
            finally:
                secret_filter.remove(filter_key)
                with lock:
                    running.discard(key)
        pool.submit(go)
        return {'accepted': True}

    return router
