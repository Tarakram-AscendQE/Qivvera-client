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

const ADDON_TABLES = ['ai_processing_consents', 'application_integrations', 'application_roles', 'application_start_steps', 'change_details', 'change_jira_imports',
  'coverage_checks', 'coverage_items', 'evaluation_events', 'evaluation_migrations', 'evaluation_steps', 'evaluations', 'evidence_items', 'fact_citations', 'facts', 'frozen_obligation_sets', 'frozen_set_items',
  'index_cursors', 'index_runs', 'jira_import_previews', 'notifications', 'obligation_candidates', 'obligation_details', 'obligation_facts',
  'policy_mapping_decisions', 'policy_mapping_items', 'policy_mapping_policies', 'policy_mapping_proposals', 'policy_mapping_rounds', 'rag_api_endpoints', 'rag_jira_bugs', 'rag_jira_incidents',
  'rag_jira_stories', 'rag_scopes', 'rag_xray_tests', 'speculated_obligations', 'start_steps_proposals', 'store_bindings', 'suggested_policies', 'test_conflict_answers', 'test_conflict_checks', 'test_conflicts', 'tool_calls', 'validation_flags',
  'verification_evidence', 'verification_plan_approvals', 'verification_plan_findings', 'verification_plans', 'verification_results', 'verification_runs'];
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
  assert.deepEqual(ledger.map(r => [Number(r.version), r.checksum]), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18].map(v => [v, evaluationChecksums[v]]));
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

/** An application, a change, a consent and one ANALYSING evaluation with one fact: what a speculation hangs on. */
async function seedEvaluation(db) {
  const { applicationId } = await seedApplicationAndUser(db);
  const changeId = randomUUID(), revisionId = randomUUID(), consentId = randomUUID(), evaluationId = randomUUID(), factId = randomUUID(), stamp = now();
  await query(db, `INSERT INTO changes (id, application_id, title, intent, source_revision, producer, created_at) VALUES ($1, $2, 'C', '', '', 'UNSPECIFIED', $3)`, [changeId, applicationId, stamp]);
  await query(db, `INSERT INTO change_revisions (id, change_id, revision_number, parent_revision_id, source_revision, intent, producer, reason, created_by, created_at)
    VALUES ($1, $2, 1, NULL, $3, '', 'UNSPECIFIED', 'r', 'a@example.test', $4)`, [revisionId, changeId, 'a'.repeat(40), stamp]);
  await query(db, `INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at) VALUES ($1, $2, 'AGENTS', 'openrouter', 'm', 'a@example.test', $3)`, [consentId, applicationId, stamp]);
  await query(db, `INSERT INTO evaluations (id, application_id, change_id, revision_id, repository_id, repository, pull_number, pr_title, pr_url, head_sha, base_sha, status,
    llm_model, embedding_model, ai_consent_id, requested_by, request_key, created_at, updated_at) VALUES ($1, $2, $3, $4, 1, 'acme/app', 6, 't', 'https://github.com/acme/app/pull/6',
    $5, $6, 'ANALYSING', 'm', 'e', $7, 'a@example.test', $8, $9, $9)`, [evaluationId, applicationId, changeId, revisionId, 'a'.repeat(40), 'b'.repeat(40), consentId, randomUUID().replaceAll('-', ''), stamp]);
  await query(db, `INSERT INTO facts VALUES ($1, $2, 'agent.business_analyst', 'Approval needs another person.', 'REQUIREMENT', 0.9, $3)`, [factId, evaluationId, stamp]);
  const obligation = async () => { const id = randomUUID(); await query(db, `INSERT INTO obligations (id, change_id, statement, source_reference, criticality, version, created_at, updated_at)
    VALUES ($1, $2, 'S', 'qivvera-speculation:x', 'MEDIUM', 1, $3, $3)`, [id, changeId, stamp]); return id; };
  return { applicationId, changeId, evaluationId, factId, obligation };
}

