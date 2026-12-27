"""Indexing passes against real PostgreSQL (the agents login, scoped) and Neo4j, with GitHub, Jira and Xray faked:
every source is its own run, unchanged text is never re-embedded, gaps are recorded, and no secret is stored."""
from __future__ import annotations

import base64
from uuid import uuid4
import json

import httpx
import psycopg
import pytest

from qivvera_agents.embeddings import FakeEmbedder
from qivvera_agents.indexing import IndexRequest, api_spec_blob_sha, run_index
from qivvera_agents.run_secrets import RunSecrets
from qivvera_agents.sources import JiraConfig
from test_codegraph import APPROVAL_TS, DB_TS, ROUTES_TS, blob_sha
from test_policygraph import CMP, SNAPSHOT

DEV_HEAD, POL_HEAD = 'a1' * 20, 'b2' * 20
SECRETS = {'githubDevelopment': 'github_pat_DEV_secret_value', 'githubPolicies': 'github_pat_POL_secret_value', 'githubAutomation': 'github_pat_AUT_secret_value',
           'jiraApiToken': 'ATATT_jira_secret_value', 'xrayClientSecret': 'xray_secret_value_0123'}
OPENAPI = b"""openapi: 3.0.0
paths:
  /accounts/{id}/approve:
    post:
      operationId: approveAccount
      summary: Approve a bank-account change
      security: [{bearer: []}]
      responses: {'204': {description: Approved}, '403': {description: Requester cannot approve}}
  /accounts/{id}:
    get:
      summary: Read an account
"""


AUT_HEAD = 'a' * 40
SPEC_TS = b"test('requester cannot approve', async () => {});"


class World:
    """The fake outside world, changeable between passes."""

    def __init__(self):
        self.dev = {'src/db.ts': DB_TS, 'src/routes.ts': ROUTES_TS, 'src/approval.ts': APPROVAL_TS, 'openapi.yaml': OPENAPI}
        self.policies = {'policies/compliance/CMP-001.yaml': CMP, '.qivvera/rules-snapshot.json': SNAPSHOT}
        self.automation = {'tests/approval.spec.ts': SPEC_TS, 'pages/vendor.ts': b'export async function openVendor(id) { return id; }'}
        self.issues = [self.issue('VP-1', 'Story', 'Independent approval', '2026-11-01T10:00:00.000+0000'),
                       self.issue('VP-2', 'Bug', 'Requester approved own change', '2026-11-02T10:00:00.000+0000'),
                       self.issue('INC-3', 'Incident', 'Payment released without approval', '2026-11-03T10:00:00.000+0000')]
        self.tests = [{'issueId': '1', 'testType': {'name': 'Manual'}, 'lastModified': '2026-11-04T10:00:00Z', 'steps': [{'action': 'Request', 'data': '', 'result': 'Pending'}],
                       'jira': {'key': 'VP-10', 'summary': 'Requester cannot approve', 'issuelinks': [{'outwardIssue': {'key': 'VP-1'}}]}}]
        self.jira_status = 200
        self.jql = ''
        self.calls: list[str] = []

    @staticmethod
    def issue(key, kind, summary, updated):
        return {'key': key, 'fields': {'summary': summary, 'issuetype': {'name': kind}, 'status': {'name': 'Open'}, 'components': [{'name': 'Payments'}],
                                       'updated': updated, 'created': updated, 'description': {'type': 'doc', 'content': [{'type': 'paragraph', 'content': [{'type': 'text', 'text': summary + ' details'}]}]},
                                       'customfield_10034': 'Requester cannot approve.'}}

    def handler(self, request: httpx.Request) -> httpx.Response:
        host, path = request.url.host, request.url.path
        self.calls.append(f'{host}{path}')
        if host == 'api.github.com':
            repos = {'/repos/acme/app/': (self.dev, DEV_HEAD, 'githubDevelopment'), '/repos/acme/policies/': (self.policies, POL_HEAD, 'githubPolicies'),
                     '/repos/acme/tests/': (self.automation, AUT_HEAD, 'githubAutomation')}
            repo, head, secret = next((v for k, v in repos.items() if path.startswith(k)), (None, '', 'githubDevelopment'))
            expected = SECRETS[secret]
            if repo is None or request.headers['authorization'] != f'Bearer {expected}':
                return httpx.Response(401, json={'message': 'Bad credentials'})
            if '/git/ref/heads/' in path:
                return httpx.Response(200, json={'object': {'sha': head}})
            if '/git/trees/' in path:
                return httpx.Response(200, json={'tree': [{'path': p, 'type': 'blob', 'sha': blob_sha(c), 'size': len(c)} for p, c in repo.items()], 'truncated': False})
            if '/git/blobs/' in path:
                content = next(c for c in repo.values() if blob_sha(c) == path.rsplit('/', 1)[1])
                return httpx.Response(200, json={'encoding': 'base64', 'content': base64.b64encode(content).decode()})
        if host == 'acme-team.atlassian.net' and path == '/rest/api/3/search/jql':
            assert request.headers['authorization'] == 'Basic ' + base64.b64encode(b'reader@acme.example:' + SECRETS['jiraApiToken'].encode()).decode()
            if self.jira_status != 200:
                return httpx.Response(self.jira_status, json={'errorMessages': ['no']})
            body = json.loads(request.content)
            self.jql = body['jql']
            assert 'project in ("VP","INC")' in body['jql'] and 'customfield_10034' in body['fields']
            return httpx.Response(200, json={'issues': self.issues, 'isLast': True})
        if host == 'eu.xray.cloud.getxray.app':
            if path == '/api/v2/authenticate':
                assert json.loads(request.content) == {'client_id': 'XRAYCLIENT', 'client_secret': SECRETS['xrayClientSecret']}
                return httpx.Response(200, json='xray-token-0123456789abcdef')
            if path == '/api/v2/graphql':
                assert request.headers['authorization'] == 'Bearer xray-token-0123456789abcdef'
                return httpx.Response(200, json={'data': {'getTests': {'total': len(self.tests), 'start': 0, 'results': self.tests}}})
        return httpx.Response(599, json={'message': 'unexpected'})


