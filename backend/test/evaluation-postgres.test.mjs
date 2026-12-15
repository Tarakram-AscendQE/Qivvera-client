import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { openDatabase } from '../server/workflow-store.mjs';
import { migrateTenantSchema, requireTenantSchema } from '../server/tenancy/tenant-schema.mjs';
import { migrateEvaluation, requireEvaluation, evaluationChecksums } from '../server/evaluation/migration.mjs';
import { testDatabase } from './postgres-test-database.mjs';
import { TEST_SCHEMA } from './postgres-fixture-database.mjs';

const ADDON_TABLES = ['ai_processing_consents', 'application_integrations', 'application_roles', 'change_details', 'change_jira_imports',
  'evaluation_events', 'evaluation_migrations', 'evaluation_steps', 'evaluations', 'evidence_items', 'fact_citations', 'facts', 'frozen_obligation_sets', 'frozen_set_items',
  'index_cursors', 'index_runs', 'jira_import_previews', 'notifications', 'obligation_candidates', 'obligation_details', 'obligation_facts', 'rag_api_endpoints', 'rag_jira_bugs', 'rag_jira_incidents',
  'rag_jira_stories', 'rag_scopes', 'rag_xray_tests', 'store_bindings', 'tool_calls', 'validation_flags'];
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
  assert.deepEqual(ledger.map(r => [Number(r.version), r.checksum]), [1, 2, 3, 4, 5, 6, 7].map(v => [v, evaluationChecksums[v]]));
  await requireEvaluation(db);
  await requireTenantSchema(db);
});

const OLD_NOTIFICATION_KINDS = ['REVIEW_WAITING', 'CLARIFICATION_ASKED', 'CLARIFICATION_ANSWERED', 'SET_FROZEN'];
const NEW_NOTIFICATION_KINDS = ['OBLIGATION_ACCEPTED', 'OBLIGATION_REJECTED', 'OBLIGATION_WITHDRAWN', 'SPECULATION_READY'];

test('POSTGRES evaluation / v7 widens the notification kinds, keeps older rows, refuses an invented kind and can be applied again', async t => {
  const { db } = await migratedTenant(t);
  const { applicationId, userId } = await seedApplicationAndUser(db);
  const insert = kind => query(db, `INSERT INTO notifications (id, user_id, application_id, kind, ref, message, created_at)
    VALUES ($1, $2, $3, $4, 'ref', 'm', $5)`, [randomUUID(), userId, applicationId, kind, now()]);
  for (const kind of [...OLD_NOTIFICATION_KINDS, ...NEW_NOTIFICATION_KINDS]) await insert(kind);
  await assert.rejects(insert('INVENTED_KIND'), /check constraint/);
  await assert.rejects(insert('review_waiting'), /check constraint/, 'kinds are exact, never case-folded');

  // Put the database back to what version 6 left: the narrow constraint, no version 7 in the ledger, an old row present.
  await query(db, "DELETE FROM notifications WHERE kind = ANY($1)", [NEW_NOTIFICATION_KINDS]);
  const kindConstraints = async () => (await query(db, `SELECT c.conname FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = 'notifications'::regclass AND c.contype = 'c' AND a.attname = 'kind'`)).rows.map(r => r.conname);
  for (const name of await kindConstraints()) await query(db, `ALTER TABLE notifications DROP CONSTRAINT "${name}"`);
  await query(db, `ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN ('REVIEW_WAITING','CLARIFICATION_ASKED','CLARIFICATION_ANSWERED','SET_FROZEN'))`);
  await assert.rejects(insert('OBLIGATION_ACCEPTED'), /check constraint/);
  await query(db, 'DELETE FROM evaluation_migrations WHERE version = 7');
  await assert.rejects(requireEvaluation(db), /EVALUATION_MIGRATION_REQUIRED/);

  await migrateEvaluation(db);
  await requireEvaluation(db);
  assert.equal((await kindConstraints()).length, 1, 'exactly one constraint on kind, never a second copy');
  for (const kind of NEW_NOTIFICATION_KINDS) await insert(kind);
  const kept = (await query(db, "SELECT count(*)::int AS n FROM notifications WHERE kind = ANY($1)", [OLD_NOTIFICATION_KINDS])).rows[0].n;
  assert.equal(kept, OLD_NOTIFICATION_KINDS.length, 'rows written before the upgrade are still there');
  await migrateEvaluation(db);                                                  // a second run changes nothing
  assert.equal((await kindConstraints()).length, 1);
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
  const sql = readFileSync(new URL('../server/evaluation/permissions.sql', import.meta.url), 'utf8').replaceAll('qivvera_web', role);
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
      jira_import_previews: { SELECT: true, INSERT: true, UPDATE: false, DELETE: true },
      evaluations: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      evaluation_steps: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      evaluation_events: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      // P-32: the agents service has no database login; the web runtime writes its records (what that login had).
      index_runs: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      index_cursors: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      rag_scopes: { SELECT: true, INSERT: true, UPDATE: false, DELETE: true },
      rag_jira_stories: { SELECT: true, INSERT: true, UPDATE: true, DELETE: true },
      rag_api_endpoints: { SELECT: true, INSERT: true, UPDATE: true, DELETE: true },
      tool_calls: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      evidence_items: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      facts: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      fact_citations: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      validation_flags: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      obligation_candidates: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      obligation_details: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      obligation_facts: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      notifications: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      frozen_obligation_sets: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      frozen_set_items: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false }
    };
    assert.equal(await column('notifications', 'read_at', 'UPDATE'), true);
    for (const col of ['user_id', 'message', 'kind']) assert.equal(await column('notifications', col, 'UPDATE'), false, col);
    for (const col of ['status', 'obligation_id', 'drop_reason']) assert.equal(await column('obligation_candidates', col, 'UPDATE'), true, col);
    for (const col of ['statement', 'fact_ids', 'title', 'evaluation_id']) assert.equal(await column('obligation_candidates', col, 'UPDATE'), false, col);
    // An index run's identity and a scope's process id never change; only outcomes, cursors and the scoped application do.
    for (const col of ['status', 'to_version', 'failure_code', 'note', 'finished_at']) assert.equal(await column('index_runs', col, 'UPDATE'), true, col);
    for (const col of ['id', 'application_id', 'target', 'trigger', 'started_at']) assert.equal(await column('index_runs', col, 'UPDATE'), false, col);
    assert.equal(await column('rag_scopes', 'pid', 'UPDATE'), false);
    assert.equal((await client.query("SELECT has_schema_privilege($1, 'extensions', 'USAGE') AS ok", [role])).rows[0].ok, true, 'the vector type');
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

