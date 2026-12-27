"""Indexing passes (spec §2, D1, D3): full at registration or on request, incremental on every Evaluate.

Each of the five targets is its own index_runs row: RUNNING, then DONE, FAILED or SKIPPED with a code. A failed or
skipped source never stops the others; the reviewer sees the gap. Cursors (index_cursors) say where each source was
last read, so a pass only fetches what changed, and rows whose text is unchanged are never embedded again.

The backend saves the records and the collections (P-32). For every RAG read and write it scopes its own connection to
the application (rag_scopes, P-29), so row-level security also confines it to that one application.
"""
from __future__ import annotations

import hashlib
import logging
from dataclasses import dataclass
from typing import Callable

import httpx
from neo4j import Driver

from .backend_client import BackendClient, BackendError
from .codegraph.indexer import build_automation, build_base, build_overlay
from .codegraph.store import AutomationGraphStore, automation_graph, CodeGraphStore, base_graph
from .embeddings import Embedder
from .github import SHA, GitHubReader
from .outbound import UpstreamError
from .policygraph import GRAPH as POLICY_GRAPH, build_policy_graph, policy_graph_exists
from .run_secrets import RunSecrets
from .sources import JiraConfig, JiraSource, XraySource, openapi_operations

log = logging.getLogger('qivvera_agents')
TARGETS = ('CODE_GRAPH', 'POLICY_GRAPH', 'API_DOCS', 'JIRA', 'XRAY', 'AUTOMATION_GRAPH')
TRIGGERS = ('REGISTRATION', 'EVALUATE', 'MANUAL')
ROW_BATCH = 20      # RAG rows per call (each with 1536 numbers); the backend takes at most 20
KEY_BATCH = 500     # keys per removal call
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
    development: dict                      # {repository, defaultBranch, apiSpecPath? or apiSpec? {source, name, text}}
    policies: dict | None = None           # {repository, defaultBranch}
    jira: JiraConfig | None = None
    xray: dict | None = None               # {region, clientId}
    evaluation_id: str | None = None
    head_sha: str | None = None            # the PR head, for the code-graph overlay (EVALUATE)
    targets: tuple[str, ...] = TARGETS
    automation: dict | None = None         # {repository, defaultBranch}: the test scripts, read only

    def __post_init__(self):
        if self.trigger not in TRIGGERS:
            raise ValueError('Unknown trigger.')
        if not set(self.targets) <= set(TARGETS) or not self.targets:
            raise ValueError('Unknown index target.')
        if self.head_sha is not None and not SHA.fullmatch(self.head_sha):
            raise ValueError('The head must be a full commit SHA.')
        if (self.trigger == 'EVALUATE') != (self.evaluation_id is not None):
            raise ValueError('An evaluation id is given exactly when the trigger is EVALUATE.')
        if self.trigger == 'EVALUATE':      # part 1 must not see tests (P-36)
            self.targets = tuple(t for t in self.targets if t != 'AUTOMATION_GRAPH')


# --- records ---------------------------------------------------------------------------------------------------

class Busy(Exception):
    """Another pass is indexing this source right now (one RUNNING run per application and target)."""


class Records:
    """index_runs, index_cursors and the RAG rows of one application, saved by the backend (P-32). Each call is one
    transaction there; the backend scopes its own connection to the application for every RAG read and write (P-29)."""

    def __init__(self, backend: BackendClient, application_id: str):
        self.backend, self.app = backend, application_id

    def _post(self, what: str, body: dict | None = None) -> dict:
        return self.backend.post(f'/internal/applications/{self.app}/{what}', body)

    def cursor(self, target: str) -> dict:
        return self._post('index-cursors/read', {'target': target})['cursor']

    def set_cursor(self, target: str, value: dict) -> None:
        self._post('index-cursors', {'target': target, 'cursor': value})

    def start(self, target: str, trigger: str, evaluation_id: str | None, from_version: str | None) -> str:
        # A pass that crashed (process killed, container restarted) left its run RUNNING. After an hour the backend closes it
        # as interrupted, so one crash never blocks this source for good.
        try:
            return self._post('index-runs', {'target': target, 'trigger': trigger, 'evaluationId': evaluation_id, 'fromVersion': from_version})['runId']
        except BackendError as error:
            if error.code == 'INDEX_BUSY':
                raise Busy() from None
            raise

    def finish(self, outcome: Outcome) -> None:
        self._post(f'index-runs/{outcome.run_id}/finish', {'status': outcome.status, 'toVersion': outcome.to_version, 'added': outcome.added,
                                                            'updated': outcome.updated, 'removed': outcome.removed, 'failureCode': outcome.failure_code,
                                                            'note': (outcome.note or None) and outcome.note[:2000]})

    def digests(self, table: str) -> dict[tuple, str]:
        """Each stored row's key and content digest."""
        return {tuple(row['key']): row['digest'] for row in self._post('rag/digests', {'collection': table})['rows']}

    def remove(self, table: str, keys: list[tuple]) -> int:
        return sum(self._post('rag/remove', {'collection': table, 'keys': [list(k) for k in keys[start:start + KEY_BATCH]]})['removed']
                   for start in range(0, len(keys), KEY_BATCH))

    def upsert(self, table: str, rows: list[dict], embedder: Embedder, *, remove_missing: bool = False) -> tuple[int, int, int]:
        """(added, updated, removed). Only rows whose text (or embedding model) changed are embedded and sent."""
        keys, columns = COLLECTIONS[table]
        digest = lambda r: hashlib.sha256((embedder.model + '\n' + r['content']).encode()).hexdigest()   # as the backend computes it
        key_of = lambda r: tuple(r[k] for k in keys)
        existing = self.digests(table)
        unique = {key_of(r): r for r in rows}           # the last version of a repeated key wins
        changed = [r for k, r in unique.items() if existing.get(k) != digest(r)]
        vectors = embedder.embed([r['content'] for r in changed]) if changed else []
        for start in range(0, len(changed), ROW_BATCH):
            batch = [{**{c: row.get(c) for c in columns}, 'embedding': [float(v) for v in vector]}
                     for row, vector in zip(changed[start:start + ROW_BATCH], vectors[start:start + ROW_BATCH])]
            self._post('rag/rows', {'collection': table, 'embeddingModel': embedder.model, 'rows': batch})
        removed = self.remove(table, [k for k in existing if k not in unique]) if remove_missing else 0
        added = sum(1 for r in changed if key_of(r) not in existing)
        return added, len(changed) - added, removed


