"""No tenant, no query: the agents service checks a tenant against the platform registry before it sets search_path."""
from __future__ import annotations

import psycopg
import pytest

from qivvera_agents.tenants import TenantError, tenant_schema, tenant_transaction


def test_a_ready_tenant_gets_its_own_schema_only_for_that_transaction(conn, tenant_db):
    assert tenant_schema(conn, 'test') == 'tenant_test'
    before = conn.execute('SHOW search_path').fetchone()[0]
    with tenant_transaction(conn, 'test') as schema:
        assert schema == 'tenant_test'
        assert conn.execute('SHOW search_path').fetchone()[0] == 'tenant_test, extensions'
        assert conn.execute("SELECT to_regclass('evaluations') IS NOT NULL").fetchone()[0]
    assert conn.execute('SHOW search_path').fetchone()[0] == before


def test_unknown_unready_or_malformed_tenants_are_refused_before_any_tenant_query(conn):
    with pytest.raises(TenantError) as error:
        tenant_schema(conn, 'pending')
    assert error.value.code == 'TENANT_NOT_READY'
    for slug in ('nobody',):
        with pytest.raises(TenantError, match='not ready'):
            tenant_schema(conn, slug)
    for slug in ('', 'A', 'public', 'platform', 'test; DROP SCHEMA x', 'tenant_test', 'te', '1abc', None, 7, 'x' * 42):
        with pytest.raises(TenantError) as error:
            tenant_schema(conn, slug)
        assert error.value.code in ('TENANT_INVALID', 'TENANT_NOT_READY')


def test_a_read_only_tenant_transaction_refuses_writes(conn):
    with pytest.raises(psycopg.errors.ReadOnlySqlTransaction):
        with tenant_transaction(conn, 'test', read_only=True):
            conn.execute("INSERT INTO evaluation_migrations (version, checksum, applied_at) VALUES (99, 'x', 'x')")
