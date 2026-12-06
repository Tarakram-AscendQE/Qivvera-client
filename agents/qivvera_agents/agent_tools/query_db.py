"""query_db: SQL written by an agent over the tenant's RAG collections (P-23), safe by layers:

1. Code (pglast, PostgreSQL's own parser): exactly one plain SELECT; relations only the five rag_* collections (or the
   query's own WITH names), unqualified or in the tenant's schema; functions only from a short read-only list (no
   set_config, current_setting, pg_*, dblink, lo_*); no functions in FROM, no locking, no INTO.
2. The database: the tenant's read-only login (SELECT on rag_* only), a READ ONLY transaction, a statement timeout,
   and row-level security by this connection's own process id (P-29), scoped by the agents login and verified before
   the first query. The query is always sent with PostgreSQL's parameterized protocol, which refuses two statements.
3. At most 200 rows; the embedding column is never returned.

With `search_text`, code embeds it and passes the vector as $1, so the agent writes ORDER BY embedding <=> $1.
"""
from __future__ import annotations

import psycopg
from pglast import parse_sql
from pglast.parser import ParseError
from pglast.visitors import Visitor
from psycopg import pq, sql

from ..embeddings import Embedder, vector_literal
from ..progress import now
from ..tenants import tenant_schema

COLLECTIONS = frozenset({'rag_api_endpoints', 'rag_jira_stories', 'rag_jira_bugs', 'rag_jira_incidents', 'rag_xray_tests'})
FUNCTIONS = frozenset({
    'lower', 'upper', 'length', 'char_length', 'substring', 'substr', 'position', 'strpos', 'replace', 'trim', 'btrim', 'ltrim', 'rtrim',
    'concat', 'concat_ws', 'left', 'right', 'split_part', 'starts_with', 'count', 'sum', 'avg', 'min', 'max', 'array_agg', 'string_agg',
    'array_to_string', 'array_length', 'cardinality', 'unnest', 'to_char', 'date_trunc', 'abs', 'round', 'greatest', 'least', 'coalesce',
    'nullif', 'any', 'bool_or', 'bool_and', 'row_number', 'rank', 'dense_rank', 'regexp_replace', 'regexp_match', 'jsonb_build_object',
})
REFUSED_NODES = frozenset({'InsertStmt', 'UpdateStmt', 'DeleteStmt', 'MergeStmt', 'LockingClause', 'IntoClause', 'RangeFunction',
                           'RangeTableFunc', 'VariableSetStmt', 'CopyStmt', 'CallStmt', 'DoStmt', 'TransactionStmt'})
MAX_ROWS = 200
MAX_SQL = 8000
TIMEOUT = '10s'


