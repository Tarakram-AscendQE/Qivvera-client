"""The code graph: TypeScript/JavaScript facts, a base graph and an exact overlay in a real Neo4j, and query_graph
refusing anything but a plain read — with the server itself proving that a READ transaction cannot write."""
from __future__ import annotations

import base64
import hashlib
import json

import httpx
import pytest
from neo4j import WRITE_ACCESS
from neo4j.exceptions import ClientError

from qivvera_agents.codegraph.indexer import build_automation, build_base, build_overlay
from qivvera_agents.codegraph.parse import language_of, parse_file, resolve_import, tables_in
from qivvera_agents.codegraph.store import AutomationGraphStore, CodeGraphStore
from qivvera_agents.github import GitHubReader
from qivvera_agents.graph_query import GraphQueryError, check_cypher, query_graph
from qivvera_agents.outbound import UpstreamError

APP, OTHER = 'app-a', 'app-b'
BASE, HEAD = 'b' * 40, 'c' * 40

DB_TS = b"""import { Pool } from 'pg';
export const pool = new Pool();
export async function findAccount(id: string) { return pool.query('SELECT * FROM bank_accounts WHERE id = $1', [id]); }
"""
ROUTES_TS = b"""import express from 'express';
import { findAccount } from './db';
import { approve } from './approval.js';
const router = express.Router();
router.get('/accounts/:id', async (req, res) => res.json(await findAccount(req.params.id)));
router.post('/accounts/:id/approve', approve);
export default router;
"""
APPROVAL_TS = b"""import { pool, findAccount } from './db';
export async function approve(req, res) {
  const account = await findAccount(req.params.id);
  await pool.query('UPDATE bank_accounts SET approved_by = $1 WHERE id = $2', [req.user, account.id]);
  res.sendStatus(204);
}
"""
APPROVAL_V2 = APPROVAL_TS.replace(b'res.sendStatus(204);', b'await audit(account.id);\n  res.sendStatus(204);') + b"""
export async function audit(id) { await pool.query('INSERT INTO audit_log (account_id) VALUES ($1)', [id]); }
"""


def blob_sha(content: bytes) -> str:
    return hashlib.sha1(b'blob %d\0' % len(content) + content).hexdigest()


def fake_github(commits: dict[str, dict[str, bytes]], calls: list | None = None):
    blobs = {blob_sha(c): c for files in commits.values() for c in files.values()}

    def handler(request: httpx.Request) -> httpx.Response:
        if calls is not None:
            calls.append(request.url.path)
        assert request.headers['authorization'] == 'Bearer github_pat_test'
        parts = request.url.path.split('/')
        if '/git/trees/' in request.url.path:
            files = commits.get(parts[-1])
            if files is None:
                return httpx.Response(404, json={'message': 'Not Found'})
            tree = [{'path': p, 'type': 'blob', 'sha': blob_sha(c), 'size': len(c)} for p, c in files.items()]
            return httpx.Response(200, json={'sha': parts[-1], 'tree': tree + [{'path': 'src', 'type': 'tree', 'sha': 'd' * 40}], 'truncated': False})
        if '/git/blobs/' in request.url.path:
            content = blobs[parts[-1]]
            return httpx.Response(200, json={'encoding': 'base64', 'content': base64.b64encode(content).decode()})
        return httpx.Response(404, json={'message': 'Not Found'})
    return GitHubReader('github_pat_test', 'acme/app', transport=httpx.MockTransport(handler))


# --- parsing (no database) -----------------------------------------------------------------------------------

def test_parse_finds_functions_classes_methods_calls_imports_routes_and_tables():
    facts = parse_file('src/routes.ts', ROUTES_TS + b'class Svc { run(x) { return this.helper(x); } }\n', blob_sha(ROUTES_TS))
    names = {s.qualified_name: s for s in facts.symbols}
    assert 'src/routes.ts#GET /accounts/:id' in names and 'src/routes.ts#Svc.run' in names
    assert names['src/routes.ts#GET /accounts/:id'].calls == {'json', 'findAccount'}
    assert [(r.method, r.path, r.handler) for r in facts.routes] == [('GET', '/accounts/:id', 'src/routes.ts#GET /accounts/:id'), ('POST', '/accounts/:id/approve', 'approve')]
    assert facts.imports == ['express', './db', './approval.js']
    assert resolve_import('src/routes.ts', './approval.js', {'src/approval.ts'}) == ('File', 'src/approval.ts')
    assert resolve_import('src/routes.ts', '@scope/pkg/sub', set()) == ('Module', '@scope/pkg')
    approval = parse_file('src/approval.ts', APPROVAL_TS, 'x')
    assert {s.name: (s.exported, s.writes, s.reads) for s in approval.symbols}['approve'] == (True, {'bank_accounts'}, set())


