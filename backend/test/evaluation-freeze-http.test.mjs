/**
 * The frozen obligation set (obligation workflow, T30-T31): only a decided set, only the set the page showed, a
 * canonical body with a digest checked on every read and export, and nothing can change it afterwards.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inReview } from './evaluation-agents-fixture.mjs';
import { canonical, digestOf } from '../server/evaluation/freeze.mjs';

async function decided(t, decision = 'ACCEPT') {
  const h = await inReview(t);
  let [o] = (await h.view()).body.obligations;
  await h.act(o, { action: 'SUBMIT', version: o.version }, h.session);
  [o] = (await h.view()).body.obligations;
  const freeze = (data, s = h.sessions.authority) => h.call(`/api/evaluations/${h.evaluationId}/freeze`, { method: 'POST', session: s, data });
  return { ...h, o, freeze, decide: async () => {
    const r = await h.act(o, { action: decision, version: o.version, rationale: 'Checked against VP-1 and CMP-001.', ...(decision === 'ACCEPT' ? { criticality: 'HIGH' } : {}) }, h.sessions.authority);
    assert.equal(r.status, 200, r.text);
    return (await h.view(h.sessions.authority)).body.obligations;
  } };
}

test('freeze HTTP / only a decided set, only by a Policy Authority, only as the page showed it', async t => {
  const h = await decided(t);
  const shown = [{ id: h.o.id, version: h.o.version }];
  assert.equal((await h.freeze({ rationale: 'All reviewed and decided.', expected: shown })).body.error, 'SET_NOT_DECIDED');
  const [after] = await h.decide();
  const expected = [{ id: after.id, version: after.version }];
  assert.equal((await h.freeze({ rationale: 'All reviewed and decided.', expected }, h.session)).status, 403, 'an Author cannot freeze');
  assert.equal((await h.freeze({ rationale: 'short', expected })).body.error, 'INVALID_FIELD');
  assert.equal((await h.freeze({ rationale: 'All reviewed and decided.', expected: shown })).body.error, 'SET_CHANGED', 'the version the page showed is old');
  assert.equal((await h.freeze({ rationale: 'All reviewed and decided.', expected: [] })).body.error, 'SET_CHANGED');
  assert.equal((await h.freeze({ rationale: 'All reviewed and decided.' })).body.error, 'INVALID_FIELD');
  const frozen = await h.freeze({ rationale: 'All reviewed and decided for 1111111.', expected });
  assert.equal(frozen.status, 201, frozen.text);
  const set = frozen.body;
  assert.deepEqual([set.version, set.headSha, set.digestVerified, set.items.map(i => [i.decision, i.obligationVersion])], [1, '1'.repeat(40), true, [['ACCEPTED', after.version]]]);
  assert.equal(set.digest, digestOf(set.body));
  assert.match(set.digest, /^sha256:[0-9a-f]{64}$/);
  const [ob] = set.body.obligations;
  assert.deepEqual([ob.criticality, ob.decision, ob.decidedBy, ob.facts[0].citations[0].label, ob.facts[0].citations[0].contentDigest], ['HIGH', 'ACCEPTED', 'authority@example.test', 'E1', 'd'.repeat(64)]);
  assert.deepEqual([set.body.pullRequest.number, set.body.model, set.body.approvedBy], [6, 'anthropic/claude-sonnet-4.5', 'authority@example.test']);
  // The evaluation is final; nothing more happens to it.
  const evaluation = (await h.call(`/api/evaluations/${h.evaluationId}`, { session: h.session })).body;
  assert.deepEqual([evaluation.status, evaluation.final, evaluation.frozenSetId], ['FROZEN', true, set.id]);
  assert.equal((await h.freeze({ rationale: 'Again, for good measure.', expected })).body.error, 'EVALUATION_NOT_IN_REVIEW');
  assert.equal((await h.act(after, { action: 'WITHDRAW', version: after.version }, h.session)).body.error, 'EVALUATION_NOT_IN_REVIEW');
  assert.equal((await h.call(`/api/applications/${h.appId}/pulls`, { session: h.session })).body.pulls[0].status, 'OBLIGATIONS_FROZEN');
  assert.deepEqual((await h.notes(h.session)).notifications.map(n => n.kind)[0], 'SET_FROZEN');
});

test('freeze HTTP / a frozen set never changes; reads and exports check its digest; any role reads, others do not', async t => {
  const h = await decided(t, 'REJECT');
  const [after] = await h.decide();
  const set = (await h.freeze({ rationale: 'Rejected: covered by another set.', expected: [{ id: after.id, version: after.version }] })).body;
  assert.deepEqual(set.items.map(i => i.decision), ['REJECTED']);
  for (const sql of ["UPDATE frozen_obligation_sets SET rationale = 'changed later on'", 'DELETE FROM frozen_set_items', 'DELETE FROM frozen_obligation_sets',
    "UPDATE frozen_set_items SET decision = 'ACCEPTED'"])
    await assert.rejects(h.sql(sql), /FROZEN_SET_IS_FINAL/, sql);
  const read = await h.call(`/api/frozen-sets/${set.id}`, { session: h.sessions.viewer });
  assert.deepEqual([read.status, read.body.digestVerified], [200, true]);
  assert.equal((await h.call(`/api/frozen-sets/${set.id}`, { session: h.sessions.other })).status, 403);
  assert.equal((await h.call(`/api/frozen-sets/${randomUUID()}`, { session: h.session })).status, 404);
  const response = await fetch(`${h.base}/api/frozen-sets/${set.id}/export`, { headers: { Cookie: h.session.cookie } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), new RegExp(`attachment; filename="qivvera-frozen-set-${set.id}.json"`));
  const file = await response.json();
  assert.equal(file.digest, set.digest);
  assert.equal(digestOf(file.body), file.digest, 'anyone can check the export against its digest');
  assert.equal(canonical({ b: 1, a: [{ d: 2, c: 3 }] }), '{"a":[{"c":3,"d":2}],"b":1}');
});

test('freeze HTTP / today\'s obligation routes refuse evaluation obligations: no review without the application role, no edit after freezing', async t => {
  const h = await decided(t);
  // A workspace Policy Authority with no role on this application tries today's review route.
  const [row] = await h.sql("SELECT id FROM workspace_users WHERE email = 'authority@example.test'");
  await h.sql("DELETE FROM application_roles WHERE user_id = $1 AND application_id = $2", [row.id, h.appId]);
  const bypass = await h.call(`/api/obligations/${h.o.id}/review`, { method: 'POST', session: h.sessions.authority,
    data: { action: 'ACCEPT', version: h.o.version, revisionId: h.o.revisionId, rationale: 'Accepting through the old route.' } });
  assert.deepEqual([bypass.status, bypass.body.error], [409, 'OBLIGATION_IN_EVALUATION']);
  assert.match(bypass.body.message, new RegExp(`#/evaluations/${h.evaluationId}/review`));
  await h.sql("INSERT INTO application_roles VALUES ($1, $2, 'POLICY_AUTHORITY', 'operator@example.test', $3)", [h.appId, row.id, new Date().toISOString()]);
  const [after] = await h.decide();
  await h.freeze({ rationale: 'All reviewed and decided.', expected: [{ id: after.id, version: after.version }] });
  // After freezing, an Author cannot edit the accepted obligation back to a draft through today's edit route.
  const edit = await h.call(`/api/obligations/${after.id}`, { method: 'PATCH', session: h.session,
    data: { statement: 'Weakened afterwards.', sourceReference: 'x', sourceVersion: 'y', criticality: 'LOW', version: after.version, revisionId: after.revisionId } });
  assert.deepEqual([edit.status, edit.body.error], [409, 'OBLIGATION_IN_EVALUATION']);
  const [still] = await h.sql('SELECT o.statement, o.version, w.review_state FROM obligations o JOIN obligation_workflow w ON w.obligation_id = o.id WHERE o.id = $1', [after.id]);
  assert.deepEqual([still.review_state, Number(still.version)], ['ACCEPTED', after.version]);
  // Obligations added on the change page (not from an evaluation) behave as before.
  const own = await h.workflow.addObligation(h.changeId, { statement: 'A change-page obligation.', revisionId: after.revisionId, sourceReference: 'VP-1', sourceVersion: '1' }, { email: 'author@example.test', roles: ['AUTHOR'] });
  const submitted = await h.call(`/api/obligations/${own.id}/review`, { method: 'POST', session: h.session, data: { action: 'SUBMIT', version: own.version, revisionId: own.revisionId } });
  assert.equal(submitted.status, 200, submitted.text);
});

test('freeze HTTP / a deleted change takes no review decision and no freeze until it is restored', async t => {
  const h = await decided(t);
  const post = path => h.call(`/api/changes/${h.changeId}/${path}`, { method: 'POST', session: h.session, data: {} });
  assert.equal((await post('archive')).status, 200, 'waiting for review is not running work');
  const decision = await h.act(h.o, { action: 'ACCEPT', version: h.o.version, rationale: 'Checked against VP-1 and CMP-001.', criticality: 'HIGH' }, h.sessions.authority);
  assert.equal(decision.body.error, 'CHANGE_ARCHIVED', decision.text);
  assert.equal((await post('restore')).status, 200);
  const [after] = await h.decide();
  const expected = [{ id: after.id, version: after.version }];
  assert.equal((await post('archive')).status, 200);
  const refused = await h.freeze({ rationale: 'All reviewed and decided.', expected });
  assert.equal(refused.body.error, 'CHANGE_ARCHIVED', refused.text);
  assert.equal((await h.sql('SELECT count(*) AS n FROM frozen_obligation_sets'))[0].n, '0');
  assert.equal((await post('restore')).status, 200);
  assert.equal((await h.freeze({ rationale: 'All reviewed and decided.', expected })).status, 201);
});
