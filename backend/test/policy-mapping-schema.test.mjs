/**
 * Policy mapping, evaluation add-on version 11 (spec/verification-workflow/SPEC-policy-mapping.md, "Data").
 * What the database itself guarantees, whatever the code above it does:
 *   - a round starts RUNNING and moves forward only: RUNNING -> AWAITING_AUTHOR -> PASSED | STOPPED, or RUNNING -> FAILED;
 *   - its identity is fixed, its commit is written once, a round that has ended never changes, and nothing is deleted;
 *   - one open round per frozen set, a request key used once per set;
 *   - every other row is written once, only while its round is open and only at its step, and a link is always one of the
 *     round's pinned policy obligations, at the round's commit.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../server/workflow-store.mjs';
import { migrateTenantSchema } from '../server/tenancy/tenant-schema.mjs';
import { migrateEvaluation, requireEvaluation, evaluationChecksums } from '../server/evaluation/migration.mjs';
import { testDatabase } from './postgres-test-database.mjs';

const now = () => new Date().toISOString();
const C1 = 'c'.repeat(40), C2 = 'd'.repeat(40), BLOB = 'b'.repeat(40);
const DIGEST = 'sha256:' + 'e'.repeat(64);
const AUTHOR = 'author@example.test';
let CONSENT = null;   // the AI confirmation every seeded round carries unless a test says otherwise (set by seedFrozenSet)
const query = (db, sql, params = []) => db.transaction(c => c.query(sql, params));
const sqlState = code => e => e.code === code;

async function migratedTenant(t) {
  const db = await openDatabase(await testDatabase());
  t.after(() => db.close());
  await migrateTenantSchema(db);
  return db;
}

/** An application, a frozen evaluation with two accepted obligations, and its frozen set. */
async function seedFrozenSet(db) {
  const applicationId = randomUUID(), userId = randomUUID(), changeId = randomUUID(), revisionId = randomUUID(), consentId = randomUUID();
  const evaluationId = randomUUID(), stamp = now();
  await query(db, `INSERT INTO applications (id, name, normalized_name, description, repository_url, created_at) VALUES ($1, 'VendorPay', $2, '', '', $3)`,
    [applicationId, 'vendorpay-' + applicationId, stamp]);
  await query(db, `INSERT INTO workspace_users (id, email, password_hash, status, created_by, created_at, updated_at, password_changed_at)
    VALUES ($1, $2, 'scrypt:a:b', 'ACTIVE', 'operator@example.test', $3, $3, $3)`, [userId, `author-${userId}@example.test`, stamp]);
  await query(db, `INSERT INTO changes (id, application_id, title, intent, source_revision, producer, created_at) VALUES ($1, $2, 'C', '', '', 'UNSPECIFIED', $3)`, [changeId, applicationId, stamp]);
  await query(db, `INSERT INTO change_revisions (id, change_id, revision_number, parent_revision_id, source_revision, intent, producer, reason, created_by, created_at)
    VALUES ($1, $2, 1, NULL, $3, '', 'UNSPECIFIED', 'r', 'a@example.test', $4)`, [revisionId, changeId, 'a'.repeat(40), stamp]);
  await query(db, `INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at) VALUES ($1, $2, 'AGENTS', 'openrouter', 'm', 'a@example.test', $3)`,
    [consentId, applicationId, stamp]);
  CONSENT = consentId;
  await query(db, `INSERT INTO evaluations (id, application_id, change_id, revision_id, repository_id, repository, pull_number, pr_title, pr_url, head_sha, base_sha, status,
    llm_model, embedding_model, ai_consent_id, requested_by, request_key, created_at, updated_at) VALUES ($1, $2, $3, $4, 1, 'acme/vendorpay-app', 7, 't', 'https://github.com/acme/vendorpay-app/pull/7',
    $5, $6, 'ANALYSING', 'm', 'e', $7, 'a@example.test', $8, $9, $9)`, [evaluationId, applicationId, changeId, revisionId, 'a'.repeat(40), 'f'.repeat(40), consentId, randomUUID().replaceAll('-', ''), stamp]);
  const obligations = [];
  for (const statement of ['The requester of a bank account change cannot approve it.', 'Screens show only the last four account digits.']) {
    const id = randomUUID();
    await query(db, `INSERT INTO obligations (id, change_id, statement, source_reference, criticality, version, created_at, updated_at)
      VALUES ($1, $2, $3, 'qivvera-evaluation:x', 'HIGH', 1, $4, $4)`, [id, changeId, statement, stamp]);
    obligations.push(id);
  }
  const frozenSet = async () => {
    const setId = randomUUID();
    const version = Number((await query(db, 'SELECT count(*)::int AS n FROM frozen_obligation_sets WHERE evaluation_id = $1', [evaluationId])).rows[0].n) + 1;
    await query(db, `INSERT INTO frozen_obligation_sets (id, evaluation_id, version, change_id, revision_id, head_sha, index_versions, body, digest, approved_by, rationale, approved_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, '{}', $8, 'authority@example.test', 'All reviewed and decided.', $9)`,
      [setId, evaluationId, version, changeId, revisionId, 'a'.repeat(40), JSON.stringify({ POLICY_GRAPH: { status: 'SUCCEEDED', version: C1 } }), DIGEST, stamp]);
    for (const id of obligations) await query(db, `INSERT INTO frozen_set_items VALUES ($1, $2, 1, 'ACCEPTED', 'authority@example.test', $3)`, [setId, id, stamp]);
    return setId;
  };
  return { applicationId, userId, obligations, setId: await frozenSet(), frozenSet };
}