def test_sql_detection_needs_a_sql_start_and_ignores_prose_and_functions():
    assert tables_in('SELECT a FROM public.accounts a JOIN suppliers s ON true') == ({'public.accounts', 'suppliers'}, set())
    assert tables_in('DELETE FROM audit_log WHERE id = 1') == (set(), {'audit_log'})
    assert tables_in('Error from server, try again') == (set(), set())
    assert tables_in('SELECT * FROM unnest($1) JOIN generate_series(1, 2) g ON true') == (set(), set())


def test_a_row_lock_is_not_a_table_write():
    for lock in ('FOR UPDATE OF j', 'FOR UPDATE SKIP LOCKED', 'FOR NO KEY UPDATE OF j', 'for\n  update nowait'):
        assert tables_in(f'SELECT * FROM jobs j WHERE done = false ORDER BY id {lock}') == ({'jobs'}, set()), lock
    assert tables_in('UPDATE jobs SET done = true WHERE id IN (SELECT id FROM queue FOR UPDATE)') == ({'queue'}, {'jobs'})


def test_files_outside_the_graph_are_skipped():
    for path in ('src/a.ts', 'web/b.tsx', 'lib/c.mjs', 'x.cjs', 'ui/d.jsx'):
        assert language_of(path)
    for path in ('node_modules/x/index.js', 'dist/app.js', 'types/a.d.ts', 'vendor/jq.min.js', 'README.md', 'main.py'):
        assert language_of(path) is None
    assert parse_file('src/big.ts', b'x' * (600 * 1024), 'x') is None


def test_github_reader_refuses_truncated_trees_bad_names_and_never_follows_redirects():
    truncated = GitHubReader('t', 'acme/app', transport=httpx.MockTransport(lambda r: httpx.Response(200, json={'tree': [], 'truncated': True})))
    with pytest.raises(UpstreamError) as error:
        truncated.tree(BASE)
    assert error.value.code == 'GITHUB_TREE_TRUNCATED'
    moved = GitHubReader('t', 'acme/app', transport=httpx.MockTransport(lambda r: httpx.Response(302, headers={'location': 'https://codeload.github.com/x'})))
    with pytest.raises(UpstreamError, match='redirect'):
        moved.tree(BASE)
    for name in ('acme', 'acme/../x', 'acme/app/extra', '../acme', 'a b/c'):
        with pytest.raises(ValueError):
            GitHubReader('t', name)
    with pytest.raises(ValueError):
        truncated.tree('main')


# --- the graph (real Neo4j) ----------------------------------------------------------------------------------

def rows(driver, cypher, **params):
    with driver.session() as session:
        return [r.data() for r in session.run(cypher, **params)]


