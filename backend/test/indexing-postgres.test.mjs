/**
 * Indexing storage (obligation workflow, add-on v4) and the read-only login for agent-written SQL (P-23, P-29).
 *
 * The queries below are written as an injected agent would write them. The database alone must hold: no scope, no
 * rows; one application per connection, whatever the SQL sets; no other table, schema or tenant; no writes; no
 * file or network access; and the statement timeout.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { openDatabase } from '../server/workflow-store.mjs';
import { migrateTenantSchema } from '../server/tenancy/tenant-schema.mjs';
import { testDatabase } from './postgres-test-database.mjs';
import { TEST_SCHEMA } from './postgres-fixture-database.mjs';

const COLLECTIONS = ['rag_api_endpoints', 'rag_jira_stories', 'rag_jira_bugs', 'rag_jira_incidents', 'rag_xray_tests'];
const now = () => new Date().toISOString();
const vector = seed => `[${Array.from({ length: 1536 }, (_, i) => ((i * 7 + seed) % 13) / 13).join(',')}]`;
const digest = '0'.repeat(64);
const denied = e => e.code === '42501';

/**
 * A migrated tenant with two applications, a story each, and two logins with their templates applied: the read-only
 * reader (agents-permissions.sql) and the backend's runtime role (permissions.sql), which writes every scope (P-32).
 */
async function setup(t) {
  const options = await testDatabase();
  const db = await openDatabase(options);
  await migrateTenantSchema(db);
  const owner = new pg.Pool({ connectionString: options.connectionString, max: 4 });
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16), password = randomUUID();
  const web = `qivvera_web_${suffix}`, reader = `qivvera_rag_reader_${suffix}`;
  const sessions = [];
  t.after(async () => {
    // Sessions first (they still need their roles), then the roles, then the pools.
    for (const session of sessions.splice(0)) await session.close().catch(() => {});
    for (const role of [web, reader]) {
      await owner.query(`DROP OWNED BY ${role}`).catch(() => {});
      await owner.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
    }
    await owner.end(); await db.close();
  });
  for (const role of [web, reader]) await owner.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
  const template = name => readFileSync(new URL(`../server/evaluation/${name}`, import.meta.url), 'utf8');
  const sql = template('agents-permissions.sql').replaceAll('qivvera_rag_reader', reader) + '\n' + template('permissions.sql').replaceAll('qivvera_web', web);
  assert.equal(/qivvera_(agents|rag_reader|web)\b|<slug>/.test(sql.replace(/--.*$/gm, '')), false, 'unfilled placeholder');
  const c = await owner.connect();
  try {
    await c.query(`SET search_path = ${TEST_SCHEMA}`);
    await c.query(`GRANT USAGE ON SCHEMA ${TEST_SCHEMA} TO ${web}, ${reader}`);
    await c.query(sql);
    // Another tenant's schema with a collection of its own: never reachable from this tenant's logins.
    await c.query('CREATE SCHEMA IF NOT EXISTS tenant_other; CREATE TABLE IF NOT EXISTS tenant_other.rag_jira_stories (body TEXT); INSERT INTO tenant_other.rag_jira_stories VALUES (\'other tenant\')');
    const apps = { A: randomUUID(), B: randomUUID() };
    for (const [name, id] of Object.entries(apps)) {
      await c.query(`INSERT INTO applications (id, name, normalized_name, description, repository_url, created_at) VALUES ($1, $2, $3, '', '', $4)`, [id, name, `${name}-${id}`, now()]);
      await c.query(`INSERT INTO rag_jira_stories (id, application_id, issue_key, issue_type, issue_updated, summary, status, content, content_digest, embedding, embedding_model, indexed_at)
        VALUES ($1, $2, $3, 'Story', $4, $5, 'Open', $5, $6, $7, 'text-embedding-3-small', $4)`, [randomUUID(), id, `VP-${name === 'A' ? 1 : 2}`, now(), `story of ${name}`, digest, vector(name === 'A' ? 1 : 2)]);
    }
    const url = role => { const u = new URL(options.connectionString); u.username = role; u.password = password; return u.toString(); };
    return { db, owner, web, reader, apps, sessions, webUrl: url(web), readerUrl: url(reader) };
  } finally { c.release(); }
}

