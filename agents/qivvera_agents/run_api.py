"""POST /v1/evaluations/{evaluation_id}/run: the backend starts (or resumes) one evaluation's workflow (T25-T26).

Like the index endpoint: token first, a strict body, the tenant checked against the registry, credentials only in
the job's RunSecrets and log filter, one run per evaluation at a time in this process. Real model calls need
QIVVERA_EXTERNAL_AI_ENABLED (Q7); without it the evaluation is ended honestly as FAILED EXTERNAL_AI_DISABLED, never
left QUEUED. Publishing goes back to the backend's internal route at QIVVERA_BACKEND_URL with the service token.
"""
from __future__ import annotations

import logging
import re
import threading
from concurrent.futures import Executor, ThreadPoolExecutor
from typing import Callable, Literal
from urllib.parse import quote, urlsplit, urlunsplit

import psycopg
from fastapi import APIRouter
from neo4j import GraphDatabase
from pydantic import BaseModel, ConfigDict, Field

from .backend_client import BackendClient, BackendError
from .config import Settings
from .embeddings import OpenAIEmbedder
from .github import GitHubReader
from .index_api import GRAPH_URI, UUID, Development, GraphStore, Jira, Policies, Xray
from .indexing import IndexRequest
from .mcp_server import create_mcp_server
from .models import openrouter_model
from .outbound import UpstreamError
from .progress import EvaluationGone, Progress
from .run_secrets import RunSecrets
from .runner import Deps, RunRequest, Runner
from .sources import JiraConfig
from .tenants import TenantError, tenant_schema

log = logging.getLogger('qivvera_agents')


class Strict(BaseModel):
    model_config = ConfigDict(extra='forbid')


class Change(Strict):
    title: str = Field(max_length=300)
    intent: str = Field(default='', max_length=4000)
    acceptanceCriteria: list[str] = Field(default_factory=list, max_length=50)
    components: list[str] = Field(default_factory=list, max_length=50)


class VectorStore(Strict):
    role: str = Field(pattern=r'^[a-z][a-z0-9_]{2,62}$')
    password: str = Field(min_length=1, max_length=500)


class RunSecretsBody(Strict):
    githubDevelopment: str = Field(min_length=1, max_length=500)
    openrouterApiKey: str = Field(min_length=1, max_length=500)
    githubPolicies: str | None = Field(default=None, max_length=500)
    jiraApiToken: str | None = Field(default=None, max_length=500)
    xrayClientSecret: str | None = Field(default=None, max_length=500)


class RunBody(Strict):
    tenant: str = Field(max_length=41)
    applicationId: str = Field(pattern=UUID.pattern)
    pullNumber: int = Field(ge=1, le=2147483647)
    headSha: str = Field(pattern=r'^[0-9a-f]{40}$')
    model: str = Field(max_length=120)
    embeddingsAllowed: bool
    change: Change
    development: Development
    policies: Policies | None = None
    jira: Jira | None = None
    xray: Xray | None = None
    graphStore: GraphStore | None = None
    vectorStore: VectorStore | None = None
    secrets: RunSecretsBody


def reader_url(database_url: str, store: VectorStore) -> str:
    """The agents' own database, as the tenant's read-only login."""
    parts = urlsplit(database_url)
    host = parts.hostname or ''
    netloc = f'{quote(store.role)}:{quote(store.password, safe="")}@{host}' + (f':{parts.port}' if parts.port else '')
    return urlunsplit((parts.scheme, netloc, parts.path, parts.query, ''))