def test_base_graph_then_an_exact_overlay(neo4j_driver):
    store = CodeGraphStore(neo4j_driver)
    commits = {BASE: {'src/db.ts': DB_TS, 'src/routes.ts': ROUTES_TS, 'src/approval.ts': APPROVAL_TS, 'README.md': b'# app', 'src/old.js': b'export function legacy() {}'},
               HEAD: {'src/db.ts': DB_TS, 'src/routes.ts': ROUTES_TS, 'src/approval.ts': APPROVAL_V2, 'README.md': b'# app v2'}}
    calls: list = []
    with fake_github(commits, calls) as reader:
        base = build_base(reader, store, application_id=APP, sha=BASE)
    assert (base.graph, base.parsed, base.counts.files) == (f'base:{BASE}', 4, 4)
    # Routes are handled by their functions; approve writes bank_accounts and calls findAccount in another file.
    handled = rows(neo4j_driver, 'MATCH (r:Route {applicationId: $a, graph: $g})-[:HANDLED_BY]->(h) RETURN r.method AS m, r.path AS p, h.qualifiedName AS h ORDER BY p',
                   a=APP, g=base.graph)
    assert handled == [{'m': 'GET', 'p': '/accounts/:id', 'h': 'src/routes.ts#GET /accounts/:id'}, {'m': 'POST', 'p': '/accounts/:id/approve', 'h': 'src/approval.ts#approve'}]
    assert rows(neo4j_driver, 'MATCH (:Callable {applicationId: $a, graph: $g, name: "approve"})-[:CALLS]->(c) RETURN c.qualifiedName AS q', a=APP, g=base.graph) == [{'q': 'src/db.ts#findAccount'}]
    assert rows(neo4j_driver, 'MATCH (c:Callable {applicationId: $a, graph: $g})-[:WRITES]->(t:Table) RETURN c.name AS c, t.name AS t', a=APP, g=base.graph) == [{'c': 'approve', 't': 'bank_accounts'}]
    assert rows(neo4j_driver, 'MATCH (:File {applicationId: $a, graph: $g, path: "src/routes.ts"})-[:IMPORTS]->(f:File) RETURN f.path AS p ORDER BY p', a=APP, g=base.graph) \
        == [{'p': 'src/approval.ts'}, {'p': 'src/db.ts'}]

    # The overlay holds exactly the changed file; unchanged files stay in the base, the removed one is listed.
    blob_calls = len([c for c in calls if '/git/blobs/' in c])
    with fake_github(commits, calls) as reader:
        overlay = build_overlay(reader, store, application_id=APP, evaluation_id='ev-1', base_sha=BASE, head_sha=HEAD)
    assert (overlay.changed, overlay.removed) == (['src/approval.ts'], ['src/old.js'])
    assert len([c for c in calls if '/git/blobs/' in c]) - blob_calls == 1, 'only the changed file is downloaded'
    info = rows(neo4j_driver, 'MATCH (o:Overlay {applicationId: $a, evaluationId: "ev-1"}) RETURN o.changedPaths AS c, o.removedPaths AS r, o.baseSha AS b, o.headSha AS h', a=APP)
    assert info == [{'c': ['src/approval.ts'], 'r': ['src/old.js'], 'b': BASE, 'h': HEAD}]
    # The new audit() writes audit_log; approve now calls audit (overlay) and findAccount (base, unchanged file).
    targets = rows(neo4j_driver, 'MATCH (:Callable {applicationId: $a, graph: "overlay:ev-1", name: "approve"})-[:CALLS]->(c) RETURN c.graph AS g, c.qualifiedName AS q ORDER BY q', a=APP)
    assert targets == [{'g': 'overlay:ev-1', 'q': 'src/approval.ts#audit'}, {'g': f'base:{BASE}', 'q': 'src/db.ts#findAccount'}]
    assert rows(neo4j_driver, 'MATCH (:Callable {applicationId: $a, graph: "overlay:ev-1"})-[:WRITES]->(t) RETURN DISTINCT t.name AS t ORDER BY t', a=APP) == [{'t': 'audit_log'}, {'t': 'bank_accounts'}]
    # Rebuilding the overlay replaces it rather than duplicating it.
    count = lambda: rows(neo4j_driver, 'MATCH (n {applicationId: $a, graph: "overlay:ev-1"}) OPTIONAL MATCH (n)-[r]->() RETURN count(DISTINCT n) AS n, count(r) AS r', a=APP)[0]
    before = count()
    with fake_github(commits) as reader:
        build_overlay(reader, store, application_id=APP, evaluation_id='ev-1', base_sha=BASE, head_sha=HEAD)
    assert count() == before and before['n'] > 0
    with pytest.raises(LookupError):
        with fake_github(commits) as reader:
            build_overlay(reader, store, application_id=APP, evaluation_id='ev-2', base_sha='e' * 40, head_sha=HEAD)


