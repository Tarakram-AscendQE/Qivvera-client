/**
 * The agents service's PostgreSQL reads and writes through the backend (P-32): the internal routes on a real server
 * and database, as the agents service calls them (no session or Origin, the service token only).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { AGENTS } from './evaluation-http-fixture.mjs';
import { ready } from './evaluation-agents-fixture.mjs';

/** One internal call; `raw` sends that exact text as the body. */
function caller(h) {
  return async (path, data, { token = AGENTS.token, raw, id = h.evaluationId } = {}) => {
    const response = await fetch(`${h.base}/internal/evaluations/${id}${path}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: raw ?? JSON.stringify(data) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
}
const T = { tenant: 'test' };

test('agents store HTTP / progress: run status, at most 3 attempts per step, DONE outputs and the token total', async t => {
  const h = await ready(t), call = caller(h);
  const status = await call('/status', { ...T, status: 'ANALYSING', message: 'Agents are analysing the change.' });
  assert.deepEqual([status.status, status.body], [200, { status: 'ANALYSING' }]);
  const [row] = await h.sql('SELECT status, heartbeat_at FROM evaluations WHERE id = $1', [h.evaluationId]);
  assert.equal(row.status, 'ANALYSING'); assert.ok(row.heartbeat_at);

  for (const attempt of [1, 2, 3]) {
    assert.deepEqual(await call('/steps', { ...T, step: 'agent.change_analyst' }), { status: 201, body: { attempt } });
    const done = attempt === 3;
    const finish = await call('/steps/finish', { ...T, step: 'agent.change_analyst', attempt, status: done ? 'DONE' : 'FAILED',
      ...(done ? { output: { summary: 'approve() refuses the requester.' }, tokensIn: 100, tokensOut: 20, toolCalls: 2 } : { failureCode: 'OUTPUT_INVALID' }) });
    assert.deepEqual(finish, { status: 200, body: { finished: true } });
  }
  const fourth = await call('/steps', { ...T, step: 'agent.change_analyst' });
  assert.deepEqual([fourth.status, fourth.body.error], [409, 'STEP_ATTEMPTS_USED']);
  // Finishing the same attempt twice changes nothing.
  assert.deepEqual((await call('/steps/finish', { ...T, step: 'agent.change_analyst', attempt: 3, status: 'FAILED', failureCode: 'X_Y' })).body, { finished: false });

  assert.deepEqual((await call('/progress', T)).body, { status: 'ANALYSING', doneOutputs: { 'agent.change_analyst': { summary: 'approve() refuses the requester.' } } });
  assert.deepEqual((await call('/heartbeat', T)).body, { tokensUsed: 120 });
  assert.equal(Number((await h.sql('SELECT tokens_used FROM evaluations WHERE id = $1', [h.evaluationId]))[0].tokens_used), 120);
  const steps = await h.sql('SELECT attempt, status, failure_code, output FROM evaluation_steps WHERE evaluation_id = $1 ORDER BY attempt', [h.evaluationId]);
  assert.deepEqual(steps.map(s => [s.attempt, s.status, s.failure_code]), [[1, 'FAILED', 'OUTPUT_INVALID'], [2, 'FAILED', 'OUTPUT_INVALID'], [3, 'DONE', null]]);

  const frozen = await call('/status', { ...T, status: 'FROZEN', message: 'not the agents\' to set' });
  assert.deepEqual([frozen.status, frozen.body.error], [400, 'INVALID_FIELD']);

  // The author cancels (the backend's own write): no more status changes, attempts or heartbeats; the timeline may still say why.
  await h.sql("UPDATE evaluations SET status = 'CANCELLED', finished_at = $1, updated_at = $1 WHERE id = $2", [new Date().toISOString(), h.evaluationId]);
  for (const [path, data] of [['/status', { ...T, status: 'AWAITING_REVIEW', message: 'done' }], ['/steps', { ...T, step: 'agent.policy_analyst' }], ['/heartbeat', T]]) {
    const refused = await call(path, data);
    assert.deepEqual([refused.status, refused.body.error], [409, 'EVALUATION_FINAL'], path);
  }
  assert.equal((await call('/progress', T)).body.status, 'CANCELLED');
  const stopped = await call('/events', { ...T, kind: 'STOPPED', message: 'Stopped: the evaluation was cancelled.' });
  assert.equal(stopped.status, 201); assert.ok(Number.isInteger(stopped.body.seq));
  const kinds = (await h.sql('SELECT kind FROM evaluation_events WHERE evaluation_id = $1 ORDER BY seq', [h.evaluationId])).map(r => r.kind);
  assert.deepEqual(kinds.slice(-9), ['ANALYSING', 'STEP_STARTED', 'STEP_FAILED', 'STEP_STARTED', 'STEP_FAILED', 'STEP_STARTED', 'STEP_DONE', 'STEP_FAILED', 'STOPPED']);
});

test('agents store HTTP / parallel writers get distinct, gapless event numbers', async t => {
  const h = await ready(t), call = caller(h);
  const results = await Promise.all(Array.from({ length: 8 }, (_, n) => Promise.all(Array.from({ length: 10 }, (_, i) =>
    call('/events', { ...T, kind: 'TOOL_CALLED', message: `writer ${n} call ${i}`, step: `agent.lens_${'abcdefgh'[n]}`, data: { n, i } })))));
  const seqs = results.flat().map(r => { assert.equal(r.status, 201); return r.body.seq; });
  assert.equal(new Set(seqs).size, 80);
  const all = (await h.sql('SELECT seq FROM evaluation_events WHERE evaluation_id = $1 ORDER BY seq', [h.evaluationId])).map(r => Number(r.seq));
  assert.deepEqual(all, Array.from({ length: all.length }, (_, i) => i + 1));
});

test('agents store HTTP / the token first, then the served tenant, the fields and the evaluation; refused calls write nothing', async t => {
  const h = await ready(t), call = caller(h);
  const before = await h.sql('SELECT (SELECT count(*) FROM evaluation_events) AS events, (SELECT count(*) FROM evaluation_steps) AS steps');
  // No token or a wrong one: 401 before the body is even read (this one is not JSON).
  for (const token of [null, 'not-the-token']) {
    const refused = await call('/steps', null, { token, raw: '{not json' });
    assert.deepEqual([refused.status, refused.body.error], [401, 'SERVICE_TOKEN_REQUIRED']);
  }
  const cases = [
    ['/steps', { tenant: 'beta', step: 'agent.x' }, 409, 'TENANT_MISMATCH'],
    ['/steps', { step: 'agent.x' }, 409, 'TENANT_MISMATCH'],
    ['/steps', { ...T, step: 'agent.x', extra: 1 }, 400, 'UNKNOWN_FIELD'],
    ['/steps', { ...T, step: 'Agent X' }, 400, 'INVALID_FIELD'],
    ['/events', { ...T, kind: 'lower', message: 'm' }, 400, 'INVALID_FIELD'],
    ['/events', { ...T, kind: 'TOOL_CALLED', message: '' }, 400, 'INVALID_FIELD'],
    ['/events', { ...T, kind: 'TOOL_CALLED', message: 'm', data: ['not', 'an', 'object'] }, 400, 'INVALID_FIELD'],
    ['/status', { ...T, status: 'ANALYSING', message: 'm', failureCode: 'not a code' }, 400, 'INVALID_FIELD'],
    ['/steps/finish', { ...T, step: 'agent.x', attempt: 4, status: 'DONE' }, 400, 'INVALID_FIELD'],
    ['/steps/finish', { ...T, step: 'agent.x', attempt: 1, status: 'DONE', tokensIn: -1 }, 400, 'INVALID_FIELD'],
    ['/steps/finish', { ...T, step: 'agent.x', attempt: 1, status: 'DONE', output: 'text' }, 400, 'INVALID_FIELD'],
  ];
  for (const [path, data, code, error] of cases) {
    const refused = await call(path, data);
    assert.deepEqual([refused.status, refused.body.error], [code, error], `${path} ${JSON.stringify(data)}`);
  }
  for (const path of ['/progress', '/steps', '/heartbeat']) {
    const missing = await call(path, path === '/steps' ? { ...T, step: 'agent.x' } : T, { id: randomUUID() });
    assert.deepEqual([missing.status, missing.body.error], [404, 'EVALUATION_NOT_FOUND'], path);
  }
  const big = await call('/events', { ...T, kind: 'TOOL_CALLED', message: 'm', data: { text: 'x'.repeat(20000) } });
  assert.deepEqual([big.status, big.body.error], [413, 'BODY_TOO_LARGE']);
  const output = await call('/steps/finish', { ...T, step: 'agent.x', attempt: 1, status: 'DONE', output: { text: 'x'.repeat(300000) } });
  assert.deepEqual([output.status, output.body.error], [413, 'BODY_TOO_LARGE']);
  assert.deepEqual(await h.sql('SELECT (SELECT count(*) FROM evaluation_events) AS events, (SELECT count(*) FROM evaluation_steps) AS steps'), before);
});

test('agents store HTTP / without an agents service the routes do not exist', async t => {
  const h = await ready(t, { agents: false }), call = caller(h);
  const before = await h.sql('SELECT count(*) AS n FROM evaluation_steps');
  // Not served at all: the request falls through to the browser routes, which refuse it (no Origin) before anything.
  for (const path of ['/progress', '/steps', '/heartbeat']) {
    const missing = await call(path, path === '/steps' ? { ...T, step: 'agent.x' } : T);
    assert.deepEqual([missing.status, missing.body.error], [403, 'ORIGIN_REJECTED'], path);
  }
  assert.deepEqual(await h.sql('SELECT count(*) AS n FROM evaluation_steps'), before);
});