def request(tenant_db, application, **over) -> IndexRequest:
    base = dict(tenant=tenant_db['tenant'], application_id=application, trigger='REGISTRATION', secrets=RunSecrets(SECRETS),
                development={'repository': 'acme/app', 'defaultBranch': 'main', 'apiSpecPath': 'openapi.yaml'},
                policies={'repository': 'acme/policies', 'defaultBranch': 'main'},
                jira=JiraConfig('acme-team.atlassian.net', 'reader@acme.example', ['VP', 'INC'], ['Story'], ['Bug'], ['Incident'], 'customfield_10034'),
                xray={'region': 'eu', 'clientId': 'XRAYCLIENT'}, automation={'repository': 'acme/tests', 'defaultBranch': 'main'})
    return IndexRequest(**{**base, **over})




def owner_rows(tenant_db, sql, params=()):
    with psycopg.connect(tenant_db['url'], autocommit=True) as c:
        c.execute(f"SET search_path TO {tenant_db['schema']}, extensions")
        return c.execute(sql, params).fetchall()


def test_a_full_pass_then_an_incremental_one(tenant_db, backend, neo4j_driver):
    app = tenant_db['applications'][0]
    world, embedder = World(), FakeEmbedder()
    first = run_index(backend, request(tenant_db, app), neo4j=neo4j_driver, embedder=embedder, transport=httpx.MockTransport(world.handler))
    assert [(o.target, o.status) for o in first] == [('CODE_GRAPH', 'DONE'), ('POLICY_GRAPH', 'DONE'), ('API_DOCS', 'DONE'), ('JIRA', 'DONE'), ('XRAY', 'DONE'), ('AUTOMATION_GRAPH', 'DONE')], [o.note for o in first]
    assert {o.target: o.added for o in first} == {'CODE_GRAPH': 3, 'POLICY_GRAPH': 1, 'API_DOCS': 2, 'JIRA': 3, 'XRAY': 1, 'AUTOMATION_GRAPH': 2}
    count = lambda table: owner_rows(tenant_db, f'SELECT count(*) FROM {table} WHERE application_id = %s', (app,))[0][0]
    assert [count(t) for t in ('rag_jira_stories', 'rag_jira_bugs', 'rag_jira_incidents', 'rag_xray_tests', 'rag_api_endpoints')] == [1, 1, 1, 1, 2]
    story = owner_rows(tenant_db, 'SELECT acceptance_criteria, components, issue_updated, embedding_model FROM rag_jira_stories WHERE application_id = %s', (app,))[0]
    assert story == ('Requester cannot approve.', ['Payments'], '2026-11-01T10:00:00.000Z', 'fake-embedding-1536')
    cursors = dict(owner_rows(tenant_db, 'SELECT target, cursor FROM index_cursors WHERE application_id = %s', (app,)))
    assert json.loads(cursors['CODE_GRAPH'])['baseSha'] == DEV_HEAD and json.loads(cursors['JIRA'])['jiraUpdatedSince'] == '2026-11-03T10:00:00.000Z'
    assert owner_rows(tenant_db, 'SELECT count(*) FROM rag_scopes')[0][0] == 0, 'the writer removes its scope'

    # Nothing changed: graphs and the API file are not rebuilt, and no text is embedded again.
    calls_before = embedder.calls
    second = run_index(backend, request(tenant_db, app, trigger='MANUAL'), neo4j=neo4j_driver, embedder=embedder, transport=httpx.MockTransport(world.handler))
    assert [o.status for o in second] == ['DONE'] * 6
    assert [(o.added, o.updated) for o in second] == [(0, 0)] * 6 and embedder.calls == calls_before
    assert [o.note for o in second][:3] == ['Unchanged.', 'Unchanged.', 'Unchanged.']
    # Incremental: from a day before the cursor (JQL reads dates in the Jira user's time zone).
    assert 'updated >= "2026-11-02"' in world.jql and '-730d' not in world.jql

    # One issue changed: only it is embedded again.
    world.issues[0] = World.issue('VP-1', 'Story', 'Independent approval, revised', '2026-11-05T10:00:00.000+0000')
    third = run_index(backend, request(tenant_db, app, targets=('JIRA',), trigger='MANUAL'), neo4j=neo4j_driver, embedder=embedder,
                      transport=httpx.MockTransport(world.handler))
    assert (third[0].added, third[0].updated, embedder.calls) == (0, 1, calls_before + 1)
    runs = owner_rows(tenant_db, "SELECT count(*) FROM index_runs WHERE application_id = %s AND status = 'DONE'", (app,))[0][0]
    assert runs == 13


