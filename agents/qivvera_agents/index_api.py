"""POST /v1/applications/{application_id}/index: an indexing pass, asked for by the backend (T21).

The body carries the tenant (the backend's served tenant, never a browser's), the application's sources and, for
this pass only, their credentials and the tenant's graph-store password. They live in the job's RunSecrets and the
log filter for the job's duration, never in os.environ. The tenant is checked against the platform registry before
anything is accepted. One pass per application at a time in this process (the database also allows one RUNNING run
per source). 202 when accepted.
"""
from __future__ import annotations

import logging
import re
import threading
from concurrent.futures import Executor, ThreadPoolExecutor
from typing import Callable, Literal

from fastapi import APIRouter
from neo4j import GraphDatabase
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .backend_client import BackendClient, BackendError
from .config import Settings
from .embeddings import build_embedder
from .indexing import TARGETS, IndexRequest, run_index
from .run_secrets import RunSecrets
from .sources import JiraConfig

log = logging.getLogger('qivvera_agents')
GRAPH_URI = r'^(?:bolt|neo4j)(?:\+s)?://[A-Za-z0-9][A-Za-z0-9.-]{0,252}(?::[0-9]{1,5})?$'
UUID = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')


class Strict(BaseModel):
    model_config = ConfigDict(extra='forbid')


class ApiSpec(Strict):
    """An OpenAPI document the author uploaded or pasted at registration, in place of a path in the repository."""
    source: Literal['UPLOAD', 'TEXT']
    name: str | None = Field(default=None, max_length=210)
    text: str = Field(min_length=1, max_length=524_288)


class Development(Strict):
    repository: str = Field(max_length=140)
    defaultBranch: str = Field(max_length=255)
    apiSpecPath: str | None = Field(default=None, max_length=300)
    apiSpec: ApiSpec | None = None

    @model_validator(mode='after')
    def one_api_description(self) -> 'Development':
        if self.apiSpecPath and self.apiSpec:
            raise ValueError('Send a path in the repository or a document, not both.')
        return self


class Policies(Strict):
    repository: str = Field(max_length=140)
    defaultBranch: str = Field(max_length=255)


class Automation(Strict):
    repository: str = Field(max_length=140)
    defaultBranch: str = Field(max_length=255)


class Mapping(Strict):
    storyTypes: list[str] = ['Story']
    bugTypes: list[str] = ['Bug']
    incidentTypes: list[str] = ['Incident']
    acceptanceCriteriaField: str | None = None
    severityField: str | None = None
    rootCauseField: str | None = None


class Jira(Strict):
    site: str = Field(max_length=100)
    email: str = Field(max_length=254)
    projectKeys: list[str] = Field(min_length=1, max_length=10)
    mapping: Mapping = Mapping()


class Xray(Strict):
    region: Literal['global', 'us', 'eu', 'au']
    clientId: str = Field(max_length=200)


class GraphStore(Strict):
    uri: str = Field(pattern=GRAPH_URI, max_length=300)
    user: str = Field(max_length=64)
    database: str = Field(default='neo4j', pattern=r'^[a-z0-9][a-z0-9.-]{0,62}$')   # Aura: the instance ID, may start with a digit
    password: str = Field(min_length=1, max_length=500)


class Secrets(Strict):
    githubDevelopment: str = Field(min_length=1, max_length=500)
    githubPolicies: str | None = Field(default=None, max_length=500)
    jiraApiToken: str | None = Field(default=None, max_length=500)
    xrayClientSecret: str | None = Field(default=None, max_length=500)
    githubAutomation: str | None = Field(default=None, max_length=500)


class IndexBody(Strict):
    tenant: str = Field(max_length=41)
    trigger: Literal['REGISTRATION', 'MANUAL']
    targets: list[Literal['CODE_GRAPH', 'POLICY_GRAPH', 'API_DOCS', 'JIRA', 'XRAY', 'AUTOMATION_GRAPH']] = list(TARGETS)
    embeddingsAllowed: bool
    development: Development
    policies: Policies | None = None
    automation: Automation | None = None
    jira: Jira | None = None
    xray: Xray | None = None
    graphStore: GraphStore | None = None
    secrets: Secrets