def test_query_graph_reads_only_and_the_server_refuses_writes_in_read_mode(neo4j_driver):
    with neo4j_driver.session(default_access_mode=WRITE_ACCESS) as session:
        session.run('CREATE (:Function:Callable {applicationId: $a, graph: "base:q", name: "mine"}), (:Function:Callable {applicationId: $b, graph: "base:q", name: "theirs"})',
                    a=APP, b=OTHER).consume()
    got = query_graph(neo4j_driver, 'MATCH (f:Function {graph: "base:q"}) RETURN f ORDER BY f.name', application_id=APP)
    assert [r['f']['name'] for r in got['records']] == ['mine'] and got['dropped'] == 1
    # The server itself refuses a write in a READ transaction (code checks bypassed on purpose here).
    with neo4j_driver.session(default_access_mode='READ') as session:
        with pytest.raises(ClientError) as error:
            session.execute_read(lambda tx: tx.run('CREATE (:Injected {applicationId: $a})', a=APP).consume())
    assert error.value.code == 'Neo.ClientError.Statement.AccessMode'
    assert rows(neo4j_driver, 'MATCH (n:Injected) RETURN count(n) AS n')[0]['n'] == 0
    # Capped and timed.
    many = query_graph(neo4j_driver, 'UNWIND range(1, 500) AS i RETURN i', application_id=APP)
    assert (len(many['records']), many['truncated']) == (200, True)
    with pytest.raises(GraphQueryError):
        query_graph(neo4j_driver, 'UNWIND range(1, 400000000) AS i WITH i WHERE i < 0 RETURN count(i) AS n', application_id=APP, timeout_s=0.5)


@pytest.mark.parametrize('cypher', [
    'CREATE (n:X) RETURN n', 'MATCH (n) DETACH DELETE n', 'MATCH (n) SET n.x = 1', 'MERGE (n:X)', 'MATCH (n) REMOVE n.applicationId',
    "LOAD CSV FROM 'http://169.254.169.254/latest' AS row RETURN row", 'load  csv from "x" as r return r', 'CALL db.labels()',
    'CALL dbms.components()', 'RETURN apoc.version()', 'RETURN db.nameFromElementId("x")', 'USE system SHOW USERS', 'SHOW DATABASES',
    'MATCH (n) RETURN n; MATCH (m) DETACH DELETE m', 'MATCH (n) RETURN n // LOAD CSV', 'MATCH (n) /* */ RETURN n',
    'MATCH (n) CALL { WITH n RETURN n } RETURN n', 'FOREACH (x IN [1] | CREATE (:X))', '', '   ', None, 'x' * 5000,
])
def test_query_graph_refuses_everything_but_a_plain_read(cypher):
    with pytest.raises(GraphQueryError):
        check_cypher(cypher)


def test_plain_reads_pass_the_checks():
    for cypher in ('MATCH (f:Function)-[:CALLS]->(g) WHERE f.name STARTS WITH "app" RETURN f.name, g.name LIMIT 20',
                   'MATCH p = (r:Route)-[:HANDLED_BY]->(h) RETURN p', 'MATCH (t:Table) WITH t ORDER BY t.name RETURN collect(t.name)'):
        assert check_cypher(cypher) == cypher


# --- tests in an automation repository -----------------------------------------------------------------------

SPEC_TS = b"""import { test, expect } from '../fixtures';
const who = 'finance';
test.describe('Vendor bank account @vendor', () => {
  test.beforeEach(async ({ api }) => { await api.login(who); });
  test.describe.serial('approval', { tag: '@approval' }, () => {
    test('requester cannot approve own change VP-12', { tag: ['@smoke', '@sod'], annotation: { type: 'test_key', description: 'VP-12' } }, async ({ api }) => {
      test.skip(!process.env.API_URL, 'needs an API');
      expect(await api.approve(1)).toBe(403);
    });
    test.fixme(`rejects ${who} after finality`, async () => {});
  });
});
it('works without a describe', function () {});
registry.test('not a test', 'no body');
"""


def test_parse_records_each_test_with_its_describe_path_tags_and_annotations():
    facts = parse_file('tests/vendor.spec.ts', SPEC_TS, 'x')
    assert [(t.title, t.full_title) for t in facts.tests] == [
        ('requester cannot approve own change VP-12', 'Vendor bank account @vendor > approval > requester cannot approve own change VP-12'),
        ('rejects ${who} after finality', 'Vendor bank account @vendor > approval > rejects ${who} after finality'),
        ('works without a describe', 'works without a describe'),
    ]
    first = facts.tests[0]
    assert first.tags == ['@approval', '@smoke', '@sod', '@vendor']
    assert first.annotations == ['test_key:VP-12']
    assert (first.start_line, first.end_line) == (6, 9)
    assert facts.tests[2].tags == [] and facts.tests[2].annotations == []


