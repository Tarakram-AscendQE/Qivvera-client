/**
 * The frozen obligation set (obligation workflow, T30-T31): only a decided set, only the set the page showed, a
 * canonical body with a digest checked on every read and export, and nothing can change it afterwards.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inReview } from './evaluation-agents-fixture.mjs';
import { canonical, digestOf } from '../backend/server/evaluation/freeze.mjs';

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
