import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { openDatabase } from '../backend/server/workflow-store.mjs';
import { migrateTenantSchema, requireTenantSchema } from '../backend/server/tenancy/tenant-schema.mjs';
import { migrateEvaluation, requireEvaluation, evaluationChecksums } from '../backend/server/evaluation/migration.mjs';
import { testDatabase } from './postgres-test-database.mjs';
import { TEST_SCHEMA } from './postgres-fixture-database.mjs';

const ADDON_TABLES = ['ai_processing_consents', 'application_integrations', 'application_roles', 'change_details', 'change_jira_imports',
  'evaluation_migrations', 'jira_import_previews', 'store_bindings'];
const now = () => new Date().toISOString();

/** A tenant schema with every migration (workspace, add-ons) applied. */
async function migratedTenant(t) {
  const options = await testDatabase();
  const db = await openDatabase(options);
  t.after(() => db.close());
  await migrateTenantSchema(db);
  return { db, options };
}
const query = (db, sql, params = []) => db.transaction(c => c.query(sql, params));

async function seedApplicationAndUser(db) {
  const applicationId = randomUUID(), userId = randomUUID(), stamp = now();
  await query(db, `INSERT INTO applications (id, name, normalized_name, description, repository_url, created_at)
                   VALUES ($1, 'VendorPay', $2, '', '', $3)`, [applicationId, 'vendorpay-' + applicationId, stamp]);
  await query(db, `INSERT INTO workspace_users (id, email, password_hash, status, created_by, created_at, updated_at, password_changed_at)
                   VALUES ($1, $2, 'scrypt:a:b', 'ACTIVE', 'operator@example.test', $3, $3, $3)`, [userId, `author-${userId}@example.test`, stamp]);
  return { applicationId, userId };
}

test('POSTGRES evaluation / the add-on creates only its own tables, records its ledger and is safe to run twice', async t => {
  const { db } = await migratedTenant(t);
  await migrateEvaluation(db);
  const tables = (await query(db, `SELECT tablename FROM pg_tables WHERE schemaname = current_schema()
      AND tablename = ANY($1) ORDER BY tablename`, [ADDON_TABLES])).rows.map(r => r.tablename);
  assert.deepEqual(tables, ADDON_TABLES);
  const ledger = (await query(db, 'SELECT version, checksum FROM evaluation_migrations ORDER BY version')).rows;
  assert.deepEqual(ledger.map(r => [Number(r.version), r.checksum]), [[1, evaluationChecksums[1]], [2, evaluationChecksums[2]]]);
  await requireEvaluation(db);
  await requireTenantSchema(db);
});

test('POSTGRES evaluation / a missing, damaged or newer ledger is refused, and the tenant counts as out of date', async t => {
  const { db } = await migratedTenant(t);
  await query(db, "UPDATE evaluation_migrations SET checksum = 'damaged' WHERE version = 1");
  await assert.rejects(requireEvaluation(db), /EVALUATION_MIGRATION_REQUIRED/);
  await assert.rejects(migrateEvaluation(db), /EVALUATION_MIGRATION_CHECKSUM_MISMATCH/);
  await assert.rejects(requireTenantSchema(db), /TENANT_SCHEMA_OUT_OF_DATE/);
  await query(db, 'UPDATE evaluation_migrations SET checksum = $1 WHERE version = 1', [evaluationChecksums[1]]);
  await query(db, "INSERT INTO evaluation_migrations VALUES (99, 'future', $1)", [now()]);
  await assert.rejects(migrateEvaluation(db), /EVALUATION_SCHEMA_NEWER_THAN_APPLICATION/);
  await assert.rejects(requireEvaluation(db), /EVALUATION_MIGRATION_REQUIRED/);
  await query(db, 'DELETE FROM evaluation_migrations WHERE version = 99');
  await query(db, 'DROP TABLE evaluation_migrations');
  await assert.rejects(requireEvaluation(db), /EVALUATION_MIGRATION_REQUIRED/);
  await assert.rejects(requireTenantSchema(db), /TENANT_SCHEMA_OUT_OF_DATE/);
});