const ROUND_COLUMNS = ['id', 'frozen_set_id', 'frozen_set_digest', 'round', 'policies_repository', 'policies_ref', 'policies_commit', 'status', 'model', 'note',
  'failure_code', 'failure_message', 'request_key', 'ai_consent_id', 'started_by', 'started_at', 'submitted_by', 'submitted_at', 'submit_request_key', 'finished_at'];
/** Round 1 by default (read at the frozen set's commit), RUNNING. `over` replaces any column. Returns the row. */
async function insertRound(db, setId, over = {}) {
  const round = over.round ?? 1;
  const row = { id: randomUUID(), frozen_set_id: setId, frozen_set_digest: DIGEST, round, policies_repository: 'acme/vendorpay-policies',
    policies_ref: round === 1 ? 'FROZEN_SET' : 'HEAD', policies_commit: round === 1 ? C1 : null, status: 'RUNNING', model: null, note: null,
    failure_code: null, failure_message: null, request_key: randomUUID().replaceAll('-', ''), ai_consent_id: CONSENT, started_by: AUTHOR, started_at: now(),
    submitted_by: null, submitted_at: null, submit_request_key: null, finished_at: null, ...over };
  await query(db, `INSERT INTO policy_mapping_rounds (${ROUND_COLUMNS.join(', ')}) VALUES (${ROUND_COLUMNS.map((_, i) => '$' + (i + 1)).join(', ')})`,
    ROUND_COLUMNS.map(c => row[c]));
  return row;
}
const update = (db, id, set) => query(db, `UPDATE policy_mapping_rounds SET ${Object.keys(set).map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`,
  [id, ...Object.values(set)]);
const status = async (db, id) => (await query(db, 'SELECT status FROM policy_mapping_rounds WHERE id = $1', [id])).rows[0].status;
// The moves, each with the columns its new status needs, so that only the trigger can be what refuses a wrong one.
const toAwaiting = { status: 'AWAITING_AUTHOR', model: 'anthropic/claude-sonnet-5.5' };
const toFailed = () => ({ status: 'FAILED', failure_code: 'POLICIES_UNREADABLE', failure_message: 'The policies repository could not be read.', finished_at: now() });
const toSubmitted = value => () => ({ status: value, submitted_by: AUTHOR, submitted_at: now(), submit_request_key: 'schemasubmit1', finished_at: now() });
const toPassed = toSubmitted('PASSED'), toStopped = toSubmitted('STOPPED');

