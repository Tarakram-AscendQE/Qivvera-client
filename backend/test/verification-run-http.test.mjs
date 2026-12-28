/**
 * Running a plan's tests (spec/verification-workflow/SPEC-test-execution.md), with a stand-in for GitHub Actions. What each ending
 * of a test means is in run-rules.test.mjs, on real results; the cross-tenant negative is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { author2 } from './evaluation-http-fixture.mjs';
import { SECRETS, json, leaks } from './evaluation-fakes.mjs';
import { key } from './policy-mapping-fixture.mjs';
import { H1 } from './evaluation-agents-fixture.mjs';
import { COMMIT } from './coverage-fixture.mjs';
import { ran } from './github-actions-fixture.mjs';
import { PLANNED, ENVIRONMENT, SUGGESTED, approved, brokenRule, evidence, github, refused } from './verification-run-fixture.mjs';
import { ENVIRONMENT_CHECK } from '../server/evaluation/plan-rules.mjs';

const LONG_AGO = '2020-01-01T00:00:00Z';

test('run HTTP / from the start to what each test did', async t => {
  const h = await approved(t), requestKey = key();
  assert.deepEqual([(await h.runs()).canStart, (await h.runs()).latest], [true, null]);
  const started = await h.run({ requestKey });
  assert.equal(started.status, 201, started.text);
  const { run, notice } = started.body;
  assert.deepEqual([run.status, run.number, run.trial, run.headSha, run.automationCommit, notice], ['WAITING', 1, false, H1, COMMIT, null]);
  assert.deepEqual(h.hub.dispatches, [{ ref: 'main', inputs: { run_id: run.id, app_sha: H1, automation_sha: COMMIT,
    tests: JSON.stringify([PLANNED, ENVIRONMENT, SUGGESTED].map(x => ({ path: x.path, line: x.startLine }))) } }]);
  const again = await h.run({ requestKey });
  assert.deepEqual([again.status, again.body.replayed, again.body.run.id, h.hub.dispatches.length], [200, true, run.id, 1]);
  refused(await h.run(), 409, 'RUN_ACTIVE');

  assert.equal((await h.sync(run.id)).run.status, 'WAITING', 'GitHub does not list it yet');
  h.hub.started(run.id);
  const going = (await h.sync(run.id)).run;
  assert.deepEqual([going.status, going.step, going.githubUrl], ['RUNNING', 'Run the tests', 'https://github.com/acme/verifiers/actions/runs/77']);
  h.hub.started(run.id, { status: 'completed', conclusion: 'success' });
  h.hub.published(run.id, evidence(run.id, [ran(PLANNED, 'failed', [brokenRule]), ran(ENVIRONMENT), ran(SUGGESTED)]));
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
  assert.equal(github(h).length, before);
  for (const [path, method] of [[`/api/frozen-sets/${h.set.id}/runs`, 'GET'], [`/api/verification-runs/${id}`, 'GET'], [`/api/verification-runs/${id}/sync`, 'POST'], [`/api/verification-runs/${id}/cancel`, 'POST']])
    assert.equal((await h.call(path, { method, session: h.sessions.other, ...(method === 'POST' ? { data: {} } : {}) })).status, 403, `${path}: no role on the application`);
  // Nobody can send a result: sync takes no field at all, and there is no other route.
  h.hub.started(id);
  refused(await h.post(`/api/verification-runs/${id}/sync`, { status: 'COMPLETED', evidence: '{}' }), 400, 'UNKNOWN_FIELD');
  // Several people have the page open: GitHub is asked once.
  const asked = github(h).length;
  await h.sql('UPDATE verification_runs SET checked_at = NULL');
  await Promise.all([h.session, h.sessions.viewer, h.sessions.authority].map(s => h.post(`/api/verification-runs/${id}/sync`, {}, s)));
  assert.equal(github(h).slice(asked).filter(c => c.url.includes('/runs?')).length, 1);
});

test('run HTTP / nothing starts without an approved, current plan that has tests, or without the workflow file', async t => {
  const open = await approved(t, { approve: false });
  assert.equal((await open.runs()).startBlocked.code, 'PLAN_NOT_APPROVED');
  refused(await open.run(), 409, 'PLAN_NOT_APPROVED');
  const none = await approved(t, { save: h => ({ items: [{ obligationId: h.o.id, obligationVersion: h.o.version, scriptStatus: 'MISSING', scriptReason: 'None.', caseStatus: 'NOT_CHECKED', caseReason: 'x', matches: [] }] }) });
  assert.equal(none.plan.runProblem.code, 'NO_TEST_TO_RUN', 'said on the plan, before approval');
  refused(await none.run(), 409, 'NO_TEST_TO_RUN');

  const h = await approved(t);
  refused(await h.run({ digest: 'sha256:' + '0'.repeat(64) }), 409, 'PLAN_CHANGED');
  h.hub.workflow = null;
  const missing = await h.run();
  refused(missing, 409, 'WORKFLOW_MISSING');
  assert.match(missing.body.message, /qivvera-verification\.yml/);
  h.hub.workflow = { state: 'disabled_manually' };
  refused(await h.run(), 409, 'WORKFLOW_DISABLED');
  h.hub.workflow = { state: 'active' };
  h.hub.commit = 'f'.repeat(40);
  refused(await h.run(), 409, 'PLAN_STALE');
  assert.match((await h.runs()).startBlocked.message, /automation repository has a newer commit/, 'and the plan stays out of date');
  assert.deepEqual([(await h.sql('SELECT count(*)::int AS n FROM verification_runs'))[0].n, h.hub.dispatches.length], [0, 0]);
});

test('run HTTP / when GitHub does not answer the start, the run is looked for and never started again', async t => {
  const h = await approved(t);
  h.hub.dispatch = () => { throw new Error('connection reset'); };
  const lost = await h.run();
  assert.equal(lost.status, 201, lost.text);
  assert.match(lost.body.notice, /may or may not have started/);
  const { id } = lost.body.run;
  assert.equal(lost.body.run.status, 'WAITING');
  refused(await h.run(), 409, 'RUN_ACTIVE');
  h.hub.started(id);
  assert.equal((await h.sync(id)).run.status, 'RUNNING');
  assert.equal(h.hub.dispatches.length, 1);

  const clear = await approved(t);
  clear.hub.dispatch = () => json(403, { message: 'Resource not accessible' });
  const no = (await clear.run()).body.run;
  assert.deepEqual([no.status, no.failure.code, /Actions: read and write/.test(no.failure.message)], ['FAILED', 'NOT_STARTED', true]);
  assert.equal((await clear.runs()).canStart, true, 'a refusal is certain, so another run may start');
});

test('run HTTP / results that nobody was waiting for are read, not timed out', async t => {
  const h = await approved(t);
  const { id } = (await h.run()).body.run;
  h.hub.started(id, { status: 'completed', conclusion: 'success' });
  h.hub.published(id, evidence(id));
  await h.age(id, 600);
  assert.equal((await h.sync(id)).run.status, 'COMPLETED');
});

test('run HTTP / a run without results ends with its reason', async t => {
  const h = await approved(t);
  const next = async () => { h.hub.runs = []; h.hub.checks = []; return (await h.run()).body.run.id; };
  const failure = r => [r.run.status, r.run.failure?.code];
  const late = await next();
  h.hub.started(late);
  await h.age(late, 31);
  h.hub.down = true;
  const unread = await h.sync(late);
  assert.deepEqual([unread.run.status, /GitHub/.test(unread.notice)], ['WAITING', true], 'not timed out while GitHub cannot be asked');
  h.hub.down = false;
  assert.deepEqual([failure(await h.sync(late)), h.hub.cancels], [['TIMED_OUT', 'RUN_TIMED_OUT'], [77]]);

  const never = await next();
  await h.age(never, 31);
  assert.deepEqual(failure(await h.sync(never)), ['TIMED_OUT', 'RUN_TIMED_OUT']);

  const broken = await next();
  h.hub.started(broken, { status: 'completed', conclusion: 'failure' });
  assert.equal((await h.sync(broken)).run.status, 'WAITING', 'its results may still be on their way');
  h.hub.started(broken, { status: 'completed', conclusion: 'failure', updated_at: LONG_AGO });
  assert.deepEqual(failure(await h.sync(broken)), ['FAILED', 'RUN_FAILED']);

  const problem = await next();
  h.hub.started(problem);
  h.hub.published(problem, { problem: 'The application did not build or start at this commit.' });
  assert.equal((await h.sync(problem)).run.failure.message, 'The application did not build or start at this commit.');

  const tampered = await next();
  h.hub.started(tampered);
  h.hub.published(tampered, { ...evidence(tampered), sha256: '0'.repeat(64) });
  assert.match((await h.sync(tampered)).run.failure.message, /SHA-256/);

  const moved = await next();
  h.hub.started(moved, { head_sha: 'f'.repeat(40) });
  h.hub.published(moved, evidence(moved));
  assert.match((await h.sync(moved)).run.failure.message, /newer commit of the automation repository/);

  const foreign = await next();
  h.hub.started(foreign);
  h.hub.published(foreign, evidence(foreign), { app: { slug: 'somebody-else' } });
  assert.equal((await h.sync(foreign)).run.status, 'RUNNING', 'only what GitHub Actions wrote is read');
  assert.equal((await h.sql('SELECT count(*)::int AS n FROM verification_evidence'))[0].n, 0);
});

test('run HTTP / cancelling keeps results that already exist', async t => {
  const h = await approved(t);
  const first = (await h.run()).body.run.id;
  h.hub.started(first);
  const asked = await h.cancel(first);
  assert.deepEqual([asked.body.run.status, !!asked.body.run.cancelRequestedBy, h.hub.cancels], ['RUNNING', true, [77]], 'it ends when GitHub has stopped it');
  assert.equal((await h.runs()).canCancel, false);
  h.hub.started(first, { status: 'completed', conclusion: 'cancelled', updated_at: LONG_AGO });
  assert.equal((await h.sync(first)).run.status, 'CANCELLED');
  refused(await h.cancel(first), 409, 'RUN_ENDED');

  h.hub.runs = [];
  const second = (await h.run()).body.run.id;
  h.hub.started(second, { status: 'completed', conclusion: 'success' });
  h.hub.published(second, evidence(second, [ran(PLANNED, 'failed', [brokenRule]), ran(ENVIRONMENT)]));
  const kept = (await h.cancel(second)).body.run;
  assert.deepEqual([kept.status, kept.counts.failed], ['COMPLETED', 1], 'the failure is not hidden');
});

test('run HTTP / a later pass does not erase an earlier failure, and ended runs never change', async t => {
  const h = await approved(t);
  await h.finished([ran(PLANNED, 'failed', [brokenRule]), ran(ENVIRONMENT)]);
  const second = await h.finished([ran(PLANNED), ran(ENVIRONMENT)]);
  const seen = await h.runs();
  assert.deepEqual(seen.history.map(r => [r.number, r.counts.passed, r.counts.failed]), [[2, 1, 0], [1, 0, 1]]);
  assert.deepEqual(seen.earlierFailures.map(f => [f.number, f.title]), [[1, PLANNED.title]]);
  const calls = github(h).length;
  await h.sync(second.id);
  assert.equal(github(h).length, calls, 'an ended run is not asked about again');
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
  const { id } = (await h.run()).body.run;
  const changed = await h.post(`/api/plans/${h.plan.id}/versions`, { requestKey: key(), digest: h.plan.digest, changes: [{ op: 'SET_SUITE', path: SUGGESTED.path, startLine: SUGGESTED.startLine, included: false }] });
  assert.equal(changed.status, 201, changed.text);
  h.hub.started(id);
  h.hub.published(id, evidence(id));
  const { run } = await h.sync(id);
  assert.deepEqual([run.status, run.planVersion, run.counts.passed], ['COMPLETED', 1, 1]);
  assert.equal((await h.runs()).startBlocked.code, 'PLAN_NOT_APPROVED');
});

test('run HTTP / the Authors who were not looking are told once that a run ended; a trial says so', async t => {
  const h = await approved(t, { action: 'REMOVE' });
  await h.grant(author2, 'AUTHOR');
  const run = await h.finished([ran(PLANNED), ran(ENVIRONMENT)]);
  assert.equal(run.trial, true);
  const notes = async s => (await h.notes(s)).notifications.filter(n => n.kind === 'RUN_ENDED');
  assert.equal((await notes(h.session)).length, 0);
  const [note, ...more] = await notes(h.sessions.other);
  assert.deepEqual([note.ref, note.message, more.length], [h.set.id, 'Trial test run 1 for pull request #6 ended. Of 1 planned test: 1 passed, 0 failed at their check, 0 did neither.', 0]);
});
