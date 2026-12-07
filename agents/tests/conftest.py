"""Shared fixtures. Database tests run under `node scripts/with-postgres.mjs` (npm run test:agents does this); without
it they fail with a message, never skip, as the project's other PostgreSQL suites do."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
from pathlib import Path
from typing import Iterator

import psycopg
import pytest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'agents'))

TOKEN = 'test-service-token-' + 'x' * 32


@pytest.fixture(scope='session')
def tenant_db(tmp_path_factory) -> Iterator[dict]:
    """A fully migrated tenant database (tenant 'test' READY, tenant 'pending' not provisioned), and a real backend
    serving tenant 'test' with TOKEN as its agents token (`backendUrl`, P-32). Both last for the whole session."""
    if not os.environ.get('QIVVERA_TEST_POSTGRES_URL'):
        pytest.fail('No test PostgreSQL. Run through `npm run test:agents` (node scripts/with-postgres.mjs).')
    log = tmp_path_factory.mktemp('backend') / 'fixture.log'
    with open(log, 'w') as errors:
        process = subprocess.Popen(['node', 'test/agents-database-fixture.mjs'], cwd=REPO, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=errors, text=True, env={**os.environ, 'QIVVERA_AGENTS_SERVICE_TOKEN': TOKEN})
    first: list[str] = []
    reader = threading.Thread(target=lambda: first.append(process.stdout.readline()), daemon=True)
    reader.start()
    reader.join(timeout=180)
    if not first or not first[0].strip():
        process.kill()
        pytest.fail('The database and backend fixture failed: ' + log.read_text()[-2000:])
    threading.Thread(target=process.stdout.read, daemon=True).start()   # keeps draining, so the backend never blocks on a full pipe
    try:
        yield json.loads(first[0])
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            process.kill()


@pytest.fixture
def backend(tenant_db):
    """A client of the fixture's backend for tenant 'test', as the agents service holds one."""
    from qivvera_agents.backend_client import BackendClient
    with BackendClient(tenant_db['backendUrl'], TOKEN, tenant_db['tenant']) as client:
        yield client


@pytest.fixture
def conn(tenant_db):
    with psycopg.connect(tenant_db['url'], autocommit=True) as connection:
        yield connection


@pytest.fixture
def settings_env(tmp_path) -> dict:
    return {'QIVVERA_AGENTS_SERVICE_TOKEN': TOKEN, 'QIVVERA_AGENTS_DATABASE_URL': 'postgresql://agents@127.0.0.1:5432/qivvera',
            'QIVVERA_AGENTS_WORKDIR': str(tmp_path)}


NEO4J_IMAGE = 'neo4j:5.26-community'


@pytest.fixture(scope='session')
def neo4j_driver():
    """A throwaway Neo4j Community (the local image), bound to 127.0.0.1, removed after the session."""
    import secrets as stdlib_secrets
    import time

    from neo4j import GraphDatabase
    name, password = f'qivvera-test-neo4j-{stdlib_secrets.token_hex(4)}', stdlib_secrets.token_hex(16)
    started = subprocess.run(['docker', 'run', '--detach', '--rm', '--name', name, '--publish', '127.0.0.1::7687',
                              '--env', f'NEO4J_AUTH=neo4j/{password}', '--env', 'NEO4J_server_memory_heap_max__size=512m',
                              '--env', 'NEO4J_server_memory_pagecache_size=128m', NEO4J_IMAGE], capture_output=True, text=True)
    if started.returncode != 0:
        pytest.fail('Could not start the Neo4j test container: ' + started.stderr[-500:])
    try:
        port = subprocess.run(['docker', 'port', name, '7687/tcp'], capture_output=True, text=True).stdout.split('\n')[0].rsplit(':', 1)[1]
        driver = GraphDatabase.driver(f'bolt://127.0.0.1:{port}', auth=('neo4j', password))
        deadline = time.time() + 120
        while True:
            try:
                driver.verify_connectivity()
                break
            except Exception:
                if time.time() > deadline:
                    raise
                time.sleep(1)
        yield driver
        driver.close()
    finally:
        subprocess.run(['docker', 'stop', '--time', '2', name], capture_output=True)


def make_evaluation(tenant_db: dict, application: str | None = None, status: str = 'QUEUED') -> str:
    """A new change, revision, AGENTS consent and evaluation (owner SQL), as the backend's evaluate would leave them."""
    import uuid
    from datetime import datetime, timezone
    app = application or tenant_db['applications'][0]
    change, revision, consent, evaluation = (str(uuid.uuid4()) for _ in range(4))
    stamp = datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    with psycopg.connect(tenant_db['url'], autocommit=True) as c:
        c.execute(f"SET search_path TO {tenant_db['schema']}")
        c.execute("INSERT INTO changes (id, application_id, title, intent, source_revision, producer, created_at) VALUES (%s, %s, 'Approval', '', '', 'UNSPECIFIED', %s)",
                  (change, app, stamp))
        c.execute("INSERT INTO change_revisions (id, change_id, revision_number, parent_revision_id, source_revision, intent, producer, reason, created_by, created_at) "
                  "VALUES (%s, %s, 1, NULL, %s, '', 'UNSPECIFIED', 'r', 'author@example.test', %s)", (revision, change, 'c' * 40, stamp))
        c.execute("INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at) "
                  "VALUES (%s, %s, 'AGENTS', 'openrouter', 'anthropic/claude-sonnet-4.5', 'author@example.test', %s)", (consent, app, stamp))
        c.execute("INSERT INTO evaluations (id, application_id, change_id, revision_id, repository_id, repository, pull_number, pr_title, pr_url, head_sha, base_sha, "
                  "status, llm_model, embedding_model, ai_consent_id, requested_by, request_key, created_at, updated_at, finished_at) VALUES (%s, %s, %s, %s, 1, 'acme/app', 6, "
                  "'Approval', 'https://github.com/acme/app/pull/6', %s, %s, %s, 'anthropic/claude-sonnet-4.5', 'text-embedding-3-small', %s, 'author@example.test', %s, %s, %s, %s)",
                  (evaluation, app, change, revision, 'c' * 40, 'b' * 40, status, consent, uuid.uuid4().hex, stamp, stamp,
                   stamp if status in ('FROZEN', 'CANCELLED', 'SUPERSEDED') else None))
    return evaluation