test('POLICY MAPPING schema / a round starts RUNNING, moves forward only, and is final once it has ended; no round is ever deleted', async t => {
  const db = await migratedTenant(t);
  const { setId, frozenSet } = await seedFrozenSet(db);
  await assert.rejects(insertRound(db, setId, { ...toAwaiting, request_key: 'awaiting-at-start' }), /POLICY_MAPPING_ROUND_STATUS/, 'a round cannot start past RUNNING');
  await assert.rejects(insertRound(db, setId, { ...toFailed(), request_key: 'failed-at-start' }), /POLICY_MAPPING_ROUND_STATUS/);

  const round = await insertRound(db, setId);
  await assert.rejects(update(db, round.id, toPassed()), /POLICY_MAPPING_ROUND_STATUS/, 'RUNNING cannot skip to PASSED');
  await assert.rejects(update(db, round.id, toStopped()), /POLICY_MAPPING_ROUND_STATUS/, 'RUNNING cannot skip to STOPPED');
  await update(db, round.id, toAwaiting);
  await assert.rejects(update(db, round.id, { status: 'RUNNING', model: null }), /POLICY_MAPPING_ROUND_STATUS/, 'no step back');
  await assert.rejects(update(db, round.id, { ...toFailed(), model: null }), /POLICY_MAPPING_ROUND_STATUS/, 'a round with the Author is submitted, not failed');
  await assert.rejects(update(db, round.id, { model: 'another/model' }), /POLICY_MAPPING_ROUND_CONTENT_IS_FIXED/, 'who proposed the links is written once');
  await update(db, round.id, toPassed());
  assert.equal(await status(db, round.id), 'PASSED');
  for (const set of [toStopped(), { status: 'AWAITING_AUTHOR', submitted_by: null, submitted_at: null, finished_at: null }, { submitted_at: now() }])
    await assert.rejects(update(db, round.id, set), /POLICY_MAPPING_ROUND_IS_FINAL/, JSON.stringify(set));
  for (const [column, value] of [['id', randomUUID()], ['frozen_set_id', await frozenSet()], ['frozen_set_digest', 'sha256:' + '0'.repeat(64)], ['round', 2],
    ['policies_repository', 'acme/other'], ['policies_ref', 'HEAD'], ['request_key', 'another-key'], ['ai_consent_id', null], ['started_by', 'someone@example.test'], ['started_at', now()]])
    await assert.rejects(update(db, round.id, { [column]: value }), /POLICY_MAPPING_ROUND_IDENTITY_IS_FIXED/, column);
  await assert.rejects(query(db, 'DELETE FROM policy_mapping_rounds WHERE id = $1', [round.id]), /POLICY_MAPPING_IS_FINAL/);

  const other = await insertRound(db, await frozenSet());
  await update(db, other.id, toFailed());
  await assert.rejects(update(db, other.id, { status: 'RUNNING', failure_code: null, failure_message: null, finished_at: null }), /POLICY_MAPPING_ROUND_IS_FINAL/);
  const stopped = await insertRound(db, await frozenSet());
  await update(db, stopped.id, toAwaiting);
  await update(db, stopped.id, toStopped());
  assert.equal(await status(db, stopped.id), 'STOPPED');
  await assert.rejects(query(db, 'DELETE FROM policy_mapping_rounds'), /POLICY_MAPPING_IS_FINAL/, 'not even all at once');
});