const SPECULATION_COLUMNS = ['id', 'evaluation_id', 'title', 'statement', 'category', 'suggested_severity', 'verification_intent', 'acceptance_criteria', 'affected_components',
  'affected_apis', 'proposer_reasoning', 'to_confirm', 'basis_fact_ids', 'critic_reason', 'critic_concern', 'critic_checked', 'status', 'dropped_by', 'drop_reason',
  'decided_by', 'decided_at', 'note', 'obligation_id', 'created_at'];
/** A kept (PROPOSED) idea by default; `over` replaces any column. Inserts it and returns its id. */
const speculationRow = (evaluationId, factId, over = {}) => ({
  id: randomUUID(), evaluation_id: evaluationId, title: 'Approval links expire', statement: 'An approval link stops working after 24 hours.', category: 'SECURITY',
  suggested_severity: 'LOW', verification_intent: 'Open an approval link after 25 hours; expect a refusal.', acceptance_criteria: ['The link is refused after 24 hours'],
  affected_components: [], affected_apis: [], proposer_reasoning: 'Changes that add approval links usually need a lifetime for them.',
  to_confirm: 'A policy that sets how long an approval link lives.', basis_fact_ids: [factId],
  critic_reason: 'Plausible here: the change adds links, and nothing says how long they last.', critic_concern: '',
  critic_checked: 'Searched the policies and tickets for link lifetimes and found none.', status: 'PROPOSED', dropped_by: null, drop_reason: null,
  decided_by: null, decided_at: null, note: null, obligation_id: null, created_at: now(), ...over });
const insertSpeculation = (db, row) => query(db, `INSERT INTO speculated_obligations (${SPECULATION_COLUMNS.join(', ')})
  VALUES (${SPECULATION_COLUMNS.map((_, i) => '$' + (i + 1)).join(', ')})`, SPECULATION_COLUMNS.map(c => row[c]));