test('POSTGRES evaluation / an evaluation keeps its PR, commit and change; final ones never change; one open per change', async t => {
  const { db } = await migratedTenant(t);
  const { applicationId } = await seedApplicationAndUser(db);
  const changeId = randomUUID(), revisionId = randomUUID(), consentId = randomUUID(), stamp = now();
  await query(db, `INSERT INTO changes (id, application_id, title, intent, source_revision, producer, created_at) VALUES ($1, $2, 'C', '', '', 'UNSPECIFIED', $3)`, [changeId, applicationId, stamp]);
  await query(db, `INSERT INTO change_revisions (id, change_id, revision_number, parent_revision_id, source_revision, intent, producer, reason, created_by, created_at)
    VALUES ($1, $2, 1, NULL, $3, '', 'UNSPECIFIED', 'r', 'a@example.test', $4)`, [revisionId, changeId, 'a'.repeat(40), stamp]);
  await query(db, `INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at) VALUES ($1, $2, 'AGENTS', 'openrouter', 'anthropic/claude', 'a@example.test', $3)`, [consentId, applicationId, stamp]);
  const insert = (id, status = 'QUEUED', key = randomUUID().replaceAll('-', '')) => query(db, `INSERT INTO evaluations (id, application_id, change_id, revision_id, repository_id, repository,
      pull_number, pr_title, pr_url, head_sha, base_sha, status, llm_model, embedding_model, ai_consent_id, requested_by, request_key, created_at, updated_at)
    VALUES ($1, $2, $3, $4, 1, 'acme/app', 6, 't', 'https://github.com/acme/app/pull/6', $5, $6, $7, 'anthropic/claude', 'text-embedding-3-small', $8, 'a@example.test', $9, $10, $10)`,
    [id, applicationId, changeId, revisionId, 'a'.repeat(40), 'b'.repeat(40), status, consentId, key, stamp]);
  const first = randomUUID();
  await insert(first);
  await assert.rejects(insert(randomUUID()), e => e.code === '23505');                           // one open evaluation per change
  for (const sql of ["UPDATE evaluations SET head_sha = 'c' || substr(head_sha, 2)", "UPDATE evaluations SET pull_number = 7", "UPDATE evaluations SET requested_by = 'x@example.test'"])
    await assert.rejects(query(db, sql), /EVALUATION_IDENTITY_IS_FIXED/, sql);
  await assert.rejects(query(db, "UPDATE evaluations SET status = 'FAILED'"), e => e.code === '23514'); // FAILED needs a failure code
  await query(db, "UPDATE evaluations SET status = 'CANCELLED', finished_at = $1, updated_at = $1", [stamp]);
  await assert.rejects(query(db, "UPDATE evaluations SET status = 'QUEUED', finished_at = NULL"), /EVALUATION_IS_FINAL/);
  await insert(randomUUID());                                                                       // a final one no longer counts as open
  await assert.rejects(query(db, `INSERT INTO evaluation_events VALUES ($1, 0, NULL, 'QUEUED', 'm', NULL, $2)`, [first, stamp]), e => e.code === '23514');
  await assert.rejects(query(db, `INSERT INTO evaluation_steps (evaluation_id, step_key, attempt, status) VALUES ($1, 'Bad Key', 1, 'QUEUED')`, [first]), e => e.code === '23514');
  await assert.rejects(query(db, `INSERT INTO evaluation_steps (evaluation_id, step_key, attempt, status) VALUES ($1, 'agent.policy_analyst', 4, 'QUEUED')`, [first]), e => e.code === '23514');
});