class Busy(Exception):
    pass


def index_router(settings: Settings, secret_filter, require_service, *, executor: Executor | None = None,
                 job: Callable | None = None) -> APIRouter:
    """`executor` and `job` replace the thread pool and the real pass in tests only."""
    from .app import ServiceError
    pool = executor or ThreadPoolExecutor(max_workers=2, thread_name_prefix='index')
    running: set[tuple[str, str]] = set()
    lock = threading.Lock()
    router = APIRouter()

    def real_job(request: IndexRequest, graph: GraphStore | None, embeddings_allowed: bool) -> list:
        driver = GraphDatabase.driver(graph.uri, auth=(graph.user, graph.password)) if graph else None
        embedder = build_embedder(settings) if embeddings_allowed else None
        try:
            with BackendClient(settings.backend_url, settings.service_token, request.tenant) as backend:
                return run_index(backend, request, neo4j=driver, embedder=embedder, neo4j_database=graph.database if graph else 'neo4j')
        finally:
            if driver is not None:
                driver.close()
    work = job or real_job

    @router.post('/v1/applications/{application_id}/index', status_code=202, dependencies=[require_service])
    def request_index(application_id: str, body: IndexBody) -> dict:
        if not UUID.fullmatch(application_id):
            raise ServiceError(400, 'INVALID_REQUEST', 'The application id is not valid.')
        # Checked now, not in the background: the backend serves one tenant (another is refused) and the application must
        # be in it. Reading a cursor is the cheapest call that checks both and changes nothing.
        try:
            with BackendClient(settings.backend_url, settings.service_token, body.tenant) as backend:
                backend.post(f'/internal/applications/{application_id}/index-cursors/read', {'target': 'CODE_GRAPH'})
        except BackendError as error:
            raise ServiceError(404 if error.status in (404, 409) else 503, error.code, str(error)[:300])
        values = {k: v for k, v in body.secrets.model_dump().items() if v}
        if body.graphStore:
            values['graphStorePassword'] = body.graphStore.password
        secrets = RunSecrets(values)
        try:
            request = IndexRequest(tenant=body.tenant, application_id=application_id, trigger=body.trigger, secrets=secrets, targets=tuple(body.targets),
                                   development=body.development.model_dump(), policies=body.policies.model_dump() if body.policies else None,
                                   jira=JiraConfig(body.jira.site, body.jira.email, body.jira.projectKeys, body.jira.mapping.storyTypes, body.jira.mapping.bugTypes,
                                                   body.jira.mapping.incidentTypes, body.jira.mapping.acceptanceCriteriaField, body.jira.mapping.severityField,
                                                   body.jira.mapping.rootCauseField) if body.jira else None,
                                   xray=body.xray.model_dump() if body.xray else None,
                                   automation=body.automation.model_dump() if body.automation else None)
        except ValueError as error:
            raise ServiceError(400, 'INVALID_REQUEST', str(error)[:200])
        key = (body.tenant, application_id)
        with lock:
            if key in running:
                raise ServiceError(409, 'INDEX_ALREADY_RUNNING', 'An index pass is already running for this application.')
            running.add(key)
        ids = {'tenant': body.tenant, 'applicationId': application_id}
        filter_key = id(request)
        secret_filter.add(filter_key, secrets.values())

        def run():
            try:
                outcomes = work(request, body.graphStore, body.embeddingsAllowed)
                log.info('Index pass finished: %s', ', '.join(f'{o.target}={o.status}' for o in outcomes or []), extra=ids)
            except Exception as error:   # logged by type only: a message could hold source text
                log.error('Index pass failed: %s', type(error).__name__, extra=ids)
            finally:
                secret_filter.remove(filter_key)
                with lock:
                    running.discard(key)
        pool.submit(run)
        return {'accepted': True, 'targets': list(body.targets)}

    return router