test('POSTGRES evaluation / constraints reject unknown applications, unknown kinds, non-object JSON and bad bindings', async t => {
  const { db } = await migratedTenant(t);
  const { applicationId, userId } = await seedApplicationAndUser(db);
  const integration = (app, kind, config = '{}', result = '{}') => query(db, `INSERT INTO application_integrations
      (application_id, kind, config, secret_ciphertext, key_id, status, check_result, checked_at, updated_by, updated_at)
      VALUES ($1, $2, $3, 'v1.x.y.z', 'k:1', 'OK', $4, $5, 'a@example.test', $5)`, [app, kind, config, result, now()]);
  await integration(applicationId, 'JIRA');
  await assert.rejects(integration(randomUUID(), 'JIRA'), e => e.code === '23503');                // no such application
  await assert.rejects(integration(applicationId, 'GITLAB'), e => e.code === '23514');             // unknown kind
  await assert.rejects(integration(applicationId, 'XRAY', '[]'), e => e.code === '23514');         // config must be an object
  await assert.rejects(integration(applicationId, 'XRAY', '{}', '"ok"'), e => e.code === '23514'); // so must the check result
  await assert.rejects(integration(applicationId, 'JIRA'), e => e.code === '23505');               // one row per kind

  const role = (r, user = userId) => query(db, `INSERT INTO application_roles VALUES ($1, $2, $3, 'operator@example.test', $4)`, [applicationId, user, r, now()]);
  await role('AUTHOR');
  await assert.rejects(role('ADMIN'), e => e.code === '23514');
  await assert.rejects(role('VIEWER', randomUUID()), e => e.code === '23503');

  const binding = (scope, app, kind, provider = 'pgvector') => query(db, `INSERT INTO store_bindings
      (id, scope, application_id, kind, provider, config, created_by, created_at) VALUES ($1, $2, $3, $4, $5, '{}', 'operator@example.test', $6)`,
      [randomUUID(), scope, app, kind, provider, now()]);
  await binding('TENANT', null, 'VECTOR');
  await assert.rejects(binding('TENANT', null, 'VECTOR'), e => e.code === '23505');            // one tenant-wide vector store
  await assert.rejects(binding('TENANT', applicationId, 'GRAPH'), e => e.code === '23514');    // tenant scope has no application
  await assert.rejects(binding('APPLICATION', null, 'GRAPH'), e => e.code === '23514');        // application scope needs one
  await assert.rejects(binding('TENANT', null, 'GRAPH', 'Neo4j DROP'), e => e.code === '23514');

  const consent = (model, withdrawnBy = null, withdrawnAt = null) => query(db, `INSERT INTO ai_processing_consents
      VALUES ($1, $2, 'EMBEDDING', 'openai', $3, 'a@example.test', $4, $5, $6)`, [randomUUID(), applicationId, model, now(), withdrawnBy, withdrawnAt]);
  await consent('text-embedding-3-small');
  await assert.rejects(consent('bad model; drop'), e => e.code === '23514');
  await assert.rejects(consent('text-embedding-3-small', 'a@example.test', null), e => e.code === '23514');
});

