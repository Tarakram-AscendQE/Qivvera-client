"""POST /v1/coverage-checks/{check_id}/run: the backend starts one coverage check's job
(spec/verification-workflow/SPEC-test-coverage.md). As for a verification round: the token first, a strict body, credentials only in
the job's RunSecrets and the log filter, one job per check at a time, and 202 at once. The job answers only through the backend's
internal routes, which check the tenant and the check on every call (P-32).
"""
from __future__ import annotations

import logging
import threading
from concurrent.futures import Executor, ThreadPoolExecutor
from typing import Annotated, Callable

from fastapi import APIRouter
from pydantic import Field, field_validator, model_validator

from .backend_client import BackendClient
from .config import Settings
from .coverage_job import run_check
from .github import REPOSITORY, GitHubReader
from .index_api import UUID
from .mapping_api import Strict
from .models import MODEL_ID, openrouter_model
from .run_secrets import RunSecrets

log = logging.getLogger('qivvera_agents')
Text = Annotated[str, Field(max_length=4000)]
Key = Annotated[str, Field(pattern=r'^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,9}$')]


class Automation(Strict):
    repository: str = Field(pattern=REPOSITORY.pattern)
    defaultBranch: str = Field(pattern=r'^[A-Za-z0-9._/-]{1,255}$')

    @field_validator('defaultBranch')
    @classmethod
    def no_parent_step(cls, value: str) -> str:
        if '..' in value:
            raise ValueError('not a branch name')
        return value


class Obligation(Strict):
    id: str = Field(pattern=UUID.pattern)
    version: int = Field(ge=1, le=2147483647)
    title: str = Field(max_length=1000)
    statement: str = Field(max_length=20000)
    acceptanceCriteria: list[Text] = Field(max_length=200)
    apis: list[Text] = Field(max_length=200)
    jiraKeys: list[Key] = Field(max_length=200)
    policies: list[Text] = Field(max_length=2000)           # the words of the policies the Author linked to it; none in a trial


class XrayCase(Strict):
    key: Key
    summary: str = Field(max_length=1000)
    steps: str = Field(max_length=20000)
    linkedIssueKeys: list[str] = Field(max_length=500)
    updated: str = Field(max_length=60)


class CoverageSecrets(Strict):
    githubAutomation: str = Field(min_length=1, max_length=500)
    openrouterApiKey: str | None = Field(default=None, min_length=1, max_length=500)


class CoverageBody(Strict):
    tenant: str = Field(max_length=41)
    applicationId: str = Field(pattern=UUID.pattern)
    checkId: str = Field(pattern=UUID.pattern)
    automation: Automation
    model: str | None = Field(pattern=MODEL_ID.pattern)     # None: the Author did not confirm AI for this check
    obligations: list[Obligation] = Field(min_length=1, max_length=5000)
    caseNote: str | None = Field(max_length=300)            # why the Xray tests could not be read
    cases: list[XrayCase] = Field(max_length=2000)
    secrets: CoverageSecrets

    @model_validator(mode='after')
    def key_with_model(self):
        if (self.model is None) != (self.secrets.openrouterApiKey is None):
            raise ValueError('the model key comes with the confirmed model, and only with it')
        return self


def coverage_router(settings: Settings, secret_filter, require_service, *, executor: Executor | None = None,
                    job: Callable[[dict, RunSecrets], str] | None = None) -> APIRouter:
    from .app import ServiceError
    pool = executor or ThreadPoolExecutor(max_workers=2, thread_name_prefix='coverage')
    running: set[tuple[str, str]] = set()
    lock = threading.Lock()
    router = APIRouter()

    def real_job(request: dict, secrets: RunSecrets) -> str:
        github = GitHubReader(secrets.get('githubAutomation'), request['automation']['repository'])
        backend = BackendClient(settings.backend_url, settings.service_token, request['tenant'])
        try:
            return run_check(request, github=github, backend=backend, external_ai=settings.agents_enabled,
                             model_for=lambda: openrouter_model(secrets.get('openrouterApiKey'), request['model']))
        finally:
            backend.close()
            github.close()
    work = job or real_job

    @router.post('/v1/coverage-checks/{check_id}/run', status_code=202, dependencies=[require_service])
    def run(check_id: str, body: CoverageBody) -> dict:
        if not UUID.fullmatch(check_id) or check_id != body.checkId:
            raise ServiceError(400, 'INVALID_REQUEST', 'The check id is not valid.')
        secrets = RunSecrets({k: v for k, v in body.secrets.model_dump().items() if v})
        request = body.model_dump(exclude={'secrets'})
        key = (body.tenant, check_id)
        with lock:
            if key in running:
                raise ServiceError(409, 'RUN_ALREADY_ACTIVE', 'This coverage check is already running.')
            running.add(key)
        where = {'tenant': body.tenant, 'checkId': check_id}
        filter_key = id(secrets)
        secret_filter.add(filter_key, secrets.values())

        def go():
            try:
                log.info('Coverage check ended: %s', work(request, secrets), extra=where)
            except Exception as error:
                log.error('Coverage check failed: %s', type(error).__name__, extra=where)
            finally:
                secret_filter.remove(filter_key)
                with lock:
                    running.discard(key)
        pool.submit(go)
        return {'accepted': True}

    return router