def test_parse_records_no_tests_in_ordinary_code():
    assert parse_file('src/routes.ts', ROUTES_TS, 'x').tests == []


# --- the automation repository's graph (real Neo4j), which part 1's agents must not see (P-36) ----------------

HELPER_TS = b"""export class VendorPage { async approve(id) { return fetch(id); } }
export async function login(user) { return user; }
"""


def test_the_automation_graph_holds_tests_and_helpers_apart_from_what_agents_can_query(neo4j_driver):
    app = 'app-auto'
    store = AutomationGraphStore(neo4j_driver)
    commits = {BASE: {'pages/vendor.ts': HELPER_TS, 'tests/vendor.spec.ts': SPEC_TS},
               HEAD: {'pages/vendor.ts': HELPER_TS, 'tests/vendor.spec.ts': b"test('only one', async () => {});"}}
    with fake_github(commits) as reader:
        built = build_automation(reader, store, application_id=app, sha=BASE)
        other = build_automation(reader, store, application_id=OTHER, sha=BASE)
    assert (built.graph, built.counts.files, built.counts.tests) == (f'automation:{BASE}', 2, 3)
    assert store.graph_exists(app, built.graph) and other.counts.tests == 3
    got = rows(neo4j_driver, 'MATCH (f:AutoFile {automationOf: $a})-[:DEFINES]->(t:AutoTest) RETURN f.path AS p, t.fullTitle AS title, t.tags AS tags, '
                             't.annotations AS notes, t.modifier AS modifier, t.startLine AS start ORDER BY t.startLine LIMIT 1', a=app)
    assert got == [{'p': 'tests/vendor.spec.ts', 'title': 'Vendor bank account @vendor > approval > requester cannot approve own change VP-12',
                    'tags': ['@approval', '@smoke', '@sod', '@vendor'], 'notes': ['test_key:VP-12'], 'modifier': '', 'start': 6}]
    assert rows(neo4j_driver, 'MATCH (c:AutoCallable {automationOf: $a, name: "approve"}) RETURN c.qualifiedName AS q', a=app) == [{'q': 'pages/vendor.ts#VendorPage.approve'}]

    # Nothing of it matches the filter every agent query must use, whether or not a label or a graph is named.
    for cypher in ('MATCH (n {applicationId: $app}) RETURN n.name, n.title, n.path', 'MATCH (f:File {applicationId: $app}) RETURN f.path',
                   'MATCH (c:Callable {applicationId: $app}) RETURN c.name'):
        assert query_graph(neo4j_driver, cypher, application_id=app, params={'app': app})['records'] == [], cypher
    # A query with no filter gets no automation node back either.
    got = query_graph(neo4j_driver, 'MATCH (n) WHERE n.fullTitle IS NOT NULL RETURN n', application_id=app)
    assert got['records'] == [] and got['dropped'] > 0

    # A new commit replaces this application's graph and leaves the other application's alone.
    with fake_github(commits) as reader:
        newer = build_automation(reader, store, application_id=app, sha=HEAD)
    assert newer.counts.tests == 1 and not store.graph_exists(app, built.graph) and store.graph_exists(app, newer.graph)
    assert store.graph_exists(OTHER, other.graph)
    assert rows(neo4j_driver, 'MATCH (n {automationOf: $a, graph: $g}) RETURN count(n) AS n', a=app, g=built.graph) == [{'n': 0}]


@pytest.mark.parametrize('cypher', ['MATCH (t:AutoTest) RETURN t.title', 'MATCH (n {automationOf: $app}) RETURN n.name',
                                    'MATCH (n:File|AutoFile) RETURN n.path', 'MATCH (n:`AutoCallable`) RETURN n.name',
                                    'MATCH (n) WHERE n:AutoClass RETURN n.name',
                                    "MATCH (n) WHERE 'AutoTest' IN labels(n) RETURN n.fullTitle",
                                    "MATCH (n) WHERE ANY(l IN labels(n) WHERE l = 'AutoCallable') RETURN n.name",
                                    "MATCH (n:$('AutoTest')) RETURN n.title"])
