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