test('POLICY MAPPING schema / each state carries what it needs and nothing it should not, as the CHECKs state it', async t => {
  const db = await migratedTenant(t);
  const { setId } = await seedFrozenSet(db);
  const checked = async (over, label) => assert.rejects(insertRound(db, setId, over), sqlState('23514'), label);
  await checked({ policies_ref: 'HEAD' }, 'round 1 reads the frozen set\'s commit');
  await checked({ round: 2, policies_ref: 'FROZEN_SET' }, 'a later round reads the head');
  await checked({ policies_commit: 'C'.repeat(40) }, 'a commit is 40 lowercase hex');
  await checked({ frozen_set_digest: 'e'.repeat(64) }, 'a digest is sha256:<hex>');
  await checked({ request_key: 'short' }, 'a request key is 8 to 80 characters');
  await checked({ policies_repository: 'not a repository' }, 'owner/repository');
  await checked({ model: 'm' }, 'a running round has no model yet');
  await checked({ note: 'n' }, 'a running round has no note yet');
  await checked({ finished_at: now() }, 'a running round has not finished');
  await checked({ failure_code: 'X_CODE', failure_message: 'm' }, 'only a failed round has a failure');
  await checked({ submitted_by: AUTHOR, submitted_at: now(), submit_request_key: 'schemasubmit1' }, 'only an ended round was submitted');
  await checked({ submit_request_key: 'schemasubmit1' }, 'a submit key without a submit');
  await assert.rejects(insertRound(db, setId, { ai_consent_id: randomUUID() }), sqlState('23503'), 'a consent that was never recorded');

  const round = await insertRound(db, setId);
  const refused = async (set, label) => assert.rejects(update(db, round.id, set), sqlState('23514'), label);
  await refused({ status: 'AWAITING_AUTHOR' }, 'a round with the Author says who proposed its links, or why nothing was proposed');
  await refused({ status: 'FAILED', failure_code: 'X_CODE', finished_at: now() }, 'a failure has a code and a sentence');
  await refused({ status: 'FAILED', failure_code: 'lowercase', failure_message: 'm', finished_at: now() }, 'a failure code is upper case');
  await refused({ status: 'FAILED', failure_code: 'X_CODE', failure_message: 'm' }, 'a failed round has ended');
  const unconfirmed = await insertRound(db, (await seedFrozenSet(db)).setId, { ai_consent_id: null });
  await assert.rejects(update(db, unconfirmed.id, toAwaiting), sqlState('23514'), 'no model proposes links in a round whose Author did not confirm AI');
  await update(db, unconfirmed.id, { status: 'AWAITING_AUTHOR', note: 'AI was not confirmed for this round, so nothing was proposed.' });
  await update(db, round.id, { status: 'AWAITING_AUTHOR', note: 'No AI provider is configured for this application, so nothing was proposed.' });
  await refused({ status: 'PASSED', submitted_by: AUTHOR, submit_request_key: 'schemasubmit1', finished_at: now() }, 'who submitted, and when, together');
  await refused({ status: 'STOPPED', submitted_by: AUTHOR, submitted_at: now(), submit_request_key: 'schemasubmit1' }, 'a submitted round has ended');
  await refused({ status: 'PASSED', submitted_by: AUTHOR, submitted_at: now(), finished_at: now() }, 'a submit carries its request key');
  await refused({ status: 'PASSED', submitted_by: AUTHOR, submitted_at: now(), submit_request_key: 'short', finished_at: now() }, 'a submit key is 8 to 80 characters');
});

test('POLICY MAPPING schema / the commit is written once: fixed for round 1, written while it runs for a Check-again round, required to reach the Author', async t => {
  const db = await migratedTenant(t);
  const { setId, frozenSet } = await seedFrozenSet(db);
  const first = await insertRound(db, setId);
  await assert.rejects(update(db, first.id, { policies_commit: C2 }), /POLICY_MAPPING_COMMIT_IS_FIXED/, 'round 1 keeps the frozen set\'s commit');

  // Round 1 with no recorded commit (POLICY_COMMIT_UNKNOWN): it can only fail.
  const unknownSet = await frozenSet();
  const unknown = await insertRound(db, unknownSet, { policies_commit: null });
  await assert.rejects(update(db, unknown.id, { policies_commit: C2 }), /POLICY_MAPPING_COMMIT_IS_FIXED/, 'round 1 never takes another commit');
  await assert.rejects(update(db, unknown.id, toAwaiting), sqlState('23514'), 'no Author step without a known commit');
  await update(db, unknown.id, { ...toFailed(), failure_code: 'POLICY_COMMIT_UNKNOWN', failure_message: 'The frozen set recorded no policies commit.' });

  // Check again: round 2 reads the head; its commit is written once, while it runs or with its move to the Author.
  const again = await insertRound(db, unknownSet, { round: 2 });
  assert.equal(again.policies_commit, null);
  await update(db, again.id, { policies_commit: C2 });
  await assert.rejects(update(db, again.id, { policies_commit: C1 }), /POLICY_MAPPING_COMMIT_IS_FIXED/);
  await assert.rejects(update(db, again.id, { policies_commit: null }), /POLICY_MAPPING_COMMIT_IS_FIXED/);
  await update(db, again.id, toAwaiting);
  await update(db, again.id, toStopped());
  const third = await insertRound(db, unknownSet, { round: 3 });
  await update(db, third.id, { ...toAwaiting, policies_commit: C1 });
  assert.equal((await query(db, 'SELECT policies_commit FROM policy_mapping_rounds WHERE id = $1', [third.id])).rows[0].policies_commit, C1);
  await assert.rejects(update(db, third.id, { policies_commit: C2 }), /POLICY_MAPPING_COMMIT_IS_FIXED/, 'not after it reached the Author');
});

