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

const list = (h, s = h.session) => h.call(`/api/changes/${h.changeId}/generations`, { session: s });
const activate = (h, id, expectedActiveId, s = h.session) => h.call(`/api/evaluations/${id}/activate`, { method: 'POST', session: s, data: { expectedActiveId } });

test('generations HTTP / the list numbers the generations of the newest commit, shows which is active, and any role can read it', async t => {
  const h = await inReview(t);
  const second = await again(h);
  const body = (await list(h)).body;
  assert.deepEqual(body.generations.map(g => [g.number, g.status, g.isActive, g.obligations, g.sent]), [[1, 'AWAITING_REVIEW', true, 1, 0], [2, 'QUEUED', false, 0, 0]]);
  assert.deepEqual([body.headSha, body.locked, body.generations[1].id], [H1, false, second.body.id]);
  assert.equal(body.llmModel, 'anthropic/claude-sonnet-4.5');
  assert.equal((await list(h, h.sessions.viewer)).status, 200);
  assert.equal((await list(h, h.sessions.other)).status, 403, 'a person with no role on the application cannot read it');
  assert.equal((await h.call(`/api/changes/${randomUUID()}/generations`, { session: h.session })).status, 404);
});

test('generations HTTP / making a generation active moves where the Author can work, records both sides, and Authors only', async t => {
  const h = await inReview(t);
  const second = await again(h);
  await finish(h, second.body.id);
  assert.equal((await activate(h, second.body.id, h.evaluationId, h.sessions.viewer)).status, 403);
  assert.equal((await activate(h, second.body.id, h.evaluationId, h.sessions.authority)).status, 403, 'a Policy Authority does not choose the Author\'s working copy');
  const stale = await activate(h, second.body.id, second.body.id);
  assert.equal(stale.status, 409); assert.equal(stale.body.error, 'ACTIVE_CHANGED');
  const done = await activate(h, second.body.id, h.evaluationId);
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(done.body.generations.map(g => [g.number, g.isActive]), [[1, false], [2, true]]);
  assert.deepEqual((await rows(h)).map(r => r.is_active), [false, true]);
  // The same request again changes nothing; the page that showed the old active one is told it is out of date.
  assert.equal((await activate(h, second.body.id, second.body.id)).status, 200);
  assert.equal((await activate(h, second.body.id, h.evaluationId)).body.error, 'ACTIVE_CHANGED');
  const events = await h.sql("SELECT evaluation_id, kind FROM evaluation_events WHERE kind LIKE 'GENERATION_%' ORDER BY at, evaluation_id");
  assert.deepEqual(events.map(e => [e.evaluation_id === h.evaluationId ? 'first' : 'second', e.kind]).sort(), [['first', 'GENERATION_SET_ASIDE'], ['second', 'GENERATION_ACTIVE']]);
  // Work now goes to the second one; the first is read-only.
  const draft = { title: 'Audit every approval', statement: 'Every approval of a bank-account change writes an audit event.', category: 'COMPLIANCE',
    verificationIntent: 'Approve a change; read the audit log.', acceptanceCriteria: ['An audit event names the approver'] };
  const add = id => h.call(`/api/evaluations/${id}/obligations`, { method: 'POST', session: h.session, data: draft });
  assert.equal((await add(h.evaluationId)).body.error, 'GENERATION_NOT_ACTIVE');
  assert.equal((await add(second.body.id)).status, 201);
  // Going back is the same call.
  assert.equal((await activate(h, h.evaluationId, second.body.id)).status, 200);
  assert.deepEqual((await rows(h)).map(r => r.is_active), [true, false]);
});

test('generations HTTP / a generation that is not ready, finished, or follows one already sent for review cannot be made active', async t => {
  const h = await inReview(t);
  const second = await again(h);
  const running = await activate(h, second.body.id, h.evaluationId);
  assert.equal(running.status, 409); assert.equal(running.body.error, 'GENERATION_NOT_READY');
  await finish(h, second.body.id);
  const [o] = (await h.view()).body.obligations;
  assert.equal((await h.act(o, { action: 'SUBMIT', version: o.version }, h.session)).status, 200);
  const sent = await activate(h, second.body.id, h.evaluationId);
  assert.equal(sent.status, 409); assert.equal(sent.body.error, 'GENERATION_LOCKED');
  assert.deepEqual((await rows(h)).map(r => r.is_active), [true, false], 'nothing moved');
  await h.sql("UPDATE evaluations SET status = 'CANCELLED', finished_at = $1, updated_at = $1 WHERE id = $2", [new Date().toISOString(), second.body.id]);
  assert.equal((await activate(h, second.body.id, h.evaluationId)).body.error, 'GENERATION_NOT_AVAILABLE');
  assert.equal((await activate(h, randomUUID(), null)).status, 404);
});

test('generations HTTP / the model offered for the confirmation is the application\'s setting now, not the last generation\'s', async t => {
  const h = await inReview(t);
  const [row] = await h.sql("SELECT config FROM application_integrations WHERE application_id = $1 AND kind = 'OPENROUTER'", [h.appId]);
  await h.sql("UPDATE application_integrations SET config = $1 WHERE application_id = $2 AND kind = 'OPENROUTER'", [JSON.stringify({ ...JSON.parse(row.config), defaultModel: 'openai/gpt-4o' }), h.appId]);
  assert.equal((await list(h)).body.llmModel, 'openai/gpt-4o');
  const second = await again(h);
  assert.equal(second.status, 201, second.text);
  const [consent] = await h.sql('SELECT c.model FROM evaluations e JOIN ai_processing_consents c ON c.id = e.ai_consent_id WHERE e.id = $1', [second.body.id]);
  assert.equal(consent.model, 'openai/gpt-4o', 'the consent names the model the page showed');
});

test('generations HTTP / sending everything at once locks the generation just as a single send does', async t => {
  const h = await inReview(t);
  const second = await again(h);
  await finish(h, second.body.id);
  const [o] = (await h.view()).body.obligations;
  const sent = await h.call(`/api/evaluations/${h.evaluationId}/submit-for-review`, { method: 'POST', session: h.session, data: { expected: [{ id: o.id, version: o.version }] } });
  assert.equal(sent.status, 200, sent.text);
  assert.equal((await again(h)).body.error, 'GENERATION_LOCKED');
  assert.equal((await activate(h, second.body.id, h.evaluationId)).body.error, 'GENERATION_LOCKED');
  assert.deepEqual((await rows(h)).map(r => [r.status, r.is_active]), [['IN_REVIEW', true], ['AWAITING_REVIEW', false]]);
});

test('generations HTTP / the review page says whether it is the active generation, and only that one can be frozen', async t => {
  const h = await inReview(t);
  const second = await again(h);
  await finish(h, second.body.id);
  assert.equal((await h.view()).body.evaluation.isActive, true);
  const other = (await h.call(`/api/evaluations/${second.body.id}/review`, { session: h.sessions.authority })).body;
  assert.deepEqual([other.evaluation.isActive, other.canFreeze], [false, false]);
});

test('generations HTTP / after a freeze no further generation can be started or made active for that commit', async t => {
  const h = await inReview(t);
  const second = await again(h);
  await finish(h, second.body.id);
  await h.sql("UPDATE evaluations SET status = 'FROZEN', finished_at = $1, updated_at = $1 WHERE id = $2", [new Date().toISOString(), h.evaluationId]);
  const started = await again(h);
  assert.equal(started.status, 409); assert.equal(started.body.error, 'GENERATION_LOCKED');
  assert.equal((await activate(h, second.body.id, null)).body.error, 'GENERATION_LOCKED');
});