test('POSTGRES evaluation / the grants template gives the web runtime exactly what it needs on the add-on tables', async t => {
  const { options } = await migratedTenant(t);
  const owner = new pg.Pool({ connectionString: options.connectionString });
  const role = 'qivvera_eval_' + randomUUID().replaceAll('-', '');
  t.after(async () => {
    await owner.query(`DROP OWNED BY ${role}`).catch(() => {});
    await owner.query(`DROP ROLE IF EXISTS ${role}`);
    await owner.end();
  });
  await owner.query(`CREATE ROLE ${role} NOLOGIN`);
  const sql = readFileSync(new URL('../backend/server/evaluation/permissions.sql', import.meta.url), 'utf8').replaceAll('qivvera_web', role);
  assert.equal(/qivvera_(web|app|worker)\b|<slug>/.test(sql.replace(/--.*$/gm, '')), false, 'unfilled placeholder');
  const client = await owner.connect();
  try {
    await client.query(`SET search_path = ${TEST_SCHEMA}`);
    await client.query(`GRANT USAGE ON SCHEMA ${TEST_SCHEMA} TO ${role}`);
    await client.query(sql);
    const table = async (name, privilege) => (await client.query('SELECT has_table_privilege($1, $2, $3) AS ok', [role, `${TEST_SCHEMA}.${name}`, privilege])).rows[0].ok;
    const column = async (name, col, privilege) => (await client.query('SELECT has_column_privilege($1, $2, $3, $4) AS ok', [role, `${TEST_SCHEMA}.${name}`, col, privilege])).rows[0].ok;
    const expected = {
      evaluation_migrations: { SELECT: true, INSERT: false, UPDATE: false, DELETE: false },
      application_integrations: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      application_roles: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      store_bindings: { SELECT: true, INSERT: false, UPDATE: false, DELETE: false },
      ai_processing_consents: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      change_details: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      change_jira_imports: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      jira_import_previews: { SELECT: true, INSERT: true, UPDATE: false, DELETE: true }
    };
    for (const [name, privileges] of Object.entries(expected))
      for (const [privilege, ok] of Object.entries(privileges)) assert.equal(await table(name, privilege), ok, `${name} ${privilege}`);
    // Column-level updates: only what the workflow changes. Identity columns stay fixed.
    for (const col of ['config', 'secret_ciphertext', 'key_id', 'status', 'check_result', 'checked_at', 'updated_by', 'updated_at'])
      assert.equal(await column('application_integrations', col, 'UPDATE'), true, col);
    for (const col of ['application_id', 'kind']) assert.equal(await column('application_integrations', col, 'UPDATE'), false, col);
    for (const col of ['withdrawn_by', 'withdrawn_at']) assert.equal(await column('ai_processing_consents', col, 'UPDATE'), true, col);
    // A preview is only ever marked used; its snapshot, actor and expiry stay as written.
    assert.equal(await column('jira_import_previews', 'used_at', 'UPDATE'), true);
    for (const col of ['snapshot', 'snapshot_digest', 'actor', 'expires_at', 'application_id', 'issue_key'])
      assert.equal(await column('jira_import_previews', col, 'UPDATE'), false, col);
    for (const col of ['purpose', 'provider', 'model', 'confirmed_by', 'confirmed_at', 'application_id'])
      assert.equal(await column('ai_processing_consents', col, 'UPDATE'), false, col);
    // Row-level security: as the web role, only the registrant's AUTHOR row can be inserted (P-25), every row can be read.
    const appId = randomUUID(), userId = randomUUID(), stamp = now();
    await client.query(`INSERT INTO applications (id, name, normalized_name, description, repository_url, created_at) VALUES ($1, 'RLS', $2, '', '', $3)`, [appId, 'rls-' + appId, stamp]);
    await client.query(`INSERT INTO workspace_users (id, email, password_hash, status, created_by, created_at, updated_at, password_changed_at)
      VALUES ($1, $2, 'scrypt:a:b', 'ACTIVE', 'operator@example.test', $3, $3, $3)`, [userId, `rls-${userId}@example.test`, stamp]);
    const asWeb = async (sql, params) => {
      await client.query('BEGIN'); await client.query(`SET LOCAL ROLE ${role}`);
      try { const r = await client.query(sql, params); await client.query('COMMIT'); return r; }
      catch (e) { await client.query('ROLLBACK'); throw e; }
    };
    const insertRole = (r, by) => asWeb('INSERT INTO application_roles VALUES ($1, $2, $3, $4, $5)', [appId, userId, r, by, stamp]);
    await assert.rejects(insertRole('POLICY_AUTHORITY', 'registration'), e => e.code === '42501');
    await assert.rejects(insertRole('VIEWER', 'registration'), e => e.code === '42501');
    await assert.rejects(insertRole('AUTHOR', 'operator:someone'), e => e.code === '42501');
    await insertRole('AUTHOR', 'registration');
    assert.equal((await asWeb('SELECT count(*) AS n FROM application_roles WHERE application_id = $1', [appId])).rows[0].n, '1');
    await assert.rejects(asWeb('DELETE FROM application_roles WHERE application_id = $1', [appId]), e => e.code === '42501');
  } finally { client.release(); }
});