test('POLICY MAPPING schema / one open round per frozen set, one round per number, and a request key used once per set', async t => {
  const db = await migratedTenant(t);
  const { setId, frozenSet } = await seedFrozenSet(db);
  const first = await insertRound(db, setId, { request_key: 'start-request-1' });
  await assert.rejects(insertRound(db, setId, { round: 2 }), sqlState('23505'), 'a second round while the first runs');
  await update(db, first.id, toAwaiting);
  await assert.rejects(insertRound(db, setId, { round: 2 }), sqlState('23505'), 'a second round while the first waits for the Author');
  await update(db, first.id, toStopped());

  await assert.rejects(insertRound(db, setId, { round: 1, request_key: 'start-request-2' }), sqlState('23505'), 'round 1 exists already');
  await assert.rejects(insertRound(db, setId, { round: 2, request_key: 'start-request-1' }), sqlState('23505'), 'the same request key, on the same set');
  const second = await insertRound(db, setId, { round: 2, request_key: 'check-again-1' });
  await update(db, second.id, toFailed());
  await insertRound(db, setId, { round: 3, request_key: 'check-again-2' });                 // after FAILED, the next round may start
  await insertRound(db, await frozenSet(), { request_key: 'start-request-1' });              // another set may use the same key
  const index = (await query(db, "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'policy_mapping_rounds_one_open_per_set'")).rows[0].indexdef;
  assert.match(index, /UNIQUE.*\(frozen_set_id\).*RUNNING.*AWAITING_AUTHOR/);
});

const pinned = (roundId, label, over = {}) => ({ round_id: roundId, label, policy_id: 'FIN-001', policy_title: 'Separation of duties for bank changes',
  policy_obligation_id: `FIN-001.${label.slice(1)}`, statement: 'The person who requested a bank account change cannot approve it.',
  file: 'policies/finance/FIN-001.yaml', blob_sha: BLOB, commit_sha: C1, ...over });
const insertRow = (db, table, row) => query(db, `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((_, i) => '$' + (i + 1)).join(', ')})`,
  Object.values(row));
const proposal = (roundId, obligationId, label, over = {}) => ({ id: randomUUID(), round_id: roundId, obligation_id: obligationId, obligation_version: 1,
  policy_label: label, quote: 'cannot approve it', reason: 'Both say the requester may not approve their own change.', proposed_by: 'agent.policy_analyst',
  unchanged_since_round: null, created_at: now(), ...over });
const suggestion = (roundId, obligationId, label, over = {}) => ({ id: randomUUID(), round_id: roundId, obligation_id: obligationId, label,
  title: 'Mask bank account numbers on screen', rule: 'Screens show only the last four digits of a bank account number.', shown_severity: 'high',
  reasons: JSON.stringify([{ text: 'The obligation asks for masking; no policy covers it.', factIds: [] }]),
  yaml_text: 'id: SUGGESTED-1\ntitle: Mask bank account numbers on screen\n', created_at: now(), ...over });