def test_an_uploaded_or_pasted_document_is_indexed_in_place_of_a_repository_file(tenant_db, backend, neo4j_driver):
    app = tenant_db['applications'][0]
    world, embedder = World(), FakeEmbedder()
    text = OPENAPI.decode()
    assert api_spec_blob_sha(text) == blob_sha(OPENAPI), 'the same identity git gives the file'
    run = lambda document: run_index(backend, request(tenant_db, app, targets=('API_DOCS',), development={'repository': 'acme/app', 'defaultBranch': 'main', 'apiSpec': document}),
                                     neo4j=neo4j_driver, embedder=embedder, transport=httpx.MockTransport(world.handler))
    rows = lambda: owner_rows(tenant_db, 'SELECT spec_path, spec_blob_sha, commit_sha, method, path FROM rag_api_endpoints WHERE application_id = %s ORDER BY path', (app,))

    # The same text an earlier pass may have read from openapi.yaml in the repository: indexed again under its new label.
    [first] = run({'source': 'UPLOAD', 'name': 'openapi.yaml', 'text': text})
    assert (first.status, first.added, first.note) == ('DONE', 2, '2 operations from the uploaded file openapi.yaml.'), first.note
    blob = blob_sha(OPENAPI)
    assert rows() == [('upload:openapi.yaml', blob, DEV_HEAD, 'GET', '/accounts/{id}'), ('upload:openapi.yaml', blob, DEV_HEAD, 'POST', '/accounts/{id}/approve')]
    assert not any('/git/trees/' in c or '/git/blobs/' in c for c in world.calls), 'the document is not read from the repository'
    cursor = json.loads(dict(owner_rows(tenant_db, 'SELECT target, cursor FROM index_cursors WHERE application_id = %s', (app,)))['API_DOCS'])
    assert cursor == {'version': blob, 'specBlobSha': blob, 'commitSha': DEV_HEAD, 'specPath': 'upload:openapi.yaml', 'source': 'UPLOAD'}

    # The same text again: nothing is read or embedded.
    calls_before, requests_before = embedder.calls, len(world.calls)
    [again] = run({'source': 'UPLOAD', 'name': 'openapi.yaml', 'text': text})
    assert (again.status, again.note, embedder.calls, len(world.calls)) == ('DONE', 'Unchanged.', calls_before, requests_before)

    # Pasted text with one operation left: the other is removed.
    shorter = text.split('  /accounts/{id}:')[0]
    [pasted] = run({'source': 'TEXT', 'name': None, 'text': shorter})
    assert (pasted.status, pasted.added, pasted.note) == ('DONE', 1, '1 operations from the pasted text.'), pasted.note
    assert rows() == [('pasted-text', api_spec_blob_sha(shorter), DEV_HEAD, 'POST', '/accounts/{id}/approve')]

    # Back to the file in the repository, same text as the upload: relabelled, not reported as unchanged.
    [back] = run_index(backend, request(tenant_db, app, targets=('API_DOCS',), trigger='MANUAL'), neo4j=neo4j_driver, embedder=embedder,
                       transport=httpx.MockTransport(world.handler))
    assert (back.status, back.added) == ('DONE', 2), back.note
    assert {r[0] for r in rows()} == {'openapi.yaml'}


