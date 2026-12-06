"""Indexing passes (spec §2, D1, D3): full at registration or on request, incremental on every Evaluate.

Each of the five targets is its own index_runs row: RUNNING, then DONE, FAILED or SKIPPED with a code. A failed or
skipped source never stops the others; the reviewer sees the gap. Cursors (index_cursors) say where each source was
last read, so a pass only fetches what changed, and rows whose text is unchanged are never embedded again.

The agents login writes the collections. Before it does, it scopes its own connection to the application
(rag_scopes, P-29), so row-level security also confines the indexer to that one application.
"""
from __future__ import annotations

import hashlib
import json
import logging
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Callable

import httpx
import psycopg
from neo4j import Driver
from psycopg import sql

from .codegraph.indexer import build_base, build_overlay
from .codegraph.store import CodeGraphStore, base_graph
from .embeddings import Embedder, vector_literal
from .github import SHA, GitHubReader
from .outbound import UpstreamError
from .policygraph import GRAPH as POLICY_GRAPH, build_policy_graph
from .run_secrets import RunSecrets
from .sources import JiraConfig, JiraSource, XraySource, openapi_operations
from .tenants import tenant_transaction

log = logging.getLogger('qivvera_agents')
TARGETS = ('CODE_GRAPH', 'POLICY_GRAPH', 'API_DOCS', 'JIRA', 'XRAY')
TRIGGERS = ('REGISTRATION', 'EVALUATE', 'MANUAL')
STALE_AFTER = timedelta(minutes=60)   # longer than any pass should take; an older RUNNING run is a crashed one
# Column names come from here only, never from source data.
COLLECTIONS = {
    'rag_jira_stories': (('issue_key',), ('issue_key', 'issue_type', 'issue_updated', 'summary', 'status', 'components', 'acceptance_criteria', 'linked_keys', 'content')),
    'rag_jira_bugs': (('issue_key',), ('issue_key', 'issue_type', 'issue_updated', 'summary', 'status', 'components', 'linked_keys', 'severity', 'root_cause',
                                       'resolution', 'resolved_at', 'content')),
    'rag_jira_incidents': (('issue_key',), ('issue_key', 'issue_type', 'issue_updated', 'summary', 'status', 'components', 'linked_keys', 'impact', 'rca',
                                            'preventive_actions', 'occurred_at', 'content')),
    'rag_xray_tests': (('test_key',), ('test_key', 'test_type', 'summary', 'steps', 'linked_issue_keys', 'last_run_status', 'last_run_at', 'test_updated', 'content')),
    'rag_api_endpoints': (('method', 'path'), ('spec_path', 'spec_blob_sha', 'commit_sha', 'method', 'path', 'operation_id', 'summary', 'content')),
}
JIRA_TABLES = {'stories': 'rag_jira_stories', 'bugs': 'rag_jira_bugs', 'incidents': 'rag_jira_incidents'}


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


class Skipped(Exception):
    def __init__(self, code: str, note: str):
        super().__init__(note)
        self.code = code


@dataclass
class Outcome:
    target: str
    status: str
    run_id: str
    from_version: str | None = None
    to_version: str | None = None
    added: int = 0
    updated: int = 0
    removed: int = 0
    failure_code: str | None = None
    note: str | None = None


@dataclass
class IndexRequest:
    tenant: str
    application_id: str
    trigger: str
    secrets: RunSecrets
    development: dict                      # {repository, defaultBranch, apiSpecPath?}
    policies: dict | None = None           # {repository, defaultBranch}
    jira: JiraConfig | None = None
    xray: dict | None = None               # {region, clientId}
    evaluation_id: str | None = None
    head_sha: str | None = None            # the PR head, for the code-graph overlay (EVALUATE)
    targets: tuple[str, ...] = TARGETS

    def __post_init__(self):
        if self.trigger not in TRIGGERS:
            raise ValueError('Unknown trigger.')
        if not set(self.targets) <= set(TARGETS) or not self.targets:
            raise ValueError('Unknown index target.')
        if self.head_sha is not None and not SHA.fullmatch(self.head_sha):
            raise ValueError('The head must be a full commit SHA.')
        if (self.trigger == 'EVALUATE') != (self.evaluation_id is not None):
            raise ValueError('An evaluation id is given exactly when the trigger is EVALUATE.')


# --- records -------------------------------------------------------------------------------------------------

