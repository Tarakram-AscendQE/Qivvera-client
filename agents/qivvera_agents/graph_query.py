"""query_graph: Cypher written by an agent, run on the tenant's own Neo4j (P-17, P-23).

What keeps it safe, in order:
1. The instance is the tenant's own, so no Cypher can reach another tenant.
2. Code refuses, before sending, anything that is not a plain read: write and admin clauses, procedures (CALL),
   LOAD CSV (which would let the database fetch a URL), USE, SHOW, comments (which could hide a keyword from these
   checks) and APOC/dbms/db/gds/genai namespaces. A false refusal costs a retry; nothing that matters gets through.
3. It runs in a READ transaction, so the server itself refuses any write (tested on a real instance).
4. A timeout and a record cap.
5. Records holding a node or relationship of another application are dropped.

Known limit (P-30): step 5 cannot check a record of plain values (RETURN n.name), so within one tenant an agent
could read another application's property values by writing such a query. Tenants stay apart by step 1.
"""
from __future__ import annotations

import re
from typing import Any

from neo4j import READ_ACCESS, Driver, unit_of_work
from neo4j.exceptions import ClientError, Neo4jError
from neo4j.graph import Node, Path, Relationship

MAX_RECORDS = 200
MAX_CYPHER = 4000
REFUSED = re.compile(r'\b(?:CREATE|MERGE|SET|DELETE|DETACH|REMOVE|DROP|FOREACH|LOAD|CSV|CALL|USE|SHOW|TERMINATE|GRANT|DENY|'
                     r'REVOKE|ALTER|RENAME|START|STOP|ENABLE|DISABLE|IMPORT|FINISH)\b', re.IGNORECASE)
# The automation repository's graph (codegraph/store.py): no agent reads it through this tool (P-36).
AUTOMATION = re.compile(r'[:|&!]\s*`?Auto(?:File|Class|Function|Method|Callable|Table|Route|Module|CodeGraph|Overlay|Test)\b|\bautomationOf\b')
# The same names as strings, read through labels() or a dynamic label.
BY_NAME = re.compile(r'\blabels\s*\(|:\s*\$\s*\(')
AUTOMATION_NAME = re.compile(r'\bAuto(?:File|Class|Function|Method|Callable|Table|Route|Module|CodeGraph|Overlay|Test)\b')
NAMESPACES = re.compile(r'\b(?:apoc|dbms|db|gds|genai)\s*\.', re.IGNORECASE)


class GraphQueryError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def check_cypher(cypher: object) -> str:
    if not isinstance(cypher, str) or not cypher.strip():
        raise GraphQueryError('CYPHER_REQUIRED', 'Send one Cypher read query.')
    if len(cypher) > MAX_CYPHER:
        raise GraphQueryError('CYPHER_TOO_LONG', f'A query may be at most {MAX_CYPHER} characters.')
    if '//' in cypher or '/*' in cypher:
        raise GraphQueryError('CYPHER_REFUSED', 'Comments are not allowed in queries.')
    if ';' in cypher:
        raise GraphQueryError('CYPHER_REFUSED', 'Send exactly one query, without semicolons.')
    if (m := REFUSED.search(cypher)) or (m := NAMESPACES.search(cypher)):
        raise GraphQueryError('CYPHER_REFUSED', f'Only plain read queries are allowed ("{m.group(0).strip()}" is not).')
    if AUTOMATION.search(cypher) or (BY_NAME.search(cypher) and AUTOMATION_NAME.search(cypher)):
        raise GraphQueryError('CYPHER_REFUSED', 'The automation repository cannot be queried here.')
    return cypher


def _plain(value: Any, app: str) -> tuple[Any, bool]:
    """A JSON-ready copy of a value, and whether it holds only this application's graph elements."""
    if isinstance(value, Node):
        props = dict(value)
        return {'labels': sorted(value.labels), **props}, props.get('applicationId') == app
    if isinstance(value, Relationship):
        props = dict(value)
        ok = all(n is None or dict(n).get('applicationId') == app for n in (value.start_node, value.end_node))
        return {'type': value.type, **props}, ok
    if isinstance(value, Path):
        parts = [_plain(n, app) for n in value.nodes] + [_plain(r, app) for r in value.relationships]
        return {'nodes': [p for p, _ in parts[:len(value.nodes)]], 'relationships': [p for p, _ in parts[len(value.nodes):]]}, all(ok for _, ok in parts)
    if isinstance(value, list):
        parts = [_plain(v, app) for v in value]
        return [p for p, _ in parts], all(ok for _, ok in parts)
    if isinstance(value, dict):
        parts = {k: _plain(v, app) for k, v in value.items()}
        return {k: p for k, (p, _) in parts.items()}, all(ok for _, ok in parts.values())
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value, True
    return str(value), True


def query_graph(driver: Driver, cypher: str, *, application_id: str, database: str = 'neo4j', params: dict | None = None,
                timeout_s: float = 10.0) -> dict:
    """{'records': [...], 'truncated': bool, 'dropped': n}. Raises GraphQueryError with a code and words."""
    text = check_cypher(cypher)

    @unit_of_work(timeout=timeout_s)   # a server-side transaction timeout
    def read(tx):
        return tx.run(text, **(params or {})).fetch(MAX_RECORDS + 1)
    try:
        with driver.session(database=database, default_access_mode=READ_ACCESS) as session:
            rows = session.execute_read(read)
    except ClientError as error:
        raise GraphQueryError('CYPHER_FAILED', f'The graph refused the query: {error.code}.') from error
    except Neo4jError as error:
        raise GraphQueryError('GRAPH_UNAVAILABLE', 'The graph could not answer.') from error
    records, dropped = [], 0
    for row in rows[:MAX_RECORDS]:
        plain, ok = _plain(dict(row), application_id)
        if ok:
            records.append(plain)
        else:
            dropped += 1
    return {'records': records, 'truncated': len(rows) > MAX_RECORDS, 'dropped': dropped}