def test_query_graph_refuses_a_query_that_names_the_automation_graph(cypher):
    with pytest.raises(GraphQueryError) as error:
        check_cypher(cypher)
    assert error.value.code == 'CYPHER_REFUSED'


def test_a_dev_class_that_happens_to_start_with_auto_can_still_be_searched():
    assert check_cypher('MATCH (c:Class {applicationId: $app, name: "AutoTable"}) RETURN c')
    assert check_cypher('MATCH (n {applicationId: $app, graph: "base:x"}) RETURN labels(n), n.name')


def test_parse_marks_tests_that_do_not_run_as_written():
    facts = parse_file('tests/x.spec.ts', b"""test('runs', async () => {});
test.skip('skipped', async () => {});
test.fixme('to fix', async () => {});
test.fail('expected to fail', async () => {});
test.describe.skip('off', () => { test('inside a skipped group', async () => {}); });
test.describe.fixme('broken', () => { test.only('inside a broken group', async () => {}); });
""", 'x')
    assert [(t.title, t.modifier) for t in facts.tests] == [
        ('runs', ''), ('skipped', 'skip'), ('to fix', 'fixme'), ('expected to fail', 'fail'), ('inside a skipped group', 'skip'),
        ('inside a broken group', 'fixme')]


def test_parse_records_the_endpoints_and_helpers_each_test_uses():
    source = b"""
const BASE = 'http://127.0.0.1:3000';
async function approve(request, id) { return request.post(`/api/bank-change-requests/${id}/approve`, { headers }); }
test('direct', async ({ request }) => {
  await request.post('/api/suppliers/7/bank-change-requests', payload);
  await request.get(`${BASE}/api/bank-change-requests?supplierId=${id}`);
  await request.delete('/api/bank-change-requests/' + id + '/reject');
  await request.fetch('/api/sessions', { method: 'POST' });
  await approve(request, 1);
  cache.get('not-a-path');
});
test('other', async () => { expect(1).toBe(1); });
"""
    facts = parse_file('tests/a.spec.ts', source, 'x')
    direct, other = facts.tests
    assert direct.requests == ['DELETE /api/bank-change-requests/:param/reject', 'GET /api/bank-change-requests',
                               'POST /api/sessions', 'POST /api/suppliers/7/bank-change-requests']
    assert 'approve' in direct.calls and direct.requests != other.requests and other.requests == []
    helper = next(s for s in facts.symbols if s.name == 'approve')
    assert helper.requests == {'POST /api/bank-change-requests/:param/approve'}


def test_a_request_path_is_never_guessed_from_something_that_is_not_one():
    facts = parse_file('tests/b.spec.ts', b"test('t', async () => { await client.get(url); await map.delete(`${key}`); await a.post('x/y', 1); });", 'x')
    assert facts.tests[0].requests == []


def test_a_method_and_path_given_to_a_wrapper_client_are_a_request():
    """A client of the tests' own: vp.call(user, 'POST', path), directly or inside a helper method."""
    source = b"""
class Client {
  async requestChange(by, id) { return this.json(by, 'POST', `/api/suppliers/${id}/bank-change-requests`, {}, 201); }
}
test('wrapped', async ({ request }) => {
  const vp = new Client(request);
  await vp.requestChange('ravi', 1);
  await vp.call(ID.approver, 'POST', `/api/bank-change-requests/${change.id}/approve`);
  await vp.call(ID.approver, 'get', '/api/lower-case-is-not-a-method-literal');
  await vp.call('POST', 'not-a-path');
  await vp.call(user, 'DELETE', path);
});
"""
    facts = parse_file('verifiers/a.spec.ts', source, 'x')
    assert facts.tests[0].requests == ['POST /api/bank-change-requests/:param/approve']
    helper = next(s for s in facts.symbols if s.name == 'requestChange')
    assert helper.requests == {'POST /api/suppliers/:param/bank-change-requests'}
    assert 'requestChange' in facts.tests[0].calls