test('POSTGRES evaluation / v8: a speculated obligation keeps the Critic\'s words, has lengths and states that match, and has no confidence number', async t => {
  const { db } = await migratedTenant(t);
  const { evaluationId, factId, obligation } = await seedEvaluation(db);
  const row = over => speculationRow(evaluationId, factId, over);
  const refused = async (over, label) => assert.rejects(insertSpeculation(db, row(over)), e => e.code === '23514', label);
  const columns = (await query(db, "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'speculated_obligations'")).rows.map(r => r.column_name);
  assert.deepEqual([...columns].sort(), [...SPECULATION_COLUMNS].sort());
  assert.equal(columns.includes('confidence'), false, 'a self-reported number beside a speculation would be read as evidence strength');

  await insertSpeculation(db, row());                                                         // a kept idea
  await insertSpeculation(db, row({ critic_concern: 'The 24 hours is a guess.' }));
  // Lengths, as the spec states them.
  await refused({ title: '' }, 'title 1'); await refused({ title: 'T'.repeat(301) }, 'title 300');
  await refused({ statement: '' }, 'statement 1'); await refused({ statement: 'S'.repeat(4001) }, 'statement 4000');
  await refused({ category: 'C'.repeat(101) }, 'category 100'); await refused({ suggested_severity: 'URGENT' }, 'severity');
  await refused({ verification_intent: '' }, 'intent 1'); await refused({ verification_intent: 'V'.repeat(2001) }, 'intent 2000');
  await refused({ acceptance_criteria: [] }, 'criteria 1'); await refused({ acceptance_criteria: Array.from({ length: 21 }, (_, i) => 'c' + i) }, 'criteria 20');
  await refused({ proposer_reasoning: '' }, 'reasoning 1'); await refused({ proposer_reasoning: 'R'.repeat(1001) }, 'reasoning 1000');
  await refused({ to_confirm: '' }, 'to confirm 1'); await refused({ to_confirm: 'T'.repeat(1001) }, 'to confirm 1000');
  await refused({ critic_reason: '' }, 'critic reason 1'); await refused({ critic_reason: 'R'.repeat(1501) }, 'critic reason 1500');
  await refused({ critic_concern: 'C'.repeat(801) }, 'critic concern 800'); await refused({ critic_checked: '' }, 'critic checked 1'); await refused({ critic_checked: 'C'.repeat(801) }, 'critic checked 800');
  await insertSpeculation(db, row({ title: 'T'.repeat(300), proposer_reasoning: 'R'.repeat(1000), critic_reason: 'R'.repeat(1500), critic_concern: 'C'.repeat(800), critic_checked: 'C'.repeat(800) })); // the limits themselves are allowed
  await assert.rejects(insertSpeculation(db, row({ evaluation_id: randomUUID() })), e => e.code === '23503', 'no such evaluation');
  // A kept idea always carries what the Critic said and what it checked.
  await refused({ critic_reason: null }, 'PROPOSED without the reason'); await refused({ critic_checked: null }, 'PROPOSED without what was checked');
  // Dropped: a reason and who dropped it, together or not at all; a duplicate dropped by code never reached the Critic.
  await refused({ status: 'DROPPED' }, 'DROPPED needs a reason'); await refused({ drop_reason: 'Already proposed.' }, 'a reason only on DROPPED');
  await refused({ status: 'DROPPED', drop_reason: 'Already proposed.' }, 'a reason needs who dropped it'); await refused({ status: 'DROPPED', dropped_by: 'CODE' }, 'who needs a reason');
  await refused({ status: 'DROPPED', dropped_by: 'USER', drop_reason: 'x' }, 'only CODE or CRITIC');
  await insertSpeculation(db, row({ status: 'DROPPED', dropped_by: 'CODE', drop_reason: 'The same statement is already a proposed obligation.', critic_reason: null, critic_checked: null }));
  await refused({ status: 'DROPPED', dropped_by: 'CRITIC', drop_reason: 'Nothing supports it.', critic_reason: null, critic_checked: null }, 'a Critic drop keeps the Critic\'s words');
  await insertSpeculation(db, row({ status: 'DROPPED', dropped_by: 'CRITIC', drop_reason: 'Nothing supports it.', critic_reason: 'Nothing supports it.' }));
  // Decided: who, when and why, with the obligation only for a submit.
  const made = await obligation();
  const decided = { decided_by: 'author@example.test', decided_at: now(), note: 'Worth the Policy Authority\'s time.' };
  await refused({ status: 'SUBMITTED', ...decided }, 'SUBMITTED needs its obligation');
  await refused({ status: 'SUBMITTED', obligation_id: made, ...decided, decided_by: null }, 'SUBMITTED needs who');
  await refused({ status: 'SUBMITTED', obligation_id: made, ...decided, decided_at: null }, 'SUBMITTED needs when');
  await refused({ status: 'SUBMITTED', obligation_id: made, ...decided, note: null }, 'SUBMITTED needs the note');
  await refused({ status: 'SUBMITTED', obligation_id: made, ...decided, note: 'too short' }, 'the note has at least 10 characters');
  await refused({ status: 'SUBMITTED', obligation_id: made, ...decided, note: 'N'.repeat(2001) }, 'the note has at most 2000');
  await refused({ status: 'DISMISSED', ...decided, obligation_id: made }, 'DISMISSED has no obligation');
  await refused({ status: 'DISMISSED', decided_by: decided.decided_by }, 'DISMISSED needs when and why');
  await refused({ decided_by: 'author@example.test' }, 'a decision on a row that is still PROPOSED');
  await assert.rejects(insertSpeculation(db, row({ status: 'SUBMITTED', obligation_id: randomUUID(), ...decided })), e => e.code === '23503', 'no such obligation');
  await insertSpeculation(db, row({ status: 'SUBMITTED', obligation_id: made, ...decided }));
  await assert.rejects(insertSpeculation(db, row({ status: 'SUBMITTED', obligation_id: made, ...decided })), e => e.code === '23505', 'one speculation per obligation');
  await insertSpeculation(db, row({ status: 'DISMISSED', ...decided, note: 'Not relevant to this change.' }));
});

