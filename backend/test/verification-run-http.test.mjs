/**
 * Running a plan's tests over HTTP (spec/verification-workflow/SPEC-test-execution.md). The worker is a stand-in: how it takes a run, holds it
 * and ends it is in run-queue.test.mjs. What each ending of a test means is in run-rules.test.mjs, on real results; the cross-tenant negative
 * is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { author2 } from './evaluation-http-fixture.mjs';
import { SECRETS, leaks } from './evaluation-fakes.mjs';
import { key } from './policy-mapping-fixture.mjs';
import { H1 } from './evaluation-agents-fixture.mjs';
import { COMMIT } from './coverage-fixture.mjs';
import { ran } from './run-facts-fixture.mjs';
import { PLANNED, ENVIRONMENT, SUGGESTED, approved, brokenRule, failing, github, passing, refused } from './verification-run-fixture.mjs';
import { ENVIRONMENT_CHECK } from '../server/evaluation/plan-rules.mjs';

test('run HTTP / from the start to what each test did', async t => {
  const h = await approved(t), requestKey = key();
  assert.deepEqual([(await h.runs()).canStart, (await h.runs()).latest], [true, null]);
  const started = await h.run({ requestKey });
  assert.equal(started.status, 201, started.text);
  const { run } = started.body;
  assert.deepEqual([run.status, run.number, run.trial, run.headSha, run.automationCommit], ['WAITING', 1, false, H1, COMMIT]);
  assert.deepEqual(run.asked.map(x => [x.path, x.line]), [PLANNED, ENVIRONMENT, SUGGESTED].map(x => [x.path, x.startLine]));
  const again = await h.run({ requestKey });
  assert.deepEqual([again.status, again.body.replayed, again.body.run.id, (await h.runs()).history.length], [200, true, run.id, 1]);
  refused(await h.run(), 409, 'RUN_ACTIVE');

  await h.finish(failing);
  const done = (await h.sync(run.id, h.sessions.viewer)).run;
  assert.deepEqual([done.status, done.step, done.failure], ['COMPLETED', null, null]);
  assert.deepEqual(done.counts, { tests: 1, passed: 0, failed: 1, notReached: 0, skipped: 0, missing: 0 }, 'only the planned test is counted');
  assert.deepEqual(done.results.tests.map(x => [x.title, x.outcome, x.environment, x.planned]),
    [[PLANNED.title, 'FAILED_AT_CHECK', false, true], [ENVIRONMENT_CHECK, 'PASSED', true, false], [SUGGESTED.title, 'PASSED', false, false]]);
  assert.match(done.results.tests[0].times[0].errors[0].message, /Received: 200/);
  assert.deepEqual(done.lines, [{ obligationId: h.o.id, title: h.o.title, action: 'RUN', mode: null, tests: [{ path: PLANNED.path, line: PLANNED.startLine }] }]);
  assert.doesNotMatch(JSON.stringify(done), /"READY"|NOT_READY/);
  const calls = github(h);
  assert.deepEqual([...new Set(calls.map(c => c.init.headers.Authorization))].sort(), [`Bearer ${SECRETS.aut}`, `Bearer ${SECRETS.dev}`].sort());
  assert.ok(calls.every(c => (c.init.method ?? 'GET') === 'GET'), 'GitHub is only read');
  assert.deepEqual(leaks(JSON.stringify([done, await h.runs()])), []);
});

test('run HTTP / everyone on the application reads and refreshes; only an Author starts or cancels; reading asks nobody', async t => {
  const h = await approved(t);
  for (const who of ['authority', 'viewer']) refused(await h.run({}, h.sessions[who]), 403, 'FORBIDDEN');
  const { id } = (await h.run()).body.run;
  for (const who of ['authority', 'viewer']) {
    refused(await h.cancel(id, h.sessions[who]), 403, 'FORBIDDEN');
    const seen = await h.runs(h.sessions[who]);
    assert.deepEqual([seen.latest.id, seen.canStart, seen.canCancel], [id, false, false], who);
  }
  const before = github(h).length;
  await h.runs();
  assert.equal((await h.call(`/api/verification-runs/${id}`, { session: h.sessions.viewer })).body.id, id);
  for (const [path, method] of [[`/api/frozen-sets/${h.set.id}/runs`, 'GET'], [`/api/verification-runs/${id}`, 'GET'], [`/api/verification-runs/${id}/sync`, 'POST'], [`/api/verification-runs/${id}/cancel`, 'POST']])
    assert.equal((await h.call(path, { method, session: h.sessions.other, ...(method === 'POST' ? { data: {} } : {}) })).status, 403, `${path}: no role on the application`);
  // Nobody can send a result: sync takes no field at all, and there is no other route.
  refused(await h.post(`/api/verification-runs/${id}/sync`, { status: 'COMPLETED', evidence: '{}' }), 400, 'UNKNOWN_FIELD');
  assert.equal((await h.sync(id, h.sessions.viewer)).run.status, 'WAITING');
  assert.equal(github(h).length, before);
});

test('run HTTP / nothing starts without an approved, current plan that has tests', async t => {
  const open = await approved(t, { approve: false });
  assert.equal((await open.runs()).startBlocked.code, 'PLAN_NOT_APPROVED');
  refused(await open.run(), 409, 'PLAN_NOT_APPROVED');
  const none = await approved(t, { save: h => ({ items: [{ obligationId: h.o.id, obligationVersion: h.o.version, scriptStatus: 'MISSING', scriptReason: 'None.', caseStatus: 'NOT_CHECKED', caseReason: 'x', matches: [] }] }) });
  assert.equal(none.plan.runProblem.code, 'NO_TEST_TO_RUN', 'said on the plan, before approval');
  refused(await none.run(), 409, 'NO_TEST_TO_RUN');

  const h = await approved(t);
  refused(await h.run({ digest: 'sha256:' + '0'.repeat(64) }), 409, 'PLAN_CHANGED');
  h.hub.commit = 'f'.repeat(40);
  refused(await h.run(), 409, 'PLAN_STALE');
  assert.match((await h.runs()).startBlocked.message, /automation repository has a newer commit/, 'and the plan stays out of date');
  assert.equal((await h.sql('SELECT count(*)::int AS n FROM verification_runs'))[0].n, 0);
});

test('run HTTP / a later pass does not erase an earlier failure, and ended runs never change', async t => {
  const h = await approved(t);
  await h.finished([ran(PLANNED, 'failed', [brokenRule]), ran(ENVIRONMENT)]);
  const second = await h.finished([ran(PLANNED), ran(ENVIRONMENT)]);
  const seen = await h.runs();
  assert.deepEqual(seen.history.map(r => [r.number, r.counts.passed, r.counts.failed]), [[2, 1, 0], [1, 0, 1]]);
  assert.deepEqual(seen.earlierFailures.map(f => [f.number, f.title]), [[1, PLANNED.title]]);
  assert.deepEqual((await h.sync(second.id)).run, second);
  for (const sql of ["UPDATE verification_runs SET status = 'CANCELLED'", 'DELETE FROM verification_runs']) await assert.rejects(h.sql(sql), /RUN_IS_FINAL/, sql);
  for (const sql of ["UPDATE verification_evidence SET body = '{}'", 'DELETE FROM verification_evidence']) await assert.rejects(h.sql(sql), /EVIDENCE_IS_FINAL/, sql);
});

test('run HTTP / no test counts when the right version was not running', async t => {
  const h = await approved(t);
  const run = await h.finished([ran(PLANNED), ran(ENVIRONMENT, 'failed', [brokenRule])]);
  assert.deepEqual([run.status, run.counts, /no test of this run counts/.test(run.problem)], ['COMPLETED', null, true]);
  assert.deepEqual((await h.runs()).earlierFailures, []);
});

test('run HTTP / the results stay with the plan version they were for when the plan is changed during the run', async t => {
  const h = await approved(t);
  const { id } = (await h.run()).body.run, held = await h.take();
  const changed = await h.post(`/api/plans/${h.plan.id}/versions`, { requestKey: key(), digest: h.plan.digest, changes: [{ op: 'SET_SUITE', path: SUGGESTED.path, startLine: SUGGESTED.startLine, included: false }] });
  assert.equal(changed.status, 201, changed.text);
  await h.finish(passing, held);
  const { run } = await h.sync(id);
  assert.deepEqual([run.status, run.planVersion, run.counts.passed], ['COMPLETED', 1, 1]);
  assert.equal((await h.runs()).startBlocked.code, 'PLAN_NOT_APPROVED');
});

test('run HTTP / every Author is told once that a run ended; a trial says so', async t => {
  const h = await approved(t, { action: 'REMOVE' });
  await h.grant(author2, 'AUTHOR');
  const run = await h.finished([ran(PLANNED), ran(ENVIRONMENT)]);
  assert.equal(run.trial, true);
  for (const session of [h.session, h.sessions.other]) {
    const [note, ...more] = (await h.notes(session)).notifications.filter(n => n.kind === 'RUN_ENDED');
    assert.deepEqual([note.ref, note.message, more.length], [h.set.id, 'Trial test run 1 for pull request #6 ended. Of 1 planned test: 1 passed, 0 failed at their check, 0 did neither.', 0]);
  }
});