# --- the pass ------------------------------------------------------------------------------------------------

def run_index(backend: BackendClient, request: IndexRequest, *, neo4j: Driver | None, embedder: Embedder | None,
              transport: httpx.BaseTransport | None = None, neo4j_database: str = 'neo4j') -> list[Outcome]:
    records = Records(backend, request.application_id)
    return [_one(records, request, target, neo4j=neo4j, embedder=embedder, transport=transport, database=neo4j_database) for target in request.targets]


def _one(records: Records, request: IndexRequest, target: str, **deps) -> Outcome:
    cursor = records.cursor(target)
    from_version = cursor.get('version')
    try:
        run_id = records.start(target, request.trigger, request.evaluation_id, from_version)
    except Busy:
        return Outcome(target, 'BUSY', '', from_version=from_version, note='Another pass is indexing this source.')
    outcome = Outcome(target, 'DONE', run_id, from_version=from_version)
    work: Callable = {'CODE_GRAPH': _code_graph, 'POLICY_GRAPH': _policy_graph, 'API_DOCS': _api_docs, 'JIRA': _jira, 'XRAY': _xray,
                      'AUTOMATION_GRAPH': _automation_graph}[target]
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
    source, secret = {'development': (request.development, 'githubDevelopment'), 'policies': (request.policies, 'githubPolicies'),
                      'automation': (request.automation, 'githubAutomation')}[kind]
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
        # The cursor alone is not enough: Neo4j may have been emptied or replaced since.
        if cursor.get('version') == head and policy_graph_exists(neo4j, request.application_id, head, database):
            outcome.to_version, outcome.note = head, 'Unchanged.'
            return
        facts = build_policy_graph(gh, neo4j, application_id=request.application_id, commit_sha=head, database=database)
    records.set_cursor('POLICY_GRAPH', {'version': head, 'policiesCommit': head})
    outcome.to_version, outcome.added = head, len(facts.policies)
    outcome.note = f'{len(facts.policies)} policies at {head[:7]}.' + (f' {len(facts.refused)} files refused.' if facts.refused else '')


def api_spec_blob_sha(text: str) -> str:
    """The SHA-1 GitHub would give this text as a file (a git blob), as the backend computes it."""
    data = text.encode('utf-8')
    return hashlib.sha1(b'blob %d\0' % len(data) + data).hexdigest()


def _api_docs(records, request, cursor, outcome, *, neo4j, embedder, transport, database):
    document = request.development.get('apiSpec')
    spec_path = request.development.get('apiSpecPath')
    if not spec_path and not document:
        raise Skipped('API_SPEC_PATH_NOT_SET', 'No API description file is configured for the development repository.')
    if embedder is None:
        raise Skipped('EXTERNAL_EMBEDDINGS_DISABLED', 'External embeddings are switched off.')
    if document:
        _api_document(records, request, cursor, outcome, document, embedder=embedder, transport=transport)
        return
    with _github(request, 'development', transport) as gh:
        head = gh.branch_head(request.development['defaultBranch'])
        entry = next((e for e in gh.tree(head) if e.path == spec_path), None)
        if entry is None:
            raise UpstreamError('API_SPEC_NOT_FOUND', f'{spec_path} is not in the default branch.')
        # A cursor from before specPath was recorded came from this same path.
        relabelled = cursor.get('specPath', spec_path) != spec_path
        if cursor.get('version') == entry.blob_sha and not relabelled:
            outcome.to_version, outcome.note = entry.blob_sha, 'Unchanged.'
            return
        text = gh.blob(entry.blob_sha).decode('utf-8', errors='replace')
    rows = [{**op, 'spec_path': spec_path, 'spec_blob_sha': entry.blob_sha, 'commit_sha': head} for op in openapi_operations(text, spec_path)]
    _replace_api_rows(records, rows, outcome, embedder, relabelled=relabelled)
    records.set_cursor('API_DOCS', {'version': entry.blob_sha, 'specBlobSha': entry.blob_sha, 'commitSha': head, 'specPath': spec_path})
    outcome.to_version, outcome.note = entry.blob_sha, f'{len(rows)} operations from {spec_path} at {head[:7]}.'