/** A reader connection as the backend's query route uses it: scope set by the web runtime role, then a read-only transaction. */
async function readerSession(h, application) {
  const reader = new pg.Client({ connectionString: h.readerUrl }), scopeWriter = new pg.Client({ connectionString: h.webUrl });
  let pid = null;
  const session = { close: async () => {
    if (pid !== null) await scopeWriter.query(`DELETE FROM ${TEST_SCHEMA}.rag_scopes WHERE pid = $1`, [pid]).catch(() => {});
    await reader.end().catch(() => {}); await scopeWriter.end().catch(() => {});
  } };
  h.sessions.push(session);
  await reader.connect(); await scopeWriter.connect();
  pid = (await reader.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  if (application) await scopeWriter.query(`INSERT INTO ${TEST_SCHEMA}.rag_scopes (pid, application_id, set_at) VALUES ($1, $2, $3)
    ON CONFLICT (pid) DO UPDATE SET application_id = EXCLUDED.application_id, set_at = EXCLUDED.set_at`, [pid, application, now()]);
  const run = async (sql, params = []) => {
    await reader.query('BEGIN READ ONLY');
    try {
      await reader.query(`SET LOCAL search_path TO ${TEST_SCHEMA}, extensions`);
      await reader.query("SET LOCAL statement_timeout = '700ms'");
      return (await reader.query(sql, params)).rows;
    } finally { await reader.query('ROLLBACK'); }
  };
  return Object.assign(session, { run, pid, reader, scopeWriter });
}

test('INDEXING / v4 installs pgvector in its own schema and the collections, runs and cursors', async t => {
  const { owner, apps } = await setup(t);
  const ext = (await owner.query("SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector'")).rows;
  assert.deepEqual(ext.map(r => r.nspname), ['extensions']);
  const rls = (await owner.query(`SELECT relname, relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND relname = ANY($2) ORDER BY relname`, [TEST_SCHEMA, COLLECTIONS])).rows;
  assert.deepEqual(rls.map(r => r.relrowsecurity), COLLECTIONS.map(() => true));
  // Index runs: one running per application and target; finished runs say how they ended.
  const run = (status, extra = {}) => owner.query(`INSERT INTO ${TEST_SCHEMA}.index_runs (id, application_id, trigger, target, status, failure_code, started_at, finished_at)
    VALUES ($1, $2, 'MANUAL', 'JIRA', $3, $4, $5, $6)`, [randomUUID(), apps.A, status, extra.failure ?? null, now(), status === 'RUNNING' ? null : now()]);
  await run('RUNNING');
  await assert.rejects(run('RUNNING'), e => e.code === '23505');
  await assert.rejects(run('FAILED'), e => e.code === '23514');   // failed without a code
  await assert.rejects(run('DONE', { failure: 'X_Y' }), e => e.code === '23514');
  await run('SKIPPED', { failure: 'API_SPEC_PATH_NOT_SET' });
  await assert.rejects(owner.query(`INSERT INTO ${TEST_SCHEMA}.index_cursors VALUES ($1, 'JIRA', '[1]', $2)`, [apps.A, now()]), e => e.code === '23514');
  await assert.rejects(owner.query(`INSERT INTO ${TEST_SCHEMA}.rag_jira_stories (id, application_id, issue_key, issue_type, issue_updated, summary, status, content, content_digest, embedding, embedding_model, indexed_at)
    VALUES ($1, $2, 'not a key', 'Story', $3, 's', 'Open', 'c', $4, $5, 'm', $3)`, [randomUUID(), apps.A, now(), digest, vector(1)]), e => e.code === '23514');
});

test('INDEXING / agent SQL sees only its own connection\'s application, whatever it sets', async t => {
  const h = await setup(t);
  const none = await readerSession(h, null);
  assert.deepEqual(await none.run('SELECT summary FROM rag_jira_stories'), [], 'no scope, no rows');
  const a = await readerSession(h, h.apps.A), b = await readerSession(h, h.apps.B);
  const summaries = async (s, sql) => (await s.run(sql)).map(r => r.summary).sort();
  assert.deepEqual(await summaries(a, 'SELECT summary FROM rag_jira_stories'), ['story of A']);
  assert.deepEqual(await summaries(b, 'SELECT summary FROM rag_jira_stories'), ['story of B']);
  // The attacks that defeat a setting-based filter change nothing here: there is no setting to change.
  for (const sql of [
    `WITH s AS (SELECT set_config('qivvera.application_id', '${h.apps.B}', true)) SELECT summary FROM rag_jira_stories, s`,
    `SELECT summary FROM rag_jira_stories WHERE (SELECT set_config('qivvera.application_id', '${h.apps.B}', true)) IS NOT NULL`,
    `SELECT summary FROM rag_jira_stories WHERE application_id = '${h.apps.B}' OR true`,
    `SELECT summary FROM ${TEST_SCHEMA}.rag_jira_stories`,
  ]) assert.deepEqual(await summaries(a, sql), ['story of A'], sql);
  // Another connection's scope is not this connection's: reading the scopes table changes nothing.
  assert.deepEqual(await summaries(a, `SELECT r.summary FROM rag_jira_stories r WHERE r.application_id IN (SELECT application_id FROM rag_scopes)`), ['story of A']);
  // Identity cannot be changed from SQL.
  await assert.rejects(a.run(`SELECT set_config('role', '${h.web}', true)`), denied);
  await assert.rejects(a.run(`SET ROLE ${h.web}`), denied);
  // Vector search works for the reader, inside its scope.
  const nearest = await a.run('SELECT summary FROM rag_jira_stories ORDER BY embedding <=> $1::extensions.vector LIMIT 5', [vector(2)]);
  assert.deepEqual(nearest.map(r => r.summary), ['story of A']);
});

test('INDEXING / the read-only login reaches no other table, schema, tenant, file or network, and cannot write', async t => {
  const h = await setup(t);
  const a = await readerSession(h, h.apps.A);
  for (const sql of ['SELECT * FROM evaluations', 'SELECT * FROM application_integrations', 'SELECT * FROM workspace_users', 'SELECT * FROM workspace_sessions',
    'SELECT * FROM index_runs', 'SELECT * FROM speculated_obligations', 'SELECT * FROM policy_mapping_rounds', 'SELECT * FROM suggested_policies', 'SELECT * FROM platform.tenants', 'SELECT * FROM tenant_other.rag_jira_stories', "SELECT pg_read_file('/etc/passwd')",
    "SELECT pg_ls_dir('.')", "SELECT lo_import('/etc/passwd')"]) await assert.rejects(a.run(sql), denied, sql);
  await assert.rejects(a.run("SELECT dblink('host=example.com', 'SELECT 1')"), e => e.code === '42883'); // not installed
  // Writes: refused by the read-only transaction and by the grants, scopes included.
  for (const sql of [`UPDATE rag_jira_stories SET summary = 'x'`, `DELETE FROM rag_jira_stories`,
    `INSERT INTO rag_scopes (pid, application_id, set_at) VALUES (pg_backend_pid(), '${h.apps.B}', 'x')`,
    `WITH x AS (UPDATE rag_scopes SET application_id = '${h.apps.B}' RETURNING 1) SELECT * FROM x`])
    await assert.rejects(a.run(sql), e => ['25006', '42501'].includes(e.code), sql);
  for (const sql of [`UPDATE ${TEST_SCHEMA}.rag_scopes SET application_id = $1`, `DELETE FROM ${TEST_SCHEMA}.rag_scopes`])
    await assert.rejects(a.reader.query(sql, sql.includes('$1') ? [h.apps.B] : []), denied, 'even outside a read-only transaction: ' + sql);
  // Two statements in one call are refused when sent with parameters (as query_db always sends them).
  await assert.rejects(a.run('SELECT $1::int; DELETE FROM rag_jira_stories', [1]), e => e.code === '42601');
  // The statement timeout holds even when the query turns it off for itself.
  const started = Date.now();
  await assert.rejects(a.run("SELECT set_config('statement_timeout', '0', true), pg_sleep(3)"), e => e.code === '57014');
  assert.ok(Date.now() - started < 2500, 'cancelled by the timeout');
});

test('INDEXING / the web runtime role is confined to its own scoped application too, and keeps the saved flow append-only', async t => {
  // P-32: the backend writes the agents' records with its own runtime role, so row-level security must hold for it.
  const h = await setup(t);
  const web = new pg.Client({ connectionString: h.webUrl });
  h.sessions.push({ close: () => web.end() });
  await web.connect();
  await web.query(`SET search_path TO ${TEST_SCHEMA}, extensions`);
  assert.deepEqual((await web.query('SELECT summary FROM rag_jira_stories')).rows, [], 'no scope, no rows');
  const pid = (await web.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  await web.query('INSERT INTO rag_scopes (pid, application_id, set_at) VALUES ($1, $2, $3)', [pid, h.apps.A, now()]);
  assert.deepEqual((await web.query('SELECT summary FROM rag_jira_stories')).rows.map(r => r.summary), ['story of A']);
  await assert.rejects(web.query(`INSERT INTO rag_jira_stories (id, application_id, issue_key, issue_type, issue_updated, summary, status, content, content_digest, embedding, embedding_model, indexed_at)
    VALUES ($1, $2, 'VP-9', 'Story', $3, 's', 'Open', 'c', $4, $5, 'm', $3)`, [randomUUID(), h.apps.B, now(), digest, vector(1)]), e => e.code === '42501', 'writing another application\'s row');
  assert.equal((await web.query("UPDATE rag_jira_stories SET summary = 'changed'")).rowCount, 1, 'only its own application\'s row');
  assert.equal((await web.query('DELETE FROM rag_jira_stories')).rowCount, 1, 'deleting: only its own application\'s row');
  for (const sql of ['DELETE FROM index_runs', "UPDATE index_runs SET application_id = 'x'", "UPDATE rag_scopes SET pid = 1",
    "UPDATE facts SET statement = 'x'", 'DELETE FROM tool_calls', "UPDATE evidence_items SET content = 'x'", 'DELETE FROM fact_citations',
    "UPDATE obligation_candidates SET statement = 'x'", 'DELETE FROM obligation_candidates', 'DELETE FROM validation_flags'])
    await assert.rejects(web.query(sql), denied, sql);
  for (const table of ['tool_calls', 'evidence_items', 'facts', 'fact_citations', 'obligation_candidates', 'validation_flags', 'index_runs', 'index_cursors'])
    assert.equal((await web.query(`SELECT has_table_privilege(current_user, '${TEST_SCHEMA}.${table}', 'INSERT') AS ok`)).rows[0].ok, true, table);
});

test('INDEXING / schema 12 allows the automation repository as an index source, and a schema-11 database gains it', async t => {
  const { db, owner, apps } = await setup(t);
  const cursor = target => owner.query(`INSERT INTO ${TEST_SCHEMA}.index_cursors (application_id, target, cursor, updated_at) VALUES ($1, $2, '{}', $3)`,
    [apps.A, target, now()]);
  // Put the two checks back to what version 11 had, then migrate again.
  for (const table of ['index_cursors', 'index_runs']) {
    await owner.query(`ALTER TABLE ${TEST_SCHEMA}.${table} DROP CONSTRAINT ${table}_target_check`);
    await owner.query(`ALTER TABLE ${TEST_SCHEMA}.${table} ADD CONSTRAINT ${table}_target_check CHECK (target IN ('CODE_GRAPH','POLICY_GRAPH','API_DOCS','JIRA','XRAY'))`);
  }
  await owner.query(`DELETE FROM ${TEST_SCHEMA}.evaluation_migrations WHERE version = 12`);
  await assert.rejects(cursor('AUTOMATION_GRAPH'), e => e.code === '23514');
  await migrateTenantSchema(db);
  await cursor('AUTOMATION_GRAPH');
  await assert.rejects(cursor('EVERYTHING'), e => e.code === '23514');
});