test('POLICY MAPPING schema / rows are written once, only while their round is open and at their step, and a link is always a pinned policy obligation at the round\'s commit', async t => {
  const db = await migratedTenant(t);
  const { setId, obligations: [first, second] } = await seedFrozenSet(db);
  const round = await insertRound(db, setId);

  // RUNNING: the backend saves the pinned list, the Policy Analyst's proposals and the suggestions.
  await insertRow(db, 'policy_mapping_policies', pinned(round.id, 'P1'));
  await insertRow(db, 'policy_mapping_policies', pinned(round.id, 'P2', { policy_id: 'SEC-001', policy_obligation_id: 'SEC-001.1', statement: 'Screens show only the last four digits of any bank account.' }));
  await assert.rejects(insertRow(db, 'policy_mapping_policies', pinned(round.id, 'P3', { commit_sha: C2 })), sqlState('23503'), 'a pinned row is at the round\'s commit');
  await assert.rejects(insertRow(db, 'policy_mapping_policies', pinned(round.id, 'P4', { policy_id: 'SUGGESTED-1' })), sqlState('23514'), 'a suggestion is never a policy');
  await assert.rejects(insertRow(db, 'policy_mapping_policies', pinned(round.id, 'X1')), sqlState('23514'), 'labels are P1, P2, ...');
  await assert.rejects(insertRow(db, 'policy_mapping_policies', pinned(round.id, 'P5', { policy_obligation_id: 'FIN-001.1' })), sqlState('23505'), 'a policy obligation is pinned once');
  const agentLink = proposal(round.id, first, 'P1');
  await insertRow(db, 'policy_mapping_proposals', agentLink);
  await assert.rejects(insertRow(db, 'policy_mapping_proposals', proposal(round.id, first, 'P9')), sqlState('23503'), 'a link is one of the pinned rows');
  await assert.rejects(insertRow(db, 'policy_mapping_proposals', proposal(round.id, first, 'P1')), sqlState('23505'), 'the same link twice');
  await assert.rejects(insertRow(db, 'policy_mapping_proposals', proposal(round.id, second, 'P2', { quote: null, reason: null })), sqlState('23514'), 'the agent quotes and says why');
  await insertRow(db, 'suggested_policies', suggestion(round.id, second, 'SUGGESTED-1'));
  await assert.rejects(insertRow(db, 'suggested_policies', suggestion(round.id, second, 'SUGGESTED-1')), sqlState('23505'), 'a label once per round');
  await assert.rejects(insertRow(db, 'suggested_policies', suggestion(round.id, second, 'SUGGESTED-2', { shown_severity: 'URGENT' })), sqlState('23514'));
  await assert.rejects(insertRow(db, 'suggested_policies', suggestion(round.id, second, 'SUGGESTED-3', { reasons: '{}' })), sqlState('23514'), 'reasons are a list');
  await assert.rejects(insertRow(db, 'policy_mapping_decisions', { proposal_id: agentLink.id, round_id: round.id, action: 'CONFIRM', decided_by: AUTHOR, decided_at: now() }),
    /POLICY_MAPPING_ROUND_NOT_OPEN/, 'no decision before the Author has the round');
  await assert.rejects(insertRow(db, 'policy_mapping_items', { round_id: round.id, obligation_id: first, obligation_version: 1, state: 'LINKED' }), /POLICY_MAPPING_ROUND_NOT_OPEN/);

  // AWAITING_AUTHOR: the Author adds links by hand from the pinned list, then submits decisions and items together.
  await update(db, round.id, toAwaiting);
  await assert.rejects(insertRow(db, 'policy_mapping_policies', pinned(round.id, 'P6', { policy_obligation_id: 'FIN-001.6' })), /POLICY_MAPPING_ROUND_NOT_OPEN/, 'the pinned list is fixed once saved');
  await assert.rejects(insertRow(db, 'suggested_policies', suggestion(round.id, second, 'SUGGESTED-4')), /POLICY_MAPPING_ROUND_NOT_OPEN/);
  await assert.rejects(insertRow(db, 'policy_mapping_proposals', proposal(round.id, second, 'P2', { proposed_by: AUTHOR })), sqlState('23514'), 'a link by hand has no quote');
  const byHand = proposal(round.id, second, 'P2', { proposed_by: AUTHOR, quote: null, reason: null });
  await insertRow(db, 'policy_mapping_proposals', byHand);
  for (const p of [agentLink, byHand]) await insertRow(db, 'policy_mapping_decisions', { proposal_id: p.id, round_id: round.id, action: 'CONFIRM', decided_by: AUTHOR, decided_at: now() });
  await assert.rejects(insertRow(db, 'policy_mapping_decisions', { proposal_id: agentLink.id, round_id: round.id, action: 'REMOVE', decided_by: AUTHOR, decided_at: now() }),
    sqlState('23505'), 'one decision per proposal');
  for (const id of [first, second]) await insertRow(db, 'policy_mapping_items', { round_id: round.id, obligation_id: id, obligation_version: 1, state: 'LINKED' });
  await assert.rejects(insertRow(db, 'policy_mapping_items', { round_id: round.id, obligation_id: first, obligation_version: 1, state: 'NO_POLICY' }), sqlState('23505'));
  await update(db, round.id, toPassed());

  // Ended: nothing more is added, and nothing written is changed or deleted.
  await assert.rejects(insertRow(db, 'policy_mapping_proposals', proposal(round.id, second, 'P1', { proposed_by: AUTHOR, quote: null, reason: null })), /POLICY_MAPPING_ROUND_NOT_OPEN/);
  for (const [table, where, set] of [['policy_mapping_policies', `round_id = '${round.id}'`, "statement = 'changed'"],
    ['policy_mapping_proposals', `round_id = '${round.id}'`, "quote = 'changed'"], ['policy_mapping_decisions', `round_id = '${round.id}'`, "action = 'REMOVE'"],
    ['policy_mapping_items', `round_id = '${round.id}'`, "state = 'NO_POLICY'"], ['suggested_policies', `round_id = '${round.id}'`, "title = 'changed'"]]) {
    await assert.rejects(query(db, `UPDATE ${table} SET ${set} WHERE ${where}`), /POLICY_MAPPING_IS_FINAL/, `${table} update`);
    await assert.rejects(query(db, `DELETE FROM ${table} WHERE ${where}`), /POLICY_MAPPING_IS_FINAL/, `${table} delete`);
  }
});

