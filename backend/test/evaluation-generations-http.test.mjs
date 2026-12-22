/**
 * Generations of obligations (docs/obligation-generations.md), slice 1: evaluating again at the same commit adds a generation while
 * the active one is unsent, one run at a time, nothing once the active one was sent for review, and only the active one is acted on.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inReview, H1 } from './evaluation-agents-fixture.mjs';

const again = (h, s = h.session) => h.call(`/api/changes/${h.changeId}/evaluations`, { method: 'POST', session: s,
  data: { pullNumber: 6, expectedHeadSha: H1, aiConfirmed: true, requestKey: randomUUID().replaceAll('-', '') } });
const rows = h => h.sql('SELECT id, status, is_active FROM evaluations WHERE change_id = $1 ORDER BY created_at, id', [h.changeId]);
const finish = (h, id) => h.sql("UPDATE evaluations SET status = 'AWAITING_REVIEW', updated_at = $1 WHERE id = $2", [new Date().toISOString(), id]);

test('generations HTTP / evaluating again while the first awaits review adds an inactive generation; one run at a time', async t => {
  const h = await inReview(t);
  const second = await again(h);
  assert.equal(second.status, 201, second.text);
  assert.deepEqual((await rows(h)).map(r => [r.status, r.is_active]), [['AWAITING_REVIEW', true], ['QUEUED', false]], 'the first stays the active one');
  const busy = await again(h);
  assert.equal(busy.status, 409); assert.equal(busy.body.error, 'EVALUATION_IN_PROGRESS');
  await finish(h, second.body.id);
  const third = await again(h);
  assert.equal(third.status, 201, third.text);
  assert.deepEqual((await rows(h)).map(r => [r.status, r.is_active]), [['AWAITING_REVIEW', true], ['AWAITING_REVIEW', false], ['QUEUED', false]]);
});

test('generations HTTP / once the active generation was sent for review no other can be generated, and nothing is left behind', async t => {
  const h = await inReview(t);
  const [o] = (await h.view()).body.obligations;
  assert.equal((await h.act(o, { action: 'SUBMIT', version: o.version }, h.session)).status, 200);
  const locked = await again(h);
  assert.equal(locked.status, 409); assert.equal(locked.body.error, 'GENERATION_LOCKED');
  assert.deepEqual((await rows(h)).map(r => [r.status, r.is_active]), [['IN_REVIEW', true]]);
  assert.equal((await h.sql('SELECT count(*) AS n FROM ai_processing_consents WHERE purpose = $1', ['AGENTS']))[0].n, '1', 'a refused start records no consent');
});

test('generations HTTP / a failed generation is replaced, and a replacement for the active one becomes the active one', async t => {
  const h = await inReview(t);
  const second = await again(h);
  await h.sql("UPDATE evaluations SET status = 'FAILED', failure_code = 'X', updated_at = $1 WHERE id = $2", [new Date().toISOString(), second.body.id]);
  const third = await again(h);
  assert.equal(third.status, 201, third.text);
  assert.deepEqual((await rows(h)).map(r => [r.status, r.is_active]), [['AWAITING_REVIEW', true], ['SUPERSEDED', false], ['QUEUED', false]]);
  // The active one itself stops: its replacement takes over as the active one.
  await h.sql("UPDATE evaluations SET status = 'CANCELLED', finished_at = $1, updated_at = $1 WHERE id = $2", [new Date().toISOString(), third.body.id]);
  await h.sql("UPDATE evaluations SET status = 'INTERRUPTED', updated_at = $1 WHERE id = $2", [new Date().toISOString(), h.evaluationId]);
  const fourth = await again(h);
  assert.equal(fourth.status, 201, fourth.text);
  assert.deepEqual((await rows(h)).map(r => [r.status, r.is_active]), [['SUPERSEDED', false], ['SUPERSEDED', false], ['CANCELLED', false], ['QUEUED', true]]);
});

test('generations HTTP / only the active generation takes new obligations, review actions and a freeze; any role with access can still read the others', async t => {
  const h = await inReview(t);
  const second = await again(h);
  await finish(h, second.body.id);
  const draft = { title: 'Audit every approval', statement: 'Every approval of a bank-account change writes an audit event.', category: 'COMPLIANCE',
    verificationIntent: 'Approve a change; read the audit log.', acceptanceCriteria: ['An audit event names the approver'] };
  const add = (id, s = h.session) => h.call(`/api/evaluations/${id}/obligations`, { method: 'POST', session: s, data: draft });
  const refused = await add(second.body.id);
  assert.equal(refused.status, 409); assert.equal(refused.body.error, 'GENERATION_NOT_ACTIVE');
  assert.equal((await h.sql('SELECT count(*) AS n FROM obligation_details WHERE evaluation_id = $1', [second.body.id]))[0].n, '0');
  assert.equal((await add(h.evaluationId)).status, 201, 'the active generation is unchanged');
  const read = await h.call(`/api/evaluations/${second.body.id}/review`, { session: h.sessions.viewer });
  assert.equal(read.status, 200, read.text);
  const freeze = await h.call(`/api/evaluations/${second.body.id}/freeze`, { method: 'POST', session: h.sessions.authority, data: { rationale: 'Every obligation was reviewed.', expected: [] } });
  assert.equal(freeze.status, 409); assert.equal(freeze.body.error, 'GENERATION_NOT_ACTIVE');
});
