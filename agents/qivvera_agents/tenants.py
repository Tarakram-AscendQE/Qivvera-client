"""No tenant, no query: the same rule as the backend's transaction().

Before any statement touches tenant data, the tenant's slug is checked against the platform registry: it must be a
valid slug of an ACTIVE tenant whose provisioning is READY, and its schema must be exactly tenant_<slug>. Only then
is search_path set, for this transaction only (SET LOCAL), with the identifier quoted by psycopg.
"""
from __future__ import annotations

import re
from contextlib import contextmanager
from typing import Iterator

import psycopg
from psycopg import sql

SLUG = re.compile(r'^[a-z][a-z0-9_]{1,40}$')


class TenantError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def tenant_schema(conn: psycopg.Connection, slug: object) -> str:
    if not isinstance(slug, str) or not SLUG.fullmatch(slug) or slug in ('public', 'platform'):
        raise TenantError('TENANT_INVALID', 'The tenant name is not valid.')
    row = conn.execute("SELECT schema_name FROM platform.tenants WHERE slug = %s AND status = 'ACTIVE' AND provisioning = 'READY'",
                       (slug,)).fetchone()
    if not row or row[0] != f'tenant_{slug}':
        raise TenantError('TENANT_NOT_READY', 'This tenant is not ready.')
    return row[0]


@contextmanager
def tenant_transaction(conn: psycopg.Connection, slug: str, *, read_only: bool = False) -> Iterator[str]:
    """One transaction on the tenant's schema (and the extensions schema, for the vector type). Yields the schema."""
    with conn.transaction():
        if read_only:
            conn.execute('SET TRANSACTION READ ONLY')
        schema = tenant_schema(conn, slug)
        conn.execute(sql.SQL('SET LOCAL search_path TO {}, extensions').format(sql.Identifier(schema)))
        yield schema