class Records:
    """index_runs, index_cursors and the writer's own scope, each in a short transaction of its own."""

    def __init__(self, conn: psycopg.Connection, tenant: str, application_id: str):
        self.conn, self.tenant, self.app = conn, tenant, application_id

    def tx(self):
        return tenant_transaction(self.conn, self.tenant)

    def scope(self, evaluation_id: str | None) -> None:
        with self.tx():
            self.conn.execute('INSERT INTO rag_scopes (pid, application_id, evaluation_id, set_at) VALUES (pg_backend_pid(), %s, %s, %s) '
                              'ON CONFLICT (pid) DO UPDATE SET application_id = EXCLUDED.application_id, evaluation_id = EXCLUDED.evaluation_id, set_at = EXCLUDED.set_at',
                              (self.app, evaluation_id, now()))

    def unscope(self) -> None:
        with self.tx():
            self.conn.execute('DELETE FROM rag_scopes WHERE pid = pg_backend_pid()')

    def cursor(self, target: str) -> dict:
        with self.tx():
            row = self.conn.execute('SELECT cursor FROM index_cursors WHERE application_id = %s AND target = %s', (self.app, target)).fetchone()
        return json.loads(row[0]) if row else {}

    def set_cursor(self, target: str, value: dict) -> None:
        with self.tx():
            self.conn.execute('INSERT INTO index_cursors (application_id, target, cursor, updated_at) VALUES (%s, %s, %s, %s) '
                              'ON CONFLICT (application_id, target) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = EXCLUDED.updated_at',
                              (self.app, target, json.dumps(value, sort_keys=True), now()))

    def start(self, target: str, trigger: str, evaluation_id: str | None, from_version: str | None) -> str:
        run_id = str(uuid.uuid4())
        with self.tx():
            # A pass that crashed (process killed, container restarted) left its run RUNNING. After STALE_AFTER it is
            # closed as interrupted, so one crash never blocks this source for good.
            cutoff = (datetime.now(timezone.utc) - STALE_AFTER).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
            self.conn.execute("UPDATE index_runs SET status = 'FAILED', failure_code = 'INDEX_INTERRUPTED', "
                              "note = 'The pass stopped without finishing (the agents service restarted or crashed).', finished_at = %s "
                              "WHERE application_id = %s AND target = %s AND status = 'RUNNING' AND started_at < %s", (now(), self.app, target, cutoff))
            self.conn.execute('INSERT INTO index_runs (id, application_id, evaluation_id, trigger, target, status, from_version, started_at) '
                              "VALUES (%s, %s, %s, %s, %s, 'RUNNING', %s, %s)", (run_id, self.app, evaluation_id, trigger, target, from_version, now()))
        return run_id

    def finish(self, outcome: Outcome) -> None:
        with self.tx():
            self.conn.execute('UPDATE index_runs SET status = %s, to_version = %s, items_added = %s, items_updated = %s, items_removed = %s, '
                              "failure_code = %s, note = %s, finished_at = %s WHERE id = %s AND status = 'RUNNING'",
                              (outcome.status, outcome.to_version, outcome.added, outcome.updated, outcome.removed, outcome.failure_code,
                               (outcome.note or None) and outcome.note[:2000], now(), outcome.run_id))

    def upsert(self, table: str, rows: list[dict], embedder: Embedder, *, remove_missing: bool = False) -> tuple[int, int, int]:
        """(added, updated, removed). Only rows whose text (or embedding model) changed are embedded."""
        keys, columns = COLLECTIONS[table]
        digest = lambda r: hashlib.sha256((embedder.model + '\n' + r['content']).encode()).hexdigest()
        key_of = lambda r: tuple(r[k] for k in keys)
        with self.tx():
            existing = {tuple(row[:-1]): row[-1] for row in self.conn.execute(
                sql.SQL('SELECT {}, content_digest FROM {}').format(sql.SQL(', ').join(map(sql.Identifier, keys)), sql.Identifier(table))).fetchall()}
        unique = {key_of(r): r for r in rows}           # the last version of a repeated key wins
        changed = [r for k, r in unique.items() if existing.get(k) != digest(r)]
        vectors = embedder.embed([r['content'] for r in changed]) if changed else []
        stamp = now()
        insert = sql.SQL('INSERT INTO {table} (id, application_id, {cols}, content_digest, embedding, embedding_model, indexed_at) '
                         'VALUES (%s, %s, {vals}, %s, %s::extensions.vector, %s, %s) ON CONFLICT (application_id, {keys}) DO UPDATE SET {updates}').format(
            table=sql.Identifier(table), cols=sql.SQL(', ').join(map(sql.Identifier, columns)), vals=sql.SQL(', ').join(sql.Placeholder() * len(columns)),
            keys=sql.SQL(', ').join(map(sql.Identifier, keys)),
            updates=sql.SQL(', ').join(sql.SQL('{0} = EXCLUDED.{0}').format(sql.Identifier(c)) for c in
                                       [c for c in columns if c not in keys] + ['content_digest', 'embedding', 'embedding_model', 'indexed_at']))
        removed = 0
        with self.tx():
            for row, vector in zip(changed, vectors):
                self.conn.execute(insert, (str(uuid.uuid4()), self.app, *[row.get(c) for c in columns], digest(row), vector_literal(vector), embedder.model, stamp))
            if remove_missing:
                gone = [k for k in existing if k not in unique]
                for k in gone:
                    self.conn.execute(sql.SQL('DELETE FROM {} WHERE {}').format(sql.Identifier(table), sql.SQL(' AND ').join(
                        sql.SQL('{} = %s').format(sql.Identifier(c)) for c in keys)), k)
                removed = len(gone)
        added = sum(1 for r in changed if key_of(r) not in existing)
        return added, len(changed) - added, removed


