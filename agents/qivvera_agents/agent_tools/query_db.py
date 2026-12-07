"""query_db: SQL written by an agent over the tenant's RAG collections (P-23), safe by layers:

1. Code (pglast, PostgreSQL's own parser): exactly one plain SELECT; relations only the five rag_* collections (or the
   query's own WITH names), unqualified or in the tenant's schema; functions only from a short read-only list (no
   set_config, current_setting, pg_*, dblink, lo_*); no functions in FROM, no locking, no INTO.
2. The database, through the backend (P-32): the tenant's read-only login (SELECT on rag_* only), a READ ONLY
   transaction, a statement timeout, and row-level security by its connection's own process id (P-29), scoped by the
   backend and confirmed before the query. The backend always uses PostgreSQL's extended protocol, which refuses two
   statements, and resets the connection afterwards.
3. At most 200 rows; the embedding column is never returned.

With `search_text`, code embeds it and the backend passes the vector as $1, so the agent writes ORDER BY embedding <=> $1.
"""
from __future__ import annotations

import re

from pglast import parse_sql
from pglast.parser import ParseError
from pglast.visitors import Visitor

from ..backend_client import BackendClient, BackendError
from ..embeddings import Embedder

COLLECTIONS = frozenset({'rag_api_endpoints', 'rag_jira_stories', 'rag_jira_bugs', 'rag_jira_incidents', 'rag_xray_tests'})
FUNCTIONS = frozenset({
    'lower', 'upper', 'length', 'char_length', 'substring', 'substr', 'position', 'strpos', 'replace', 'trim', 'btrim', 'ltrim', 'rtrim',
    'concat', 'concat_ws', 'left', 'right', 'split_part', 'starts_with', 'count', 'sum', 'avg', 'min', 'max', 'array_agg', 'string_agg',
    'array_to_string', 'array_length', 'cardinality', 'unnest', 'to_char', 'date_trunc', 'abs', 'round', 'greatest', 'least', 'coalesce',
    'nullif', 'any', 'bool_or', 'bool_and', 'row_number', 'rank', 'dense_rank', 'regexp_replace', 'regexp_match', 'jsonb_build_object',
})
REFUSED_NODES = frozenset({'InsertStmt', 'UpdateStmt', 'DeleteStmt', 'MergeStmt', 'LockingClause', 'IntoClause', 'RangeFunction',
                           'RangeTableFunc', 'VariableSetStmt', 'CopyStmt', 'CallStmt', 'DoStmt', 'TransactionStmt'})
TENANT = re.compile(r'[a-z][a-z0-9_]{1,40}')   # a tenant slug: its schema is tenant_<slug>
MAX_SQL = 8000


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
    """query_db for one agent run (P-32): checked here (layer 1), then run by the backend with the tenant's read-only
    login, scoped to this evaluation's application (layers 2 and 3). The agents service holds no database login."""

    def __init__(self, backend: BackendClient, tenant: str, evaluation_id: str):
        if not TENANT.fullmatch(tenant):
            raise ValueError('The tenant name is not valid.')
        self.backend, self.schema, self.evaluation_id = backend, f'tenant_{tenant}', evaluation_id

    def close(self) -> None:
        """Nothing to close: the backend opens, scopes and resets the reader connection for each query."""

    def query(self, text: str, search_text: str | None = None, embedder: Embedder | None = None) -> dict:
        check_sql(text, self.schema)
        body: dict = {'sql': text}
        if search_text is not None:
            if embedder is None:
                raise QueryRefused('SEARCH_UNAVAILABLE', 'Similarity search is not available in this run; filter with WHERE instead.')
            if not isinstance(search_text, str) or not 0 < len(search_text) <= 2000:
                raise QueryRefused('SEARCH_TEXT_INVALID', 'search_text: 1-2000 characters.')
            body['vector'] = [float(v) for v in embedder.embed([search_text])[0]]
        try:
            answer = self.backend.post(f'/internal/evaluations/{self.evaluation_id}/query', body)
        except BackendError as error:
            # The agent reads why (SQL_FAILED: the database's first line), as it did when it queried directly.
            raise QueryRefused(error.code, str(error)) from None
        return {'rows': answer['rows'], 'truncated': answer['truncated']}
