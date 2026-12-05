"""Shared fixtures. Database tests run under `node scripts/with-postgres.mjs` (npm run test:agents does this); without
it they fail with a message, never skip, as the project's other PostgreSQL suites do."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import psycopg
import pytest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'agents'))

TOKEN = 'test-service-token-' + 'x' * 32


@pytest.fixture(scope='session')
def tenant_db() -> dict:
    """A fully migrated tenant database (tenant 'test' READY, tenant 'pending' not provisioned)."""
    if not os.environ.get('QIVVERA_TEST_POSTGRES_URL'):
        pytest.fail('No test PostgreSQL. Run through `npm run test:agents` (node scripts/with-postgres.mjs).')
    out = subprocess.run(['node', 'test/agents-database-fixture.mjs'], cwd=REPO, capture_output=True, text=True, timeout=120)
    if out.returncode != 0:
        pytest.fail('The database fixture failed: ' + out.stderr[-2000:])
    return json.loads(out.stdout.strip().splitlines()[-1])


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