def _api_document(records, request, cursor, outcome, document: dict, *, embedder, transport):
    """An uploaded or pasted OpenAPI document: indexed like the repository file, identified by its blob SHA, so it is
    read again only when its text changes. Each row records the default-branch commit it was indexed alongside."""
    text = document['text']
    blob = api_spec_blob_sha(text)
    label = f"upload:{document['name']}" if document['source'] == 'UPLOAD' else 'pasted-text'
    relabelled = cursor.get('specPath') != label   # also when the last pass read a file in the repository
    if cursor.get('version') == blob and not relabelled:
        outcome.to_version, outcome.note = blob, 'Unchanged.'
        return
    with _github(request, 'development', transport) as gh:
        head = gh.branch_head(request.development['defaultBranch'])
    rows = [{**op, 'spec_path': label, 'spec_blob_sha': blob, 'commit_sha': head} for op in openapi_operations(text, label)]
    _replace_api_rows(records, rows, outcome, embedder, relabelled=relabelled)
    records.set_cursor('API_DOCS', {'version': blob, 'specBlobSha': blob, 'commitSha': head, 'specPath': label, 'source': document['source']})
    described = f"the uploaded file {document['name']}" if document['source'] == 'UPLOAD' else 'the pasted text'
    outcome.to_version, outcome.note = blob, f'{len(rows)} operations from {described}.'


def _replace_api_rows(records, rows, outcome, embedder, *, relabelled: bool):
    """Index the operations. Rows are re-sent only when their text changes, so when the description moved (another
    path, or between the repository, an upload and pasted text) the old rows are removed first: every row then names
    where it now comes from."""
    cleared = records.upsert('rag_api_endpoints', [], embedder, remove_missing=True)[2] if relabelled else 0
    outcome.added, outcome.updated, outcome.removed = records.upsert('rag_api_endpoints', rows, embedder, remove_missing=True)
    outcome.removed += cleared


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
    current = {i.row['issue_key']: i for i in issues}      # an issue seen twice (it changed while paging): the last one
    for collection, table in JIRA_TABLES.items():
        added, updated, _ = records.upsert(table, [i.row for i in current.values() if i.collection == collection], embedder)
        outcome.added += added
        outcome.updated += updated
    # An issue whose type changed is now in another collection: remove it from the one it left.
    for collection, table in JIRA_TABLES.items():
        moved = [key for key in records.digests(table) if key[0] in current and current[key[0]].collection != collection]
        outcome.removed += records.remove(table, moved)
    latest = max([i.row['issue_updated'] for i in issues] + ([cursor['version']] if cursor.get('version') else []), default=None)
    if latest:
        records.set_cursor('JIRA', {'version': latest, 'jiraUpdatedSince': latest})
    outcome.to_version = latest
    outcome.note = f'{len(current)} issues read.' + (' More than the limit; the rest wait for the next pass.' if truncated else '')


def _automation_graph(records, request, cursor, outcome, *, neo4j, embedder, transport, database):
    """The automation repository's code and tests (test-sources). Read only, and nothing is sent to an AI provider."""
    if neo4j is None:
        raise Skipped('GRAPH_STORE_NOT_CONFIGURED', 'No Neo4j is bound to this tenant.')
    if request.automation is None:
        raise Skipped('AUTOMATION_NOT_CONFIGURED', 'The application has no automation repository.')
    store = AutomationGraphStore(neo4j, database)
    with _github(request, 'automation', transport) as gh:
        head = gh.branch_head(request.automation['defaultBranch'])
        notes = []
        if cursor.get('version') != head or not store.graph_exists(request.application_id, automation_graph(head)):
            built = build_automation(gh, store, application_id=request.application_id, sha=head)
            outcome.added = built.counts.files
            notes.append(f'Automation code at {head[:7]}: {built.counts.files} files, {built.counts.tests} tests.')
            if built.truncated:
                notes.append('More files than the limit; the rest were not parsed.')
            if built.skipped_large:
                notes.append(f'{len(built.skipped_large)} files too large to parse.')
            records.set_cursor('AUTOMATION_GRAPH', {'version': head})
    outcome.to_version, outcome.note = head, ' '.join(notes) or 'Unchanged.'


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