class QueryRefused(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class _Checker(Visitor):
    def __init__(self, schema: str):
        super().__init__()
        self.schema, self.problems, self.ctes, self.relations = schema, [], set(), []

    def visit(self, ancestors, node):
        kind = type(node).__name__
        if kind in REFUSED_NODES:
            self.problems.append(f'{kind} is not allowed')
        elif kind == 'CommonTableExpr':
            self.ctes.add(node.ctename)
        elif kind == 'RangeVar':
            self.relations.append((node.schemaname, node.relname))
        elif kind == 'FuncCall':
            names = [getattr(p, 'sval', '') for p in node.funcname or ()]
            if len(names) > 1 or names[0].lower() not in FUNCTIONS:
                self.problems.append(f'function {".".join(names)} is not allowed')


def check_sql(text: object, schema: str) -> str:
    """The query, unchanged, or QueryRefused with what is wrong (in words the agent can act on)."""
    if not isinstance(text, str) or not text.strip():
        raise QueryRefused('SQL_REQUIRED', 'Send one SELECT query.')
    if len(text) > MAX_SQL:
        raise QueryRefused('SQL_TOO_LONG', f'A query may be at most {MAX_SQL} characters.')
    try:
        statements = parse_sql(text)
    except ParseError as error:
        raise QueryRefused('SQL_INVALID', f'The query does not parse: {str(error)[:200]}')
    if len(statements) != 1 or type(statements[0].stmt).__name__ != 'SelectStmt':
        raise QueryRefused('SQL_REFUSED', 'Send exactly one SELECT statement.')
    checker = _Checker(schema)
    checker(statements)
    for qualifier, name in checker.relations:
        if qualifier is None and name in checker.ctes:
            continue
        if name not in COLLECTIONS or qualifier not in (None, schema):
            checker.problems.append(f'table {qualifier + "." if qualifier else ""}{name} is not one of the collections')
    if checker.problems:
        raise QueryRefused('SQL_REFUSED', 'Not allowed: ' + '; '.join(sorted(set(checker.problems)))[:500] +
                           f'. Query only {", ".join(sorted(COLLECTIONS))}.')
    return text


class Reader:
    """One read-only connection for one agent run, scoped to one application before its first query."""

    def __init__(self, reader_url: str, agents_conn: psycopg.Connection, tenant: str, application_id: str, evaluation_id: str):
        self.conn = psycopg.connect(reader_url, autocommit=True, connect_timeout=5)
        self.agents, self.tenant, self.application_id = agents_conn, tenant, application_id
        with agents_conn.transaction():
            self.schema = tenant_schema(agents_conn, tenant)
            pid = self.conn.info.backend_pid
            agents_conn.execute(sql.SQL('INSERT INTO {}.rag_scopes (pid, application_id, evaluation_id, set_at) VALUES (%s, %s, %s, %s) '
                                        'ON CONFLICT (pid) DO UPDATE SET application_id = EXCLUDED.application_id, evaluation_id = EXCLUDED.evaluation_id, '
                                        'set_at = EXCLUDED.set_at').format(sql.Identifier(self.schema)), (pid, application_id, evaluation_id, now()))
        self.pid = pid
        seen = self.conn.execute(sql.SQL('SELECT application_id FROM {}.rag_scopes WHERE pid = pg_backend_pid()').format(sql.Identifier(self.schema))).fetchall()
        if seen != [(application_id,)]:
            self.close()
            raise QueryRefused('SCOPE_NOT_SET', 'The read scope could not be confirmed.')

    def close(self) -> None:
        try:
            with self.agents.transaction():
                self.agents.execute(sql.SQL('DELETE FROM {}.rag_scopes WHERE pid = %s').format(sql.Identifier(self.schema)), (self.pid,))
        except Exception:
            pass
        self.conn.close()

    def query(self, text: str, search_text: str | None = None, embedder: Embedder | None = None) -> dict:
        check_sql(text, self.schema)
        params: list[bytes] = []
        if search_text is not None:
            if embedder is None:
                raise QueryRefused('SEARCH_UNAVAILABLE', 'Similarity search is not available in this run; filter with WHERE instead.')
            if not isinstance(search_text, str) or not 0 < len(search_text) <= 2000:
                raise QueryRefused('SEARCH_TEXT_INVALID', 'search_text: 1-2000 characters.')
            params = [vector_literal(embedder.embed([search_text])[0]).encode()]
        with self.conn.transaction():
            self.conn.execute('SET TRANSACTION READ ONLY')
            self.conn.execute(sql.SQL('SET LOCAL search_path TO {}, extensions').format(sql.Identifier(self.schema)))
            self.conn.execute(f"SET LOCAL statement_timeout = '{TIMEOUT}'")
            # libpq's PQexecParams: the extended protocol always, so a second statement is refused by the server,
            # and the agent's text is sent as is (no client-side placeholder handling of % signs).
            result = self.conn.pgconn.exec_params(text.encode(), params)
            if result.status != pq.ExecStatus.TUPLES_OK:
                message = (result.error_message or b'').decode(errors='replace').strip().split('\n')[0][:300]
                raise QueryRefused('SQL_FAILED', f'The database refused the query: {message}')
            names = [(result.fname(i) or b'').decode() for i in range(result.nfields)]
            rows, truncated = [], result.ntuples > MAX_ROWS
            for r in range(min(result.ntuples, MAX_ROWS)):
                row = {}
                for c, name in enumerate(names):
                    if name == 'embedding':
                        continue
                    value = result.get_value(r, c)
                    row[name] = None if value is None else value.decode(errors='replace')[:4000]
                rows.append(row)
        return {'rows': rows, 'truncated': truncated}