# --- the pass ------------------------------------------------------------------------------------------------

def run_index(conn: psycopg.Connection, request: IndexRequest, *, neo4j: Driver | None, embedder: Embedder | None,
              transport: httpx.BaseTransport | None = None, neo4j_database: str = 'neo4j') -> list[Outcome]:
    records = Records(conn, request.tenant, request.application_id)
    records.scope(request.evaluation_id)
    outcomes = []
    try:
        for target in request.targets:
            outcomes.append(_one(records, request, target, neo4j=neo4j, embedder=embedder, transport=transport, database=neo4j_database))
    finally:
        records.unscope()
    return outcomes


def _one(records: Records, request: IndexRequest, target: str, **deps) -> Outcome:
    cursor = records.cursor(target)
    from_version = cursor.get('version')
    try:
        run_id = records.start(target, request.trigger, request.evaluation_id, from_version)
    except psycopg.errors.UniqueViolation:
        # Another pass is indexing this source right now (one RUNNING run per application and target).
        return Outcome(target, 'BUSY', '', from_version=from_version, note='Another pass is indexing this source.')
    outcome = Outcome(target, 'DONE', run_id, from_version=from_version)
    work: Callable = {'CODE_GRAPH': _code_graph, 'POLICY_GRAPH': _policy_graph, 'API_DOCS': _api_docs, 'JIRA': _jira, 'XRAY': _xray}[target]
    try:
        work(records, request, cursor, outcome, **deps)
    except Skipped as skipped:
        outcome.status, outcome.failure_code, outcome.note = 'SKIPPED', skipped.code, str(skipped)
    except UpstreamError as error:
        outcome.status, outcome.failure_code, outcome.note = 'FAILED', error.code, str(error)
    except (ValueError, KeyError, LookupError) as error:
        code = str(error) if isinstance(error, LookupError) and str(error).isupper() else 'INDEX_INPUT_INVALID'
        outcome.status, outcome.failure_code, outcome.note = 'FAILED', code, 'The index input was not usable.'
    except Exception as error:   # recorded, never raised: the other sources still run
        log.error('Index target %s failed: %s', target, type(error).__name__,
                  extra={'tenant': request.tenant, 'applicationId': request.application_id, 'evaluationId': request.evaluation_id})
        outcome.status, outcome.failure_code, outcome.note = 'FAILED', 'INDEX_FAILED', 'Indexing this source failed; see the agents service log.'
    if outcome.status != 'DONE':
        outcome.to_version = None
    records.finish(outcome)
    return outcome


def _github(request: IndexRequest, kind: str, transport) -> GitHubReader:
    source = request.development if kind == 'development' else request.policies
    secret = 'githubDevelopment' if kind == 'development' else 'githubPolicies'
    return GitHubReader(request.secrets.get(secret), source['repository'], transport=transport)


def _code_graph(records, request, cursor, outcome, *, neo4j, embedder, transport, database):
    if neo4j is None:
        raise Skipped('GRAPH_STORE_NOT_CONFIGURED', 'No Neo4j is bound to this tenant.')
    store = CodeGraphStore(neo4j, database)
    with _github(request, 'development', transport) as gh:
        head = gh.branch_head(request.development['defaultBranch'])
        notes = []
        if cursor.get('version') != head or not store.graph_exists(request.application_id, base_graph(head)):
            base = build_base(gh, store, application_id=request.application_id, sha=head)
            outcome.added = base.counts.files
            notes.append(f'Base graph at {head[:7]}: {base.counts.files} files, {base.counts.callables} functions.')
            if base.truncated:
                notes.append('More files than the limit; the rest were not parsed.')
            if base.skipped_large:
                notes.append(f'{len(base.skipped_large)} files too large to parse.')
            records.set_cursor('CODE_GRAPH', {'version': head, 'baseSha': head})
        if request.evaluation_id and request.head_sha:
            overlay = build_overlay(gh, store, application_id=request.application_id, evaluation_id=request.evaluation_id,
                                    base_sha=head, head_sha=request.head_sha)
            outcome.updated, outcome.removed = len(overlay.changed), len(overlay.removed)
            notes.append(f'Overlay for {request.head_sha[:7]}: {len(overlay.changed)} changed, {len(overlay.removed)} removed.')
    outcome.to_version, outcome.note = head, ' '.join(notes) or 'Unchanged.'


