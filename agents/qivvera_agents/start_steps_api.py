"""The backend asks the Execution Agent for an application's start steps: POST /v1/start-steps-proposals/{proposal_id}/run
(spec/verification-workflow/SPEC-execution-worker.md). As for the other jobs: the token first, a strict body, credentials only in the job's
RunSecrets and the log filter, one job per proposal at a time, and 202 at once."""
from __future__ import annotations

from concurrent.futures import Executor, ThreadPoolExecutor
from typing import Annotated, Callable

from fastapi import APIRouter
from pydantic import Field

from .backend_client import BackendClient
from .config import Settings
from .coverage_api import Automation, TestedAt
from .github import GitHubReader
from .index_api import UUID
from .jobs import Jobs
from .mapping_api import Strict
from .models import MODEL_ID, openrouter_model
from .run_secrets import RunSecrets
from .start_steps_job import run_proposal

Name = Annotated[str, Field(max_length=100)]


class TestsAt(Automation):
    commit: str | None = Field(pattern=r'^[0-9a-f]{40}$')       # None: the newest commit of the default branch


class Choices(Strict):
    format: Name
    nodeVersions: list[int] = Field(min_length=1, max_length=20)
    databases: list[Name] = Field(max_length=20)
    placeholders: list[Name] = Field(max_length=20)


class FailedRun(Strict):
    stage: str = Field(max_length=200)
    message: str = Field(max_length=2000)
    log: str = Field(max_length=20000)


class ProposalSecrets(Strict):
    githubDevelopment: str = Field(min_length=1, max_length=500)
    githubAutomation: str = Field(min_length=1, max_length=500)
    openrouterApiKey: str = Field(min_length=1, max_length=500)


class ProposalBody(Strict):
    tenant: str = Field(max_length=41)
    applicationId: str = Field(pattern=UUID.pattern)
    proposalId: str = Field(pattern=UUID.pattern)
    model: str = Field(pattern=MODEL_ID.pattern)
    development: TestedAt
    automation: TestsAt
    choices: Choices
    currentSteps: dict | None                                   # as approved: the backend's own record
    failedRun: FailedRun | None
    secrets: ProposalSecrets


def start_steps_router(settings: Settings, secret_filter, require_service, *, executor: Executor | None = None,
                       job: Callable[[dict, RunSecrets], str] | None = None) -> APIRouter:
    jobs, router = Jobs(executor or ThreadPoolExecutor(max_workers=2, thread_name_prefix='start-steps'), secret_filter), APIRouter()

    def real(request: dict, secrets: RunSecrets) -> str:
        with GitHubReader(secrets.get('githubDevelopment'), request['development']['repository']) as development, \
                GitHubReader(secrets.get('githubAutomation'), request['automation']['repository']) as automation:
            backend = BackendClient(settings.backend_url, settings.service_token, request['tenant'])
            try:
                return run_proposal(request, development=development, automation=automation, backend=backend, external_ai=settings.agents_enabled,
                                    model_for=lambda: openrouter_model(secrets.get('openrouterApiKey'), request['model']))
            finally:
                backend.close()

    @router.post('/v1/start-steps-proposals/{proposal_id}/run', status_code=202, dependencies=[require_service])
    def run(proposal_id: str, body: ProposalBody) -> dict:
        return jobs.start(job or real, 'proposal', proposal_id, body, 'proposalId')

    return router