test('POSTGRES evaluation / v8: a kept idea is fixed and may only be submitted or dismissed; every final row stays as it was written', async t => {
  const { db } = await migratedTenant(t);
  const { evaluationId, factId, obligation } = await seedEvaluation(db);
  const fresh = async over => { const r = speculationRow(evaluationId, factId, over); await insertSpeculation(db, r); return r.id; };
  const update = (id, set) => query(db, `UPDATE speculated_obligations SET ${set} WHERE id = $1`, [id]);
  const decision = `decided_by = 'author@example.test', decided_at = '${now()}', note = 'Worth the Policy Authority''s time.'`;

  // Content and the Critic's verdict never change, in any state.
  const kept = await fresh();
  for (const set of ["title = 'Other'", "statement = 'Other'", "category = 'OTHER'", "suggested_severity = 'CRITICAL'", "verification_intent = 'Other'", "acceptance_criteria = ARRAY['x']",
    "affected_components = ARRAY['x']", "affected_apis = ARRAY['x']", "proposer_reasoning = 'Other'", "to_confirm = 'Other'", "basis_fact_ids = ARRAY[]::text[]",
    "critic_reason = 'The Critic never said this.'", "critic_concern = 'Other'", "critic_checked = 'Other'", "created_at = '2030-01-01T00:00:00.000Z'", `evaluation_id = '${randomUUID()}'`, `id = '${randomUUID()}'`])
    await assert.rejects(update(kept, set), /SPECULATION_CONTENT_IS_FIXED/, set);
  await assert.rejects(update(kept, "status = 'DROPPED'"), /SPECULATION_CANNOT_BE_DROPPED_LATER/, 'a kept idea is never dropped afterwards');
  await assert.rejects(update(kept, "status = 'DROPPED', dropped_by = 'CODE', drop_reason = 'Dropped later.'"), /SPECULATION_CONTENT_IS_FIXED/, 'nor by adding a drop reason: who dropped it and why are fixed at the save');
  await assert.rejects(update(kept, `status = 'SUBMITTED', ${decision}`), e => e.code === '23514', 'a submit also needs its obligation (the table rules still apply)');

  // PROPOSED moves to SUBMITTED (with its obligation and the decision) or DISMISSED, and nowhere else.
  await update(kept, `status = 'SUBMITTED', obligation_id = '${await obligation()}', ${decision}`);
  const dismissed = await fresh();
  await update(dismissed, `status = 'DISMISSED', ${decision}`);
  const dropped = await fresh({ status: 'DROPPED', dropped_by: 'CODE', drop_reason: 'The same statement is already a proposed obligation.', critic_reason: null, critic_checked: null });
  // Final rows: SUBMITTED, DISMISSED and DROPPED cannot change at all, not even to the same values or by the owner.
  for (const id of [kept, dismissed, dropped]) {
    await assert.rejects(update(id, "note = 'Changed afterwards.'"), /SPECULATION_IS_FINAL/);
    await assert.rejects(update(id, "status = 'PROPOSED'"), /SPECULATION_IS_FINAL/);
    await assert.rejects(update(id, "status = 'SUBMITTED'"), /SPECULATION_IS_FINAL/);
    await assert.rejects(update(id, "title = 'Other'"), /SPECULATION_IS_FINAL/);
  }
  const stored = (await query(db, 'SELECT id, status, note FROM speculated_obligations ORDER BY id')).rows;
  assert.deepEqual(stored.map(r => r.status).sort(), ['DISMISSED', 'DROPPED', 'SUBMITTED']);
});