def _policy_graph(records, request, cursor, outcome, *, neo4j, embedder, transport, database):
    if neo4j is None:
        raise Skipped('GRAPH_STORE_NOT_CONFIGURED', 'No Neo4j is bound to this tenant.')
    if not request.policies:
        raise Skipped('POLICIES_NOT_CONFIGURED', 'The application has no policies repository.')
    with _github(request, 'policies', transport) as gh:
        head = gh.branch_head(request.policies['defaultBranch'])
        if cursor.get('version') == head:
            outcome.to_version, outcome.note = head, 'Unchanged.'
            return
        facts = build_policy_graph(gh, neo4j, application_id=request.application_id, commit_sha=head, database=database)
    records.set_cursor('POLICY_GRAPH', {'version': head, 'policiesCommit': head})
    outcome.to_version, outcome.added = head, len(facts.policies)
    outcome.note = f'{len(facts.policies)} policies at {head[:7]}.' + (f' {len(facts.refused)} files refused.' if facts.refused else '')


def _api_docs(records, request, cursor, outcome, *, neo4j, embedder, transport, database):
    spec_path = request.development.get('apiSpecPath')
    if not spec_path:
        raise Skipped('API_SPEC_PATH_NOT_SET', 'No API description file is configured for the development repository.')
    if embedder is None:
        raise Skipped('EXTERNAL_EMBEDDINGS_DISABLED', 'External embeddings are switched off.')
    with _github(request, 'development', transport) as gh:
        head = gh.branch_head(request.development['defaultBranch'])
        entry = next((e for e in gh.tree(head) if e.path == spec_path), None)
        if entry is None:
            raise UpstreamError('API_SPEC_NOT_FOUND', f'{spec_path} is not in the default branch.')
        if cursor.get('version') == entry.blob_sha:
            outcome.to_version, outcome.note = entry.blob_sha, 'Unchanged.'
            return
        text = gh.blob(entry.blob_sha).decode('utf-8', errors='replace')
    rows = [{**op, 'spec_path': spec_path, 'spec_blob_sha': entry.blob_sha, 'commit_sha': head} for op in openapi_operations(text, spec_path)]
    outcome.added, outcome.updated, outcome.removed = records.upsert('rag_api_endpoints', rows, embedder, remove_missing=True)
    records.set_cursor('API_DOCS', {'version': entry.blob_sha, 'specBlobSha': entry.blob_sha, 'commitSha': head})
    outcome.to_version, outcome.note = entry.blob_sha, f'{len(rows)} operations from {spec_path} at {head[:7]}.'


def _jira(records, request, cursor, outcome, *, neo4j, embedder, transport, database):
    if request.jira is None:
        raise Skipped('JIRA_NOT_CONFIGURED', 'The application has no Jira connection.')
    if embedder is None:
        raise Skipped('EXTERNAL_EMBEDDINGS_DISABLED', 'External embeddings are switched off.')
    source = JiraSource(request.jira, request.secrets.get('jiraApiToken'), transport=transport)
    try:
        issues, truncated = source.issues(cursor.get('version'))
    finally:
        source.close()
    for collection, table in JIRA_TABLES.items():
        added, updated, _ = records.upsert(table, [i.row for i in issues if i.collection == collection], embedder)
        outcome.added += added
        outcome.updated += updated
    latest = max([i.row['issue_updated'] for i in issues] + ([cursor['version']] if cursor.get('version') else []), default=None)
    if latest:
        records.set_cursor('JIRA', {'version': latest, 'jiraUpdatedSince': latest})
    outcome.to_version = latest
    outcome.note = f'{len(issues)} issues read.' + (' More than the limit; the rest wait for the next pass.' if truncated else '')


def _xray(records, request, cursor, outcome, *, neo4j, embedder, transport, database):
    if request.xray is None or request.jira is None:
        raise Skipped('XRAY_NOT_CONFIGURED', 'The application has no Xray connection.')
    if embedder is None:
        raise Skipped('EXTERNAL_EMBEDDINGS_DISABLED', 'External embeddings are switched off.')
    source = XraySource(request.xray['region'], request.xray['clientId'], request.secrets.get('xrayClientSecret'), transport=transport)
    try:
        tests = source.tests(request.jira.project_keys, cursor.get('version'))
    finally:
        source.close()
    outcome.added, outcome.updated, _ = records.upsert('rag_xray_tests', tests, embedder)
    latest = max([t['test_updated'] for t in tests] + ([cursor['version']] if cursor.get('version') else []), default=None)
    if latest:
        records.set_cursor('XRAY', {'version': latest, 'xrayUpdatedSince': latest})
    outcome.to_version, outcome.note = latest, f'{len(tests)} tests read.'
