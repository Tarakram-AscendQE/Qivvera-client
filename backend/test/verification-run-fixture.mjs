/**
 * An approved plan whose tests Qivvera's own execution worker runs, the calls for its runs, and the worker's side of the database: shared by
 * the tests of a run, of the queue and of a verification result. The worker's containers are a stand-in: only what it saves matters here.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AGENTS } from './evaluation-http-fixture.mjs';
import { json } from './evaluation-fakes.mjs';
import { key } from './policy-mapping-fixture.mjs';
import { submitted, result, TESTS, COMMIT } from './coverage-fixture.mjs';
import { AUTOMATION_HEAD, factsOf, github as standIn, ran, step } from './run-facts-fixture.mjs';
import { canonical } from '../server/evaluation/freeze.mjs';
import { openEvaluationService } from '../server/evaluation/service.mjs';
import { startSteps } from '../server/execution/start-steps.mjs';
import { openDatabase } from '../server/workflow-store.mjs';

export const [PLANNED, ENVIRONMENT, SUGGESTED] = TESTS;
export const brokenRule = { message: 'Expected: 403\nReceived: 200', cut: false, path: PLANNED.path, line: 7, raisedBy: step('expect', 'Expect "toBe"'), within: [], testTimeout: false };
export const passing = [ran(PLANNED), ran(ENVIRONMENT), ran(SUGGESTED)], failing = [ran(PLANNED, 'failed', [brokenRule]), ran(ENVIRONMENT), ran(SUGGESTED)];
export const facts = (id, tests = passing, over) => factsOf(COMMIT, id, tests, over);

export const WORKER = 'worker-0001';
export const STEPS = startSteps(JSON.parse(readFileSync(new URL('./fixtures/start-steps-vendorpay.json', import.meta.url), 'utf8')));
export const IMAGES = { tests: 'mcr.microsoft.com/playwright@sha256:' + 'a'.repeat(64), app: 'node@sha256:' + 'b'.repeat(64) };

/** Start steps as an Author's approval writes them. */
export async function saveSteps(h, { version = 1, steps = STEPS, digest } = {}) {
  const text = canonical(steps), row = { id: randomUUID(), version, digest: digest ?? `sha256:${createHash('sha256').update(text).digest('hex')}` };
  await h.sql(`INSERT INTO application_start_steps (id, application_id, version, steps, digest, request_key, approved_by, approved_at) VALUES ($1, $2, $3, $4, $5, $6, 'author@example.test', $7)`,
    [row.id, h.appId, version, text, row.digest, randomUUID(), new Date().toISOString()]);
  return row;
}

/** The execution worker's own service on the same database. */
export async function workerOf(t, h, { service, ...database } = {}) {
  const on = { ...h.database, ...database }, worker = await openEvaluationService({ ...service, database: on, worker: true, fetchFn: (u, i) => h.net().fetchFn(u, i), secretEnv: { QIVVERA_CREDENTIAL_KEY: h.credentialKey } });
  const db = await openDatabase(on);
  t.after(async () => { await worker.close(); await db.close(); });
  return { queue: worker.runQueue, db, sql: text => db.transaction(c => c.query(text)) };
}

/** An approved plan with start steps, the calls for its runs, and the worker. */
export async function approved(t, { save = () => ({}), action, approve = true, steps = true, service } = {}) {
  const h = await submitted(t, { action, service }), hub = standIn(COMMIT);
  h.setNet({ [`GET ${AUTOMATION_HEAD}`]: init => hub.answer(AUTOMATION_HEAD, init),
    '*': (url, init) => (url.startsWith(AGENTS.url) ? json(202, { accepted: true }) : hub.answer(url, init)) });
  const checked = await h.start();
  assert.equal((await h.internal(checked.body.check.id, 'save', result(h, save(h)))).status, 200);
  const post = (path, data, session = h.session) => h.call(path, { method: 'POST', session, data });
  const { plan } = (await post(`/api/frozen-sets/${h.set.id}/plans`, { requestKey: key(), coverageCheckId: checked.body.check.id })).body;
  if (approve) assert.equal((await post(`/api/plans/${plan.id}/approve`, { digest: plan.digest })).status, 200);
  const saved = steps ? await saveSteps(h) : null, { queue, db } = await workerOf(t, h, { service });
  const run = (over = {}, session) => post(`/api/plans/${plan.id}/runs`, { requestKey: key(), digest: plan.digest, ...over }, session);
  const runs = async (session = h.session) => (await h.call(`/api/frozen-sets/${h.set.id}/runs`, { session })).body;
  const sync = async (id, session) => (await post(`/api/verification-runs/${id}/sync`, {}, session)).body;
  const cancel = (id, session) => post(`/api/verification-runs/${id}/cancel`, {}, session);
  /** The worker takes the waiting run: what it needs to save something for it. */
  const take = async () => { const { lease, job } = await queue.claim(WORKER); return { runId: job.runId, lease }; };
  /** The worker saves what the tests did for the run it holds, or first takes the waiting one. */
  const finish = async (tests = passing, held) => { const of = held ?? await take(); return queue.finish({ ...of, facts: facts(of.runId, tests), images: IMAGES, log: '' }); };
  /** A run from its start to its end with these tests, as the page shows it. */
  const finished = async tests => { const { id } = (await run()).body.run; await finish(tests); return (await h.call(`/api/verification-runs/${id}`, { session: h.session })).body; };
  /** Moves one of a run's times into the past: what is fixed in a run can only be changed with its trigger off. */
  const past = async (id, column, minutes) => {
    await h.sql('ALTER TABLE verification_runs DISABLE TRIGGER USER');
    await h.sql(`UPDATE verification_runs SET ${column} = $2 WHERE id = $1`, [id, new Date(Date.now() - minutes * 60_000).toISOString()]);
    await h.sql('ALTER TABLE verification_runs ENABLE TRIGGER USER');
  };
  return { ...h, hub, plan, steps: saved, queue, db, post, run, runs, sync, cancel, take, finish, finished, past };
}
export const refused = (res, status, error) => assert.deepEqual([res.status, res.body?.error], [status, error], res.text);
/** Everything that was asked of GitHub. */
export const github = h => h.net().calls.filter(c => c.url.startsWith('https://api.github.com'));