test('POLICY MAPPING schema / a decision belongs to its proposal\'s round, and a pinned row cannot point at another round', async t => {
  const db = await migratedTenant(t);
  const { setId, frozenSet, obligations: [first] } = await seedFrozenSet(db);
  const a = await insertRound(db, setId), b = await insertRound(db, await frozenSet());
  await insertRow(db, 'policy_mapping_policies', pinned(a.id, 'P1'));
  await insertRow(db, 'policy_mapping_policies', pinned(b.id, 'P1'));
  const link = proposal(a.id, first, 'P1');
  await insertRow(db, 'policy_mapping_proposals', link);
  await update(db, a.id, toAwaiting);
  await update(db, b.id, toAwaiting);
  await assert.rejects(insertRow(db, 'policy_mapping_decisions', { proposal_id: link.id, round_id: b.id, action: 'CONFIRM', decided_by: AUTHOR, decided_at: now() }),
    sqlState('23503'), 'a decision in round B on a proposal of round A');
  await assert.rejects(insertRow(db, 'policy_mapping_proposals', proposal(b.id, first, 'P2')), sqlState('23503'), 'round B pinned no P2');
});

const OLD_KINDS = ['REVIEW_WAITING', 'CLARIFICATION_ASKED', 'CLARIFICATION_ANSWERED', 'SET_FROZEN', 'OBLIGATION_ACCEPTED', 'OBLIGATION_REJECTED', 'OBLIGATION_WITHDRAWN', 'SPECULATION_READY'];
const NEW_KINDS = ['VERIFICATION_LINKS_READY', 'VERIFICATION_STOPPED', 'VERIFICATION_FAILED'];
const kindConstraints = async db => (await query(db, `SELECT c.conname FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
  WHERE c.conrelid = 'notifications'::regclass AND c.contype = 'c' AND a.attname = 'kind'`)).rows.map(r => r.conname);
const POLICY_TABLES = ['policy_mapping_decisions', 'policy_mapping_items', 'policy_mapping_proposals', 'suggested_policies', 'policy_mapping_policies', 'policy_mapping_rounds'];