def test_gaps_are_recorded_and_the_other_sources_still_run(tenant_db, backend, neo4j_driver):
    app = tenant_db['applications'][1]
    world = World()
    no_embeddings = run_index(backend, request(tenant_db, app, development={'repository': 'acme/app', 'defaultBranch': 'main'}),
                              neo4j=neo4j_driver, embedder=None, transport=httpx.MockTransport(world.handler))
    assert [(o.target, o.status, o.failure_code) for o in no_embeddings] == [
        ('CODE_GRAPH', 'DONE', None), ('POLICY_GRAPH', 'DONE', None), ('API_DOCS', 'SKIPPED', 'API_SPEC_PATH_NOT_SET'),
        ('JIRA', 'SKIPPED', 'EXTERNAL_EMBEDDINGS_DISABLED'), ('XRAY', 'SKIPPED', 'EXTERNAL_EMBEDDINGS_DISABLED'),
        ('AUTOMATION_GRAPH', 'DONE', None)]
    assert not any('atlassian' in c or 'xray' in c for c in world.calls), 'nothing is sent anywhere when embeddings are off'
    world.jira_status = 401
    failed = run_index(backend, request(tenant_db, app, targets=('JIRA', 'XRAY')), neo4j=neo4j_driver, embedder=FakeEmbedder(),
                       transport=httpx.MockTransport(world.handler))
    assert [(o.target, o.status, o.failure_code) for o in failed] == [('JIRA', 'FAILED', 'UPSTREAM_HTTP_401'), ('XRAY', 'DONE', None)]
    # No secret reaches a stored record.
    stored = json.dumps(owner_rows(tenant_db, 'SELECT row_to_json(r)::text FROM index_runs r') + owner_rows(tenant_db, 'SELECT cursor FROM index_cursors'))
    assert not [s for s in SECRETS.values() if s in stored]


def test_one_pass_at_a_time_per_source(tenant_db, backend, neo4j_driver):
    app = tenant_db['applications'][1]
    from datetime import datetime, timedelta, timezone
    stamp = lambda minutes: (datetime.now(timezone.utc) - timedelta(minutes=minutes)).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    owner_rows(tenant_db, "INSERT INTO index_runs (id, application_id, trigger, target, status, started_at) VALUES (gen_random_uuid()::text, %s, 'MANUAL', 'XRAY', 'RUNNING', %s) RETURNING id",
               (app, stamp(5)))
    busy = run_index(backend, request(tenant_db, app, targets=('XRAY',)), neo4j=neo4j_driver, embedder=FakeEmbedder(), transport=httpx.MockTransport(World().handler))
    assert [(o.status, o.note) for o in busy] == [('BUSY', 'Another pass is indexing this source.')]
    # A pass that crashed two hours ago no longer blocks the source: it is closed as interrupted, and the new one runs.
    owner_rows(tenant_db, "UPDATE index_runs SET started_at = %s WHERE application_id = %s AND target = 'XRAY' AND status = 'RUNNING' RETURNING id", (stamp(120), app))
    again = run_index(backend, request(tenant_db, app, targets=('XRAY',)), neo4j=neo4j_driver, embedder=FakeEmbedder(), transport=httpx.MockTransport(World().handler))
    assert [o.status for o in again] == ['DONE']
    assert owner_rows(tenant_db, "SELECT status, failure_code FROM index_runs WHERE application_id = %s AND target = 'XRAY' ORDER BY started_at LIMIT 1", (app,)) \
        == [('FAILED', 'INDEX_INTERRUPTED')]