test('POSTGRES evaluation / v5: candidates are fixed and final once dropped or published; the ledger keeps exact text', async t => {
  const { db } = await migratedTenant(t);
  const { applicationId } = await seedApplicationAndUser(db);
  const changeId = randomUUID(), revisionId = randomUUID(), consentId = randomUUID(), evaluationId = randomUUID(), stamp = now();
  await query(db, `INSERT INTO changes (id, application_id, title, intent, source_revision, producer, created_at) VALUES ($1, $2, 'C', '', '', 'UNSPECIFIED', $3)`, [changeId, applicationId, stamp]);
  await query(db, `INSERT INTO change_revisions (id, change_id, revision_number, parent_revision_id, source_revision, intent, producer, reason, created_by, created_at)
    VALUES ($1, $2, 1, NULL, $3, '', 'UNSPECIFIED', 'r', 'a@example.test', $4)`, [revisionId, changeId, 'a'.repeat(40), stamp]);
  await query(db, `INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at) VALUES ($1, $2, 'AGENTS', 'openrouter', 'm', 'a@example.test', $3)`, [consentId, applicationId, stamp]);
  await query(db, `INSERT INTO evaluations (id, application_id, change_id, revision_id, repository_id, repository, pull_number, pr_title, pr_url, head_sha, base_sha, status,
    llm_model, embedding_model, ai_consent_id, requested_by, request_key, created_at, updated_at) VALUES ($1, $2, $3, $4, 1, 'acme/app', 6, 't', 'https://github.com/acme/app/pull/6',
    $5, $6, 'ANALYSING', 'm', 'e', $7, 'a@example.test', $8, $9, $9)`, [evaluationId, applicationId, changeId, revisionId, 'a'.repeat(40), 'b'.repeat(40), consentId, randomUUID().replaceAll('-', ''), stamp]);
  const evidence = (label, content = 'The requester cannot approve.') => query(db, `INSERT INTO evidence_items (id, evaluation_id, label, kind, external_ref, source_version, title, content, content_digest, first_seen_at)
    VALUES ($1, $2, $3, 'JIRA_ISSUE', 'VP-1', '2026-11-01T10:00:00.000Z', 'VP-1', $4, $5, $6)`, [randomUUID(), evaluationId, label, content, 'd'.repeat(64), stamp]);
  await evidence('E1');
  await assert.rejects(evidence('E0'), e => e.code === '23514');
  await assert.rejects(evidence('E1', 'other'), e => e.code === '23505'); // labels are unique per evaluation
  const factId = randomUUID();
  await query(db, `INSERT INTO facts VALUES ($1, $2, 'agent.business_analyst', 'Approval needs another person.', 'REQUIREMENT', 0.9, $3)`, [factId, evaluationId, stamp]);
  await assert.rejects(query(db, `INSERT INTO facts VALUES ($1, $2, 'agent.business_analyst', 's', 'REQUIREMENT', 1.5, $3)`, [randomUUID(), evaluationId, stamp]), e => e.code === '22003' || e.code === '23514');
  const candidate = async (status = 'PROPOSED') => { const id = randomUUID(); await query(db, `INSERT INTO obligation_candidates (id, evaluation_id, title, statement, category, suggested_severity,
    verification_intent, acceptance_criteria, fact_ids, confidence, status, created_at) VALUES ($1, $2, 'T', 'S', 'SECURITY', 'HIGH', 'V', $3, $4, 0.8, $5, $6)`,
    [id, evaluationId, ['Refused'], [factId], status, stamp]); return id; };
  const a = await candidate();
  await assert.rejects(candidate('PUBLISHED'), e => e.code === '23514');              // published needs its obligation
  await assert.rejects(query(db, "UPDATE obligation_candidates SET statement = 'changed' WHERE id = $1", [a]), /CANDIDATE_CONTENT_IS_FIXED/);
  await assert.rejects(query(db, "UPDATE obligation_candidates SET status = 'DROPPED' WHERE id = $1", [a]), e => e.code === '23514'); // a reason is required
  await query(db, "UPDATE obligation_candidates SET status = 'DROPPED', drop_reason = 'Quote not in source.' WHERE id = $1", [a]);
  await assert.rejects(query(db, "UPDATE obligation_candidates SET status = 'PROPOSED', drop_reason = NULL WHERE id = $1", [a]), /CANDIDATE_IS_FINAL/);
  await assert.rejects(query(db, `INSERT INTO obligation_candidates (id, evaluation_id, title, statement, category, suggested_severity, verification_intent, acceptance_criteria,
    fact_ids, confidence, status, created_at) VALUES ($1, $2, 'T', 'S', 'C', 'URGENT', 'V', $3, $4, 0.5, 'PROPOSED', $5)`, [randomUUID(), evaluationId, ['x'], [factId], stamp]), e => e.code === '23514');
});