test('POLICY MAPPING schema / v11 adds the three verification notices; every earlier kind still works and an invented one is refused', async t => {
  const db = await migratedTenant(t);
  const { applicationId, userId } = await seedFrozenSet(db);
  const insert = kind => query(db, `INSERT INTO notifications (id, user_id, application_id, kind, ref, message, created_at) VALUES ($1, $2, $3, $4, 'ref', 'm', $5)`,
    [randomUUID(), userId, applicationId, kind, now()]);
  for (const kind of [...OLD_KINDS, ...NEW_KINDS]) await insert(kind);
  await assert.rejects(insert('VERIFICATION_PASSED'), /check constraint/);
  await assert.rejects(insert('verification_stopped'), /check constraint/, 'kinds are exact, never case-folded');
  assert.equal((await kindConstraints(db)).length, 1);
});

test('POLICY MAPPING schema / a version-10 database migrates to 11: earlier rows and checksums stay, and a second run changes nothing', async t => {
  const db = await migratedTenant(t);
  const { applicationId, userId, setId } = await seedFrozenSet(db);
  // Put the database back to what version 10 left: no policy-mapping tables or functions, eight kinds, no version 11 in the ledger.
  await query(db, 'DROP TABLE start_steps_proposals CASCADE');       // version 18: runs, start steps and proposals name each other
  for (const table of ['test_conflict_answers', 'test_conflicts', 'test_conflict_checks', 'verification_results', 'verification_evidence', 'verification_runs', 'application_start_steps', 'verification_plan_findings', 'verification_plan_approvals', 'verification_plans'])
    await query(db, `DROP TABLE ${table}`);                                                                  // versions 18 to 14, on top of 13
  for (const table of ['coverage_items', 'coverage_checks']) await query(db, `DROP TABLE ${table}`);      // version 13, which builds on 11
  for (const table of POLICY_TABLES) await query(db, `DROP TABLE ${table}`);
  for (const fn of ['policy_mapping_round_keep', 'policy_mapping_is_final', 'policy_mapping_round_is_open', 'policy_mapping_round_starts_running'])
    await query(db, `DROP FUNCTION ${fn}()`);
  for (const name of await kindConstraints(db)) await query(db, `ALTER TABLE notifications DROP CONSTRAINT "${name}"`);
  await query(db, `ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN (${OLD_KINDS.map(k => `'${k}'`).join(', ')}))`);
  await query(db, `INSERT INTO notifications (id, user_id, application_id, kind, ref, message, created_at) VALUES ($1, $2, $3, 'SET_FROZEN', $4, 'Frozen.', $5)`,
    [randomUUID(), userId, applicationId, setId, now()]);
  await query(db, 'DELETE FROM evaluation_migrations WHERE version IN (11, 13, 14, 15, 16, 17, 18)');
  await assert.rejects(requireEvaluation(db), /EVALUATION_MIGRATION_REQUIRED/);

  await migrateEvaluation(db);
  await requireEvaluation(db);
  const tables = async () => (await query(db, 'SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename = ANY($1) ORDER BY tablename', [POLICY_TABLES])).rows.map(r => r.tablename);
  assert.deepEqual(await tables(), [...POLICY_TABLES].sort());
  assert.equal((await kindConstraints(db)).length, 1, 'exactly one constraint on kind, never a second copy');
  assert.equal((await query(db, "SELECT count(*)::int AS n FROM notifications WHERE kind = 'SET_FROZEN'")).rows[0].n, 1, 'the row written before the upgrade is still there');
  assert.equal((await query(db, 'SELECT count(*)::int AS n FROM frozen_obligation_sets WHERE id = $1', [setId])).rows[0].n, 1);
  const round = await insertRound(db, setId);
  await assert.rejects(update(db, round.id, toPassed()), /POLICY_MAPPING_ROUND_STATUS/, 'the triggers are in place');

  await migrateEvaluation(db);                                                  // a second run changes nothing
  assert.equal((await kindConstraints(db)).length, 1);
  assert.equal(await status(db, round.id), 'RUNNING');
  const ledger = (await query(db, 'SELECT version, checksum FROM evaluation_migrations ORDER BY version')).rows;
  assert.deepEqual(ledger.map(r => [Number(r.version), r.checksum]), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18].map(v => [v, evaluationChecksums[v]]));
});