def test_a_missing_policy_graph_is_built_again_although_the_commit_has_not_moved(tenant_db, backend, neo4j_driver):
    app = tenant_db['applications'][0]
    world = World()
    run = lambda: run_index(backend, request(tenant_db, app, targets=('POLICY_GRAPH',), trigger='MANUAL'), neo4j=neo4j_driver, embedder=None,
                            transport=httpx.MockTransport(world.handler))[0]

    def policies():
        with neo4j_driver.session() as session:
            return session.run('MATCH (p:Policy {applicationId: $a}) RETURN count(p) AS n', a=app).single()['n']
    run()
    assert policies() == 1
    with neo4j_driver.session() as session:      # a new volume, or another Neo4j bound to the tenant
        session.run('MATCH (n {applicationId: $a, graph: "policies"}) DETACH DELETE n', a=app).consume()
    rebuilt = run()
    assert (rebuilt.status, rebuilt.added, policies()) == ('DONE', 1, 1), rebuilt.note
    again = run()
    assert (again.note, again.added) == ('Unchanged.', 0), 'a graph that is there is not rebuilt'


def test_an_issue_that_changes_type_leaves_its_old_collection(tenant_db, backend, neo4j_driver):
    app, other = tenant_db['applications']
    world, embedder = World(), FakeEmbedder()

    def run(application, kind, day):
        world.issues = [World.issue('VP-77', kind, 'Moves between types', f'2026-10-{day:02d}T10:00:00.000+0000')]
        return run_index(backend, request(tenant_db, application, targets=('JIRA',), trigger='MANUAL'), neo4j=neo4j_driver, embedder=embedder,
                         transport=httpx.MockTransport(world.handler))[0]

    def holding(application):
        return [table for table in ('rag_jira_stories', 'rag_jira_bugs', 'rag_jira_incidents')
                if owner_rows(tenant_db, f"SELECT 1 FROM {table} WHERE application_id = %s AND issue_key = 'VP-77'", (application,))]
    run(other, 'Story', 1)
    run(app, 'Story', 1)
    assert holding(app) == ['rag_jira_stories']
    as_bug = run(app, 'Bug', 2)
    assert (holding(app), as_bug.added, as_bug.removed) == (['rag_jira_bugs'], 1, 1)
    run(app, 'Incident', 3)
    assert holding(app) == ['rag_jira_incidents']
    assert run(app, 'Incident', 3).removed == 0
    assert holding(other) == ['rag_jira_stories'], "another application's row with the same key is not touched"


def test_requests_are_checked_before_any_work():
    for over in ({'trigger': 'NIGHTLY'}, {'targets': ('EVERYTHING',)}, {'targets': ()}, {'head_sha': 'main'}, {'trigger': 'EVALUATE'}, {'evaluation_id': 'e1'}):
        with pytest.raises(ValueError):
            request({'tenant': 'test'}, 'app', **over)


def test_the_automation_repository_is_indexed_read_only_and_never_during_evaluate(tenant_db, backend, neo4j_driver):
    app = tenant_db['applications'][1]
    world = World()
    ask = lambda **over: run_index(backend, request(tenant_db, app, **{'targets': ('AUTOMATION_GRAPH',), **over}), neo4j=neo4j_driver,
                                   embedder=FakeEmbedder(), transport=httpx.MockTransport(world.handler))[0]
    with psycopg.connect(tenant_db['url'], autocommit=True) as c:      # an earlier test indexed this application
        c.execute(f"DELETE FROM {tenant_db['schema']}.index_cursors WHERE application_id = %s AND target = 'AUTOMATION_GRAPH'", (app,))
    done = ask()
    assert (done.status, done.to_version, done.added) == ('DONE', AUT_HEAD, 2), done.note
    assert done.note == f'Automation code at {AUT_HEAD[:7]}: 2 files, 1 tests.'
    assert all('/git/' in call for call in world.calls), 'the automation repository is only read'
    assert ask(trigger='MANUAL').note == 'Unchanged.'
    with neo4j_driver.session() as session:
        stored = [r.data() for r in session.run('MATCH (t:AutoTest {automationOf: $a}) RETURN t.title AS title, t.graph AS graph', a=app)]
    assert stored == [{'title': 'requester cannot approve', 'graph': f'automation:{AUT_HEAD}'}]

    missing = ask(automation=None)
    assert (missing.status, missing.failure_code) == ('SKIPPED', 'AUTOMATION_NOT_CONFIGURED')
    # An Evaluate run never reads tests: part 1 must not see them (P-36).
    during = request(tenant_db, app, trigger='EVALUATE', evaluation_id=str(uuid4()), head_sha='d' * 40)
    assert 'AUTOMATION_GRAPH' not in during.targets and len(during.targets) == 5
