/**
 * An approved plan with a stand-in for GitHub Actions behind it, and the calls for its runs: shared by the tests of a run and of a
 * verification result.
 */
import assert from 'node:assert/strict';
import { AGENTS } from './evaluation-http-fixture.mjs';
import { json } from './evaluation-fakes.mjs';
import { key } from './policy-mapping-fixture.mjs';
import { submitted, result, TESTS, COMMIT } from './coverage-fixture.mjs';
import { REPO, actions, ran, step, evidenceOf } from './github-actions-fixture.mjs';

export const [PLANNED, ENVIRONMENT, SUGGESTED] = TESTS;

export const brokenRule = { message: 'Expected: 403\nReceived: 200', cut: false, path: PLANNED.path, line: 7, raisedBy: step('expect', 'Expect "toBe"'), within: [], testTimeout: false };
export const evidence = (id, tests = [ran(PLANNED), ran(ENVIRONMENT), ran(SUGGESTED)], over) => evidenceOf(COMMIT, id, tests, over);

/** An approved plan with GitHub Actions behind it, and the calls for its runs. */
export async function approved(t, { save = () => ({}), action, approve = true, service } = {}) {
  const h = await submitted(t, { action, service: { testRunner: 'GITHUB', ...service } }), hub = actions(COMMIT);
  h.setNet({ [`GET ${REPO}/git/ref/heads/main`]: i => hub.answer(`${REPO}/git/ref/heads/main`, i), '*': (url, init) => (url.startsWith(AGENTS.url) ? json(202, { accepted: true }) : hub.answer(url, init)) });
  const checked = await h.start();
  assert.equal((await h.internal(checked.body.check.id, 'save', result(h, save(h)))).status, 200);
  const post = (path, data, session = h.session) => h.call(path, { method: 'POST', session, data });
  const { plan } = (await post(`/api/frozen-sets/${h.set.id}/plans`, { requestKey: key(), coverageCheckId: checked.body.check.id })).body;
  if (approve) assert.equal((await post(`/api/plans/${plan.id}/approve`, { digest: plan.digest })).status, 200);
  const run = (over = {}, session) => post(`/api/plans/${plan.id}/runs`, { requestKey: key(), digest: plan.digest, ...over }, session);
  const runs = async (session = h.session) => (await h.call(`/api/frozen-sets/${h.set.id}/runs`, { session })).body;
  /** Makes time pass for one run: what is fixed in a run can only be changed with its trigger off. */
  const age = async (id, minutes) => {
    await h.sql('ALTER TABLE verification_runs DISABLE TRIGGER USER');
    await h.sql('UPDATE verification_runs SET created_at = $2, checked_at = NULL WHERE id = $1', [id, new Date(Date.now() - minutes * 60_000).toISOString()]);
    await h.sql('ALTER TABLE verification_runs ENABLE TRIGGER USER');
  };
  const sync = async (id, session) => { await h.sql('UPDATE verification_runs SET checked_at = NULL WHERE id = $1 AND finished_at IS NULL', [id]); return (await post(`/api/verification-runs/${id}/sync`, {}, session)).body; };
  const cancel = (id, session) => post(`/api/verification-runs/${id}/cancel`, {}, session);
  /** A run that GitHub finished with these tests. */
  const finished = async tests => { const { id } = (await run()).body.run; hub.started(id, { status: 'completed', conclusion: 'success' }); hub.published(id, evidence(id, tests)); return (await sync(id)).run; };
  return { ...h, hub, plan, post, run, runs, age, sync, cancel, finished };
}
export const refused = (res, status, error) => assert.deepEqual([res.status, res.body?.error], [status, error], res.text);
export const github = h => h.net().calls.filter(c => c.url.startsWith('https://api.github.com'));