def run_router(settings: Settings, secret_filter, require_service, *, executor: Executor | None = None,
               job: Callable | None = None) -> APIRouter:
    from .app import ServiceError
    pool = executor or ThreadPoolExecutor(max_workers=2, thread_name_prefix='run')
    running: set[tuple[str, str]] = set()
    lock = threading.Lock()
    router = APIRouter()

    def publish(request: RunRequest) -> dict:
        if not settings.backend_url:
            raise UpstreamError('PUBLISH_NOT_CONFIGURED', 'QIVVERA_BACKEND_URL is not set, so candidates cannot be published.')
        with BackendClient(settings.backend_url, settings.service_token, request.tenant) as backend:
            body = backend.post(f'/internal/evaluations/{request.evaluation_id}/publish')
        return {'published': int(body.get('published', 0)), 'skipped': int(body.get('skipped', 0))}

    def real_job(body: RunBody, evaluation_id: str, secrets: RunSecrets) -> str:
        graph = GraphDatabase.driver(body.graphStore.uri, auth=(body.graphStore.user, body.graphStore.password)) if body.graphStore else None
        embedder = OpenAIEmbedder(settings.openai_api_key) if settings.embeddings_enabled and body.embeddingsAllowed and settings.openai_api_key else None
        github = GitHubReader(secrets.get('githubDevelopment'), body.development.repository)
        backend = BackendClient(settings.backend_url, settings.service_token, body.tenant)
        jira = body.jira
        try:
            index = IndexRequest(tenant=body.tenant, application_id=body.applicationId, trigger='EVALUATE', secrets=secrets, evaluation_id=evaluation_id,
                                 head_sha=body.headSha, development=body.development.model_dump(), policies=body.policies.model_dump() if body.policies else None,
                                 jira=JiraConfig(jira.site, jira.email, jira.projectKeys, jira.mapping.storyTypes, jira.mapping.bugTypes, jira.mapping.incidentTypes,
                                                 jira.mapping.acceptanceCriteriaField, jira.mapping.severityField, jira.mapping.rootCauseField) if jira else None,
                                 xray=body.xray.model_dump() if body.xray else None)
            request = RunRequest(tenant=body.tenant, application_id=body.applicationId, evaluation_id=evaluation_id, pull_number=body.pullNumber,
                                 head_sha=body.headSha, change=body.change.model_dump(), index=index, github=github,
                                 jira_connection={'site': jira.site, 'email': jira.email, 'apiToken': secrets.get('jiraApiToken'), 'projectKeys': jira.projectKeys,
                                                  'acceptanceCriteriaField': jira.mapping.acceptanceCriteriaField} if jira and secrets.has('jiraApiToken') else None,
                                 xray_connection={'region': body.xray.region, 'clientId': body.xray.clientId, 'clientSecret': secrets.get('xrayClientSecret'),
                                                  'projectKeys': jira.projectKeys} if body.xray and jira and secrets.has('xrayClientSecret') else None,
                                 reader_url=reader_url(settings.database_url, body.vectorStore) if body.vectorStore else None,
                                 graph=graph, graph_database=body.graphStore.database if body.graphStore else 'neo4j')
            deps = Deps(agents_url=settings.database_url, workdir=settings.workdir, embedder=embedder, publish=publish, jira_xray=create_mcp_server(),
                        model_for=lambda step: openrouter_model(secrets.get('openrouterApiKey'), body.model), backend=backend)
            return Runner(request, deps).run()
        finally:
            backend.close()
            github.close()
            if graph is not None:
                graph.close()
    work = job or real_job

    @router.post('/v1/evaluations/{evaluation_id}/run', status_code=202, dependencies=[require_service])
    def run(evaluation_id: str, body: RunBody) -> dict:
        if not UUID.fullmatch(evaluation_id):
            raise ServiceError(400, 'INVALID_REQUEST', 'The evaluation id is not valid.')
        if not settings.backend_url:
            raise ServiceError(503, 'BACKEND_NOT_CONFIGURED', 'QIVVERA_BACKEND_URL is not set, so the agents service cannot save a run.')
        if not settings.agents_enabled:
            # Saved through the backend (P-32), which also refuses a tenant it does not serve.
            with BackendClient(settings.backend_url, settings.service_token, body.tenant) as backend:
                try:
                    Progress(backend, evaluation_id).set_status(
                        'FAILED', 'External AI is switched off for this deployment (QIVVERA_EXTERNAL_AI_ENABLED), so the agents did not run.',
                        failure_code='EXTERNAL_AI_DISABLED')
                except EvaluationGone:
                    pass
                except BackendError as error:
                    raise ServiceError(error.status if error.status in (400, 404, 409) else 503, error.code, str(error)[:300])
            return {'accepted': False, 'reason': 'EXTERNAL_AI_DISABLED'}
        if settings.database_url is None:   # P-32: until the rest of a run's work moves to the backend (slices 3-6)
            raise ServiceError(503, 'NOT_MOVED_YET', 'Evaluation runs still need a database; their work is moving to the backend (P-32).')
        try:
            with psycopg.connect(settings.database_url, autocommit=True, connect_timeout=5) as conn:
                tenant_schema(conn, body.tenant)
        except TenantError as error:
            raise ServiceError(404, error.code, str(error))
        except psycopg.Error:
            raise ServiceError(503, 'DATABASE_UNAVAILABLE', 'The agents service cannot reach its database.')
        values = {k: v for k, v in body.secrets.model_dump().items() if v}
        for name, store in (('graphStorePassword', body.graphStore), ('readerPassword', body.vectorStore)):
            if store:
                values[name] = store.password
        secrets = RunSecrets(values)
        key = (body.tenant, evaluation_id)
        with lock:
            if key in running:
                raise ServiceError(409, 'RUN_ALREADY_ACTIVE', 'This evaluation is already running.')
            running.add(key)
        ids = {'tenant': body.tenant, 'applicationId': body.applicationId, 'evaluationId': evaluation_id}
        filter_key = id(secrets)
        secret_filter.add(filter_key, secrets.values())

        def go():
            try:
                log.info('Evaluation run ended: %s', work(body, evaluation_id, secrets), extra=ids)
            except Exception as error:
                log.error('Evaluation run failed: %s', type(error).__name__, extra=ids)
            finally:
                secret_filter.remove(filter_key)
                with lock:
                    running.discard(key)
        pool.submit(go)
        return {'accepted': True}

    return router