test('POSTGRES evaluation / v8: an obligation can be marked SPECULATED (no candidate); GENERATED still needs its candidate and MANUAL is unchanged', async t => {
  const { db } = await migratedTenant(t);
  const { evaluationId, obligation } = await seedEvaluation(db);
  const details = async (origin, candidate = null) => query(db, `INSERT INTO obligation_details (obligation_id, evaluation_id, title, category, suggested_severity, verification_intent,
    acceptance_criteria, origin, candidate_id, created_at) VALUES ($1, $2, 'T', 'SECURITY', 'LOW', 'V', $3, $4, $5, $6)`, [await obligation(), evaluationId, ['c'], origin, candidate, now()]);
  await details('SPECULATED');
  await details('MANUAL');
  await assert.rejects(details('GENERATED'), e => e.code === '23514', 'a generated obligation names its candidate');
  await assert.rejects(details('SPECULATED', randomUUID()), e => e.code === '23514', 'a speculated one has no candidate');
  await assert.rejects(details('MANUAL', randomUUID()), e => e.code === '23514');
  await assert.rejects(details('AGENT'), e => e.code === '23514', 'the list is closed');
  await assert.rejects(details('speculated'), e => e.code === '23514', 'exact, never case-folded');
});

test('POSTGRES evaluation / v8 upgrades a version-7 database, keeps what was there, and a second run changes nothing', async t => {
  const { db } = await migratedTenant(t);
  const { evaluationId, obligation } = await seedEvaluation(db);
  const details = async origin => query(db, `INSERT INTO obligation_details (obligation_id, evaluation_id, title, category, suggested_severity, verification_intent,
    acceptance_criteria, origin, candidate_id, created_at) VALUES ($1, $2, 'T', 'SECURITY', 'LOW', 'V', $3, $4, NULL, $5)`, [await obligation(), evaluationId, ['c'], origin, now()]);
  await details('MANUAL');
  // Put the database back to what version 7 left: no speculation table, the narrow origin list, no version 8 in the ledger.
  await query(db, 'DROP TABLE speculated_obligations');
  await query(db, 'DROP FUNCTION speculated_obligation_keep()');
  const originConstraints = async () => (await query(db, `SELECT c.conname FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = 'obligation_details'::regclass AND c.contype = 'c' AND array_length(c.conkey, 1) = 1 AND a.attname = 'origin'`)).rows.map(r => r.conname);
  for (const name of await originConstraints()) await query(db, `ALTER TABLE obligation_details DROP CONSTRAINT "${name}"`);
  await query(db, "ALTER TABLE obligation_details ADD CONSTRAINT obligation_details_origin_check CHECK (origin IN ('GENERATED','MANUAL'))");
  await assert.rejects(details('SPECULATED'), e => e.code === '23514');
  await query(db, 'DELETE FROM evaluation_migrations WHERE version = 8');
  await assert.rejects(requireEvaluation(db), /EVALUATION_MIGRATION_REQUIRED/);

  await migrateEvaluation(db);
  await requireEvaluation(db);
  assert.equal((await originConstraints()).length, 1, 'exactly one constraint on origin, never a second copy');
  await details('SPECULATED');
  assert.equal((await query(db, "SELECT count(*)::int AS n FROM obligation_details WHERE origin = 'MANUAL'")).rows[0].n, 1, 'the row written before the upgrade is still there');
  assert.equal((await query(db, 'SELECT count(*)::int AS n FROM speculated_obligations')).rows[0].n, 0);
  await migrateEvaluation(db);
  assert.equal((await originConstraints()).length, 1);
  assert.deepEqual((await query(db, 'SELECT version FROM evaluation_migrations ORDER BY version')).rows.map(r => Number(r.version)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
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
      frozen_set_items: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      speculated_obligations: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      policy_mapping_rounds: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      policy_mapping_policies: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      policy_mapping_proposals: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      policy_mapping_decisions: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      policy_mapping_items: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      suggested_policies: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      coverage_checks: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      coverage_items: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      verification_plans: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      verification_plan_approvals: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      verification_plan_findings: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      verification_runs: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      verification_evidence: { SELECT: true, INSERT: false, UPDATE: false, DELETE: false },
      verification_results: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      test_conflict_checks: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      test_conflicts: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      test_conflict_answers: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      application_start_steps: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false },
      start_steps_proposals: { SELECT: true, INSERT: true, UPDATE: false, DELETE: false }
    };
    // A run that the execution worker holds: its lease, images and log belong to the worker's own login (execution-permissions.sql).
    for (const col of ['worker_id', 'claimed_at', 'lease_hash', 'lease_until', 'images', 'log', 'runner', 'start_steps_id', 'github_run_id'])
      assert.equal(await column('verification_runs', col, 'UPDATE'), false, col);
    // A policy-mapping round: only its progress may be recorded. Its identity, the set it verifies and the request stay fixed.
    for (const col of ['status', 'policies_commit', 'model', 'note', 'failure_code', 'failure_message', 'submitted_by', 'submitted_at', 'submit_request_key', 'finished_at'])
      assert.equal(await column('policy_mapping_rounds', col, 'UPDATE'), true, col);
    for (const col of ['id', 'frozen_set_id', 'frozen_set_digest', 'round', 'policies_repository', 'policies_ref', 'request_key', 'ai_consent_id', 'started_by', 'started_at'])
      assert.equal(await column('policy_mapping_rounds', col, 'UPDATE'), false, col);
    for (const name of ['policy_mapping_policies', 'policy_mapping_proposals', 'policy_mapping_decisions', 'policy_mapping_items', 'suggested_policies'])
      for (const col of (await client.query('SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2', [TEST_SCHEMA, name])).rows.map(r => r.column_name))
        assert.equal(await column(name, col, 'UPDATE'), false, `${name}.${col}`);
    // A coverage check: only its end may be recorded; its items never change.
    for (const col of ['status', 'automation_commit', 'automation_tests', 'model', 'note', 'failure_code', 'failure_message', 'finished_at', 'test_list'])
      assert.equal(await column('coverage_checks', col, 'UPDATE'), true, col);
    for (const col of ['id', 'frozen_set_id', 'mapping_round_id', 'number', 'trial', 'automation_repository', 'case_note', 'case_total', 'request_key', 'ai_consent_id', 'started_by', 'started_at'])
      assert.equal(await column('coverage_checks', col, 'UPDATE'), false, col);
    for (const col of ['script_status', 'case_status', 'matches']) assert.equal(await column('coverage_items', col, 'UPDATE'), false, col);
    // A proposal of the Execution Agent: only its end may be recorded.
    for (const col of ['status', 'steps', 'explanation', 'sources', 'unsure', 'automation_commit', 'failure_code', 'failure_message', 'finished_at']) assert.equal(await column('start_steps_proposals', col, 'UPDATE'), true, col);
    for (const col of ['application_id', 'frozen_set_id', 'after_run_id', 'head_sha', 'request_key', 'ai_consent_id', 'asked_by', 'asked_at']) assert.equal(await column('start_steps_proposals', col, 'UPDATE'), false, col);
    // A conflict check: only its end may be recorded; the conflict and its answers never change.
    for (const col of ['status', 'found', 'failure_code', 'failure_message', 'finished_at']) assert.equal(await column('test_conflict_checks', col, 'UPDATE'), true, col);
    for (const col of ['frozen_set_id', 'obligation_id', 'result_id', 'run_id', 'automation_commit', 'test_path', 'test_line', 'ai_consent_id', 'asked_by'])
      assert.equal(await column('test_conflict_checks', col, 'UPDATE'), false, col);
    for (const [name, col] of [['test_conflicts', 'test_quote'], ['test_conflict_answers', 'answer'], ['test_conflict_answers', 'answered_by']]) assert.equal(await column(name, col, 'UPDATE'), false, col);
    // A speculation is written once (kept or dropped); only the Author's decision on a kept one may be recorded afterwards.
    for (const col of ['status', 'obligation_id', 'decided_by', 'decided_at', 'note']) assert.equal(await column('speculated_obligations', col, 'UPDATE'), true, col);
    for (const col of ['id', 'evaluation_id', 'title', 'statement', 'category', 'suggested_severity', 'verification_intent', 'acceptance_criteria', 'affected_components',
      'affected_apis', 'proposer_reasoning', 'to_confirm', 'basis_fact_ids', 'critic_reason', 'critic_concern', 'critic_checked', 'dropped_by', 'drop_reason', 'created_at'])
      assert.equal(await column('speculated_obligations', col, 'UPDATE'), false, col);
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

test('POSTGRES evaluation / v9: the changed items an obligation names default to none, are limited, and a saved candidate\'s list is fixed', async t => {
  const { db } = await migratedTenant(t);
  const { evaluationId, factId, obligation } = await seedEvaluation(db);
  const candidate = async covers => {
    const id = randomUUID();
    await query(db, `INSERT INTO obligation_candidates (id, evaluation_id, title, statement, category, suggested_severity, verification_intent, acceptance_criteria,
      fact_ids, confidence, status, created_at${covers ? ', covers' : ''}) VALUES ($1, $2, 'T', 'S', 'SECURITY', 'HIGH', 'V', $3, $4, 0.8, 'PROPOSED', $5${covers ? ', $6' : ''})`,
    [id, evaluationId, ['Refused'], [factId], now(), ...(covers ? [covers] : [])]);
    return id;
  };
  const covers = async (table, column, id) => (await query(db, `SELECT covers FROM ${table} WHERE ${column} = $1`, [id])).rows[0].covers;
  const plain = await candidate(), named = await candidate(['POST /api/approve', 'approvals']);
  assert.deepEqual(await covers('obligation_candidates', 'id', plain), [], 'a candidate that names nothing holds the empty list');
  assert.deepEqual(await covers('obligation_candidates', 'id', named), ['POST /api/approve', 'approvals']);
  await candidate(Array.from({ length: 30 }, (_, i) => `n${i}`));
  await assert.rejects(candidate(Array.from({ length: 31 }, (_, i) => `n${i}`)), e => e.code === '23514', 'at most 30 names');
  await assert.rejects(query(db, "UPDATE obligation_candidates SET covers = ARRAY['other'] WHERE id = $1", [named]), /CANDIDATE_CONTENT_IS_FIXED/);
  await assert.rejects(query(db, "UPDATE obligation_candidates SET covers = ARRAY['late'] WHERE id = $1", [plain]), /CANDIDATE_CONTENT_IS_FIXED/, 'nor can an empty list be filled in later');
  await assert.rejects(query(db, 'UPDATE obligation_candidates SET covers = NULL WHERE id = $1', [named]), e => e.code === '23502', 'never missing');
  // The same on the obligation: the default is none, and the limit holds.
  const detail = async (id, names) => query(db, `INSERT INTO obligation_details (obligation_id, evaluation_id, title, category, suggested_severity, verification_intent, acceptance_criteria,
    origin, candidate_id, created_at${names ? ', covers' : ''}) VALUES ($1, $2, 'T', 'SECURITY', 'LOW', 'V', $3, 'MANUAL', NULL, $4${names ? ', $5' : ''})`,
  [id, evaluationId, ['c'], now(), ...(names ? [names] : [])]);
  const first = await obligation(), second = await obligation(), third = await obligation();
  await detail(first); await detail(second, ['approvals']);
  assert.deepEqual([await covers('obligation_details', 'obligation_id', first), await covers('obligation_details', 'obligation_id', second)], [[], ['approvals']]);
  await assert.rejects(detail(third, Array.from({ length: 31 }, (_, i) => `n${i}`)), e => e.code === '23514');
});

test('POSTGRES evaluation / v9 upgrades a version-8 database, keeps what was there, and a second run changes nothing', async t => {
  const { db } = await migratedTenant(t);
  const { evaluationId, factId, obligation } = await seedEvaluation(db);
  // Put the database back to what version 8 left: no covers columns, the version-5 trigger function, no version 9 in the ledger.
  await query(db, 'ALTER TABLE obligation_candidates DROP COLUMN covers');
  await query(db, 'ALTER TABLE obligation_details DROP COLUMN covers');
  await query(db, readFileSync(new URL('../server/evaluation/schema-v5.sql', import.meta.url), 'utf8').match(/CREATE OR REPLACE FUNCTION obligation_candidate_keep\(\)[\s\S]*?END \$\$;/)[0]);
  const candidateId = randomUUID();
  await query(db, `INSERT INTO obligation_candidates (id, evaluation_id, title, statement, category, suggested_severity, verification_intent, acceptance_criteria, fact_ids, confidence,
    status, created_at) VALUES ($1, $2, 'T', 'S', 'SECURITY', 'HIGH', 'V', $3, $4, 0.8, 'PROPOSED', $5)`, [candidateId, evaluationId, ['Refused'], [factId], now()]);
  const obligationId = await obligation();
  await query(db, `INSERT INTO obligation_details (obligation_id, evaluation_id, title, category, suggested_severity, verification_intent, acceptance_criteria, origin, candidate_id, created_at)
    VALUES ($1, $2, 'T', 'SECURITY', 'LOW', 'V', $3, 'MANUAL', NULL, $4)`, [obligationId, evaluationId, ['c'], now()]);
  await query(db, 'DELETE FROM evaluation_migrations WHERE version = 9');
  await assert.rejects(requireEvaluation(db), /EVALUATION_MIGRATION_REQUIRED/);

  await migrateEvaluation(db);
  await requireEvaluation(db);
  const names = async () => [(await query(db, 'SELECT covers FROM obligation_candidates WHERE id = $1', [candidateId])).rows[0].covers,
    (await query(db, 'SELECT covers FROM obligation_details WHERE obligation_id = $1', [obligationId])).rows[0].covers];
  assert.deepEqual(await names(), [[], []], 'rows written before the upgrade are still there and name nothing');
  await assert.rejects(query(db, "UPDATE obligation_candidates SET covers = ARRAY['late'] WHERE id = $1", [candidateId]), /CANDIDATE_CONTENT_IS_FIXED/, 'the trigger function is the new one');
  await migrateEvaluation(db);
  assert.deepEqual(await names(), [[], []]);
  assert.deepEqual((await query(db, 'SELECT version FROM evaluation_migrations ORDER BY version')).rows.map(r => Number(r.version)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
});

test('POSTGRES evaluation / v10 upgrades a version-9 database: the one open evaluation becomes the active one, and a second run changes nothing', async t => {
  const { db } = await migratedTenant(t);
  const { evaluationId } = await seedEvaluation(db);
  // Put the database back to what version 9 left: no is_active column, the one-open-per-change index, no version 10 in the ledger.
  await query(db, 'DROP INDEX evaluations_one_active_per_change');
  await query(db, 'DROP INDEX evaluations_one_running_per_change');
  await query(db, 'ALTER TABLE evaluations DROP COLUMN is_active');
  await query(db, "CREATE UNIQUE INDEX evaluations_one_open_per_change ON evaluations (change_id) WHERE status NOT IN ('FROZEN','CANCELLED','SUPERSEDED')");
  await query(db, 'DELETE FROM evaluation_migrations WHERE version = 10');
  await assert.rejects(requireEvaluation(db), /EVALUATION_MIGRATION_REQUIRED/);

  await migrateEvaluation(db);
  await requireEvaluation(db);
  assert.equal((await query(db, 'SELECT is_active FROM evaluations WHERE id = $1', [evaluationId])).rows[0].is_active, true);
  const indexes = async () => (await query(db, "SELECT indexname FROM pg_indexes WHERE tablename = 'evaluations' AND indexname LIKE 'evaluations_one_%' ORDER BY indexname")).rows.map(r => r.indexname);
  assert.deepEqual(await indexes(), ['evaluations_one_active_per_change', 'evaluations_one_running_per_change']);
  await migrateEvaluation(db);
  assert.deepEqual(await indexes(), ['evaluations_one_active_per_change', 'evaluations_one_running_per_change']);
});
