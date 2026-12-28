/**
 * The run's record between the page, the execution worker and the database (spec/verification-workflow/SPEC-execution-worker.md). The worker
 * itself is a stand-in here: what matters is who may take a run, who may store its results, and that every run ends once.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { SECRETS, leaks } from './evaluation-fakes.mjs';
import { author2 } from './evaluation-http-fixture.mjs';
import { H1 } from './evaluation-agents-fixture.mjs';
import { COMMIT } from './coverage-fixture.mjs';
import { ran } from './run-facts-fixture.mjs';
import { PLANNED, ENVIRONMENT, SUGGESTED, WORKER, STEPS, IMAGES, approved, brokenRule, facts, refused, saveSteps, workerOf } from './verification-run-fixture.mjs';
import { openEvaluationService } from '../server/evaluation/service.mjs';
import { TEST_SCHEMA } from './postgres-fixture-database.mjs';

/** A first run that waits for a worker. */
const waiting = async t => { const h = await approved(t); return { ...h, first: (await h.run()).body.run }; };

test('RUN QUEUE / a run waits for the worker, is taken once, and its results are stored with the images and the log', async t => {
  const h = await waiting(t), { queue } = h;
  assert.deepEqual([h.first.status, h.first.taken], ['WAITING', false]);
  const { lease, job } = await queue.claim(WORKER);
  assert.deepEqual(job, { runId: h.first.id, tenant: 'test', applicationId: h.appId, headSha: H1, automationCommit: COMMIT, steps: STEPS,
    tests: [PLANNED, ENVIRONMENT, SUGGESTED].map(x => ({ path: x.path, line: x.startLine })), development: { repository: 'acme/app', token: SECRETS.dev },
    automation: { repository: 'acme/verifiers', repositoryId: 3, branch: 'main', token: SECRETS.aut } });
  assert.equal(await queue.claim('worker-0002'), null, 'nobody else gets it');
  assert.deepEqual(await queue.renew({ runId: job.runId, lease, step: 'Installing the tests', log: 'npm ci' }), { cancelled: false });
  const going = (await h.runs(h.sessions.viewer)).latest;
  assert.deepEqual([going.status, going.step, going.log, going.taken], ['RUNNING', 'Installing the tests', 'npm ci', true]);
  const done = await queue.finish({ runId: job.runId, lease, facts: facts(job.runId, [ran(PLANNED, 'failed', [brokenRule]), ran(ENVIRONMENT)]), images: IMAGES, log: 'all of it' });
  assert.deepEqual(done, { status: 'COMPLETED', notice: null });
  const { latest } = await h.runs();
  assert.deepEqual([latest.status, latest.step, latest.log, latest.counts.failed], ['COMPLETED', null, 'all of it', 1]);
  const [result] = await h.sql('SELECT disposition, body FROM verification_results');
  assert.equal(result.disposition, 'NOT_READY');
  assert.deepEqual(JSON.parse(result.body).run.startSteps, { version: 1, digest: h.steps.digest });
  assert.deepEqual(JSON.parse(result.body).run.images, IMAGES);
  assert.equal((await h.notes(h.session)).notifications.filter(n => n.kind === 'RESULT_READY').length, 1, 'whoever started it was not waiting at the page, so they are told too');
  const stored = JSON.stringify(await h.sql('SELECT * FROM verification_runs'));
  assert.deepEqual([leaks(stored), stored.includes(lease)], [[], false], 'no token and no lease in the database');
});

test('RUN QUEUE / without its lease a worker can store nothing', async t => {
  const h = await waiting(t), { queue } = h, { lease, job } = await queue.claim(WORKER), { runId } = job;
  const everything = async (l, why) => {
    assert.equal(await queue.renew({ runId, lease: l, step: 'x', log: 'x' }), null, why);
    assert.equal(await queue.finish({ runId, lease: l, facts: facts(runId), images: IMAGES, log: 'x' }), null, why);
    assert.equal(await queue.fail({ runId, lease: l, message: 'x', log: 'x' }), false, why);
    assert.equal((await h.sql('SELECT count(*)::int AS n FROM verification_evidence'))[0].n, 0, why);
  };
  await everything('0'.repeat(64), 'another worker\'s');
  await h.past(runId, 'lease_until', 0);
  await everything(lease, 'expired, although nobody has ended the run yet');
  assert.equal((await h.runs()).latest.status, 'RUNNING', 'reading changes nothing');
  const ended = (await h.sync(runId, h.sessions.viewer)).run;
  assert.deepEqual([ended.status, ended.failure.code], ['FAILED', 'WORKER_STOPPED']);
  await everything(lease, 'ended');
  assert.equal(await queue.claim(WORKER), null, 'it is not run again by itself');
  assert.equal((await h.run()).status, 201, 'and the frozen set is free again');
});

test('RUN QUEUE / a worker that hangs cannot hold a run for ever', async t => {
  const h = await waiting(t), { lease, job } = await h.queue.claim(WORKER);
  await h.past(job.runId, 'claimed_at', 46);
  assert.equal(await h.queue.renew({ runId: job.runId, lease, step: 'x', log: 'x' }), null);
});

test('RUN QUEUE / a run nobody takes ends after 30 minutes, whoever looks first', async t => {
  const h = await waiting(t);
  await h.past(h.first.id, 'created_at', 29);
  assert.equal((await h.sync(h.first.id)).run.status, 'WAITING');
  await h.past(h.first.id, 'created_at', 31);
  const seen = (await h.sync(h.first.id)).run;
  assert.deepEqual([seen.status, seen.failure.code], ['TIMED_OUT', 'NO_WORKER']);
  const second = (await h.run()).body.run;
  await h.past(second.id, 'created_at', 31);
  assert.equal(await h.queue.claim(WORKER), null, 'the worker ends it and does not run it: the person has long gone');
  const third = (await h.run()).body.run;
  await h.past(third.id, 'created_at', 31);
  const fourth = await h.run();
  assert.equal(fourth.status, 201, 'starting again ends it as well');
  assert.deepEqual((await h.runs()).history.map(r => r.status), ['WAITING', 'TIMED_OUT', 'TIMED_OUT', 'TIMED_OUT']);
});

test('RUN QUEUE / cancelling: at once while it waits, through the worker while it runs, and never over results', async t => {
  const h = await waiting(t), { queue } = h;
  const gone = (await h.cancel(h.first.id)).body.run;
  assert.deepEqual([gone.status, gone.cancelRequestedBy !== null], ['CANCELLED', true]);
  refused(await h.cancel(h.first.id), 409, 'RUN_ENDED');
  assert.equal(await queue.claim(WORKER), null);

  const next = async () => { await h.run(); const claimed = await queue.claim(WORKER); assert.equal((await h.cancel(claimed.job.runId)).body.run.status, 'RUNNING'); return claimed; };
  const one = await next();
  assert.deepEqual(await queue.renew({ runId: one.job.runId, lease: one.lease, step: 'x', log: '' }), { cancelled: true });
  assert.equal(await queue.fail({ runId: one.job.runId, lease: one.lease, message: 'stopped', log: 'so far' }), true);
  assert.deepEqual([(await h.runs()).latest.status, (await h.runs()).latest.log], ['CANCELLED', 'so far']);
  const two = await next();
  assert.equal((await queue.finish({ runId: two.job.runId, lease: two.lease, facts: facts(two.job.runId, [ran(PLANNED, 'failed', [brokenRule]), ran(ENVIRONMENT)]), images: IMAGES, log: '' })).status, 'COMPLETED');
  assert.equal((await h.runs()).latest.counts.failed, 1, 'the failure is not hidden');
  const three = await next();
  await h.past(three.job.runId, 'lease_until', 0);
  assert.equal((await h.sync(three.job.runId)).run.status, 'CANCELLED', 'its worker disappeared');
});

test('RUN QUEUE / results that do not belong to the run are not evidence', async t => {
  const h = await waiting(t);
  await h.cancel(h.first.id);
  for (const [bad, why] of [
    [id => facts(randomUUID()), /do not belong/], [() => 'not json', /expected form/], [() => null, /expected form/], [id => ' '.repeat(70_000), /expected form/],
    [id => facts(id).replaceAll(H1, 'f'.repeat(40)), /another commit of the application/], [id => facts(id).replaceAll(COMMIT, 'f'.repeat(40)), /another commit of the automation/],
    [id => facts(id, [ran({ ...PLANNED, startLine: 99 })]), /not asked for/]]) {
    await h.run();
    const { lease, job } = await h.queue.claim(WORKER);
    assert.equal((await h.queue.finish({ runId: job.runId, lease, facts: bad(job.runId), images: IMAGES, log: '' })).status, 'FAILED');
    assert.match((await h.runs()).latest.failure.message, why);
  }
  assert.equal((await h.sql('SELECT count(*)::int AS n FROM verification_evidence'))[0].n, 0);
});

test('RUN QUEUE / nothing starts without approved start steps, and damaged ones are never used', async t => {
  const h = await approved(t, { steps: false });
  assert.equal((await h.runs()).startBlocked.code, 'START_STEPS_MISSING');
  refused(await h.run(), 409, 'START_STEPS_MISSING');
  await saveSteps(h);
  assert.equal((await h.run()).status, 201);
  for (const sql of ["UPDATE application_start_steps SET version = 9", 'DELETE FROM application_start_steps']) await assert.rejects(h.sql(sql), /START_STEPS_ARE_FINAL/, sql);
  await assert.rejects(saveSteps(h, { version: 2, digest: 'sha256:' + '0'.repeat(64) }), /check constraint/);
  // Steps that today's rules refuse: the run that already waits ends with the reason, and no other starts.
  await saveSteps(h, { version: 2, steps: { ...STEPS, format: 'older' } });
  const { id } = (await h.runs()).latest;
  await h.cancel(id);
  assert.equal((await h.runs()).startBlocked.code, 'START_STEPS_INVALID');
});

test('RUN QUEUE / a token that can no longer be read ends the run with the reason', async t => {
  const h = await waiting(t);
  await h.sql("UPDATE application_integrations SET key_id = 'k:0000000000000000' WHERE kind = 'GITHUB_AUTOMATION'");
  assert.deepEqual(await h.queue.claim(WORKER), { ended: h.first.id });
  const { latest } = await h.runs();
  assert.deepEqual([latest.status, /encryption key/.test(latest.failure.message)], ['FAILED', true]);
});

test('RUN QUEUE / two workers at the same moment take one run once, and the database keeps who took it', async t => {
  const h = await waiting(t);
  // Another worker is just taking it (its transaction is still open): this one does not wait for it and does not take it.
  await h.db.transaction(async c => {
    await c.query('SELECT 1 FROM verification_runs WHERE id = $1 FOR UPDATE', [h.first.id]);
    const outcome = await Promise.race([h.queue.claim(WORKER), new Promise(done => setTimeout(done, 5000, 'waited'))]);
    assert.equal(outcome, null);
  });
  const all = await Promise.all(['worker-0001', 'worker-0002', 'worker-0003'].map(w => h.queue.claim(w)));
  assert.equal(all.filter(Boolean).length, 1);
  for (const sql of ["UPDATE verification_runs SET worker_id = 'worker-0009'", `UPDATE verification_runs SET lease_hash = '${'0'.repeat(64)}'`, "UPDATE verification_runs SET runner = 'GITHUB'", 'UPDATE verification_runs SET start_steps_id = NULL'])
    await assert.rejects(h.sql(sql), /RUN_IDENTITY_IS_FIXED/, sql);
  await assert.rejects(h.sql("UPDATE verification_runs SET status = 'COMPLETED', finished_at = 'now'"), /RUN_HAS_NO_EVIDENCE/);
});

test('RUN QUEUE / the web server has no way to the queue, and everybody else is told when a run ends', async t => {
  const h = await waiting(t);
  await h.grant(author2, 'AUTHOR');
  const web = await openEvaluationService({ database: h.database, secretEnv: { QIVVERA_CREDENTIAL_KEY: h.credentialKey } });
  t.after(() => web.close());
  assert.equal(web.runQueue, undefined);
  const { lease, job } = await h.queue.claim(WORKER);
  await h.queue.fail({ runId: job.runId, lease, message: 'The application did not start.', log: 'boom' });
  for (const s of [h.session, h.sessions.other]) {
    const notes = (await h.notes(s)).notifications.filter(n => n.kind === 'RUN_ENDED');
    assert.deepEqual(notes.map(n => n.message), ['Test run 1 for pull request #6 ended without usable results. The application did not start.']);
  }
});

test('RUN QUEUE / a run left over from GitHub Actions is ended by whoever looks at it next, and keeps nothing from starting', async t => {
  const h = await waiting(t);
  await h.finish();
  const left = async number => { const id = randomUUID(); await h.sql(`INSERT INTO verification_runs (id, frozen_set_id, number, plan_id, plan_digest, trial, head_sha, automation_commit, automation_repository, asked, status,
    request_key, created_by, created_at, runner) SELECT $1, frozen_set_id, $2, plan_id, plan_digest, trial, head_sha, automation_commit, automation_repository, asked, 'WAITING', $1, created_by, created_at, 'GITHUB'
    FROM verification_runs WHERE number = 1`, [id, number]); return id; };
  const seen = (await h.sync(await left(2))).run;
  assert.deepEqual([seen.status, seen.failure.code], ['FAILED', 'RUNNER_GONE']);
  await left(3);
  assert.equal(await h.queue.claim(WORKER), null, 'the worker does not take it');
  await left(4);
  assert.equal((await h.run()).status, 201);
  assert.deepEqual((await h.runs()).history.map(r => r.failure?.code ?? r.status), ['WAITING', 'RUNNER_GONE', 'RUNNER_GONE', 'RUNNER_GONE', 'COMPLETED']);
});

/** A database login with exactly the rights of one of the templates, and where it connects. */
async function loginWith(t, h, template, placeholder, more = () => '') {
  const role = `${placeholder}_${randomUUID().slice(0, 8)}`, password = randomUUID(), owner = new pg.Pool({ connectionString: h.database.connectionString, max: 1 });
  t.after(async () => { await owner.query(`DROP OWNED BY ${role}`); await owner.query(`DROP ROLE ${role}`); await owner.end(); });
  await owner.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
  const sql = readFileSync(new URL(`../server/evaluation/${template}`, import.meta.url), 'utf8').replaceAll(placeholder, role);
  await owner.query(`SET search_path = ${TEST_SCHEMA}; GRANT USAGE ON SCHEMA ${TEST_SCHEMA} TO ${role}; ${sql}; ${more(role)}`);
  const url = new URL(h.database.connectionString);
  url.username = role; url.password = password;
  return { connectionString: url.toString() };
}

test('RUN QUEUE / the worker\'s own database login can do its whole job and nothing else', async t => {
  const h = await waiting(t), { queue, sql: as } = await workerOf(t, h, await loginWith(t, h, 'execution-permissions.sql', 'qivvera_execution'));
  const { lease, job } = await queue.claim(WORKER);
  assert.ok(await queue.renew({ runId: job.runId, lease, step: 'x', log: 'x' }));
  assert.equal((await queue.finish({ runId: job.runId, lease, facts: facts(job.runId), images: IMAGES, log: 'x' })).status, 'COMPLETED');
  assert.equal((await h.sql('SELECT count(*)::int AS n FROM verification_results'))[0].n, 1, 'with the result');
  await h.run();
  const second = await queue.claim(WORKER);
  assert.equal(await queue.fail({ runId: second.job.runId, lease: second.lease, message: 'x', log: 'x' }), true);
  for (const statement of ["INSERT INTO verification_runs (id) VALUES ('x')", 'SELECT password_hash FROM workspace_users', 'SELECT * FROM ai_processing_consents', "UPDATE verification_runs SET created_by = 'x'",
    "INSERT INTO application_start_steps (id) VALUES ('x')", "UPDATE application_integrations SET config = '{}'", 'DELETE FROM verification_evidence', 'SELECT * FROM policy_mapping_rounds', 'SELECT * FROM start_steps_proposals'])
    await assert.rejects(as(statement), /permission denied/, statement);
});

test('RUN QUEUE / the web server\'s own database login starts, cancels and ends runs, and can save neither evidence nor anything of the worker', async t => {
  // What the core workflow's own templates give the web login, as far as a run needs it.
  const h = await waiting(t), login = await loginWith(t, h, 'permissions.sql', 'qivvera_web', role => `GRANT SELECT ON applications, activity, workspace_users TO ${role}`);
  const web = await openEvaluationService({ database: { ...h.database, ...login }, fetchFn: (u, i) => h.net().fetchFn(u, i), secretEnv: { QIVVERA_CREDENTIAL_KEY: h.credentialKey } });
  t.after(() => web.close());
  const { sql: as } = await workerOf(t, h, login), author = { email: h.first.createdBy, roles: [] };
  assert.equal((await web.cancelVerificationRun(h.first.id, {}, author)).run.status, 'CANCELLED');
  const { run } = await web.startVerificationRun(h.plan.id, { requestKey: 'weblogin0001', digest: h.plan.digest }, author);
  assert.equal((await web.approveStartSteps(h.appId, { requestKey: 'webloginsteps1', after: 1, steps: STEPS }, author)).version, 2);
  await h.take();
  await h.past(run.id, 'lease_until', 0);
  assert.equal((await web.syncVerificationRun(run.id, {}, author)).run.failure.code, 'WORKER_STOPPED');
  for (const statement of ["INSERT INTO verification_evidence VALUES ('x', '{}', 'x', 'x')", "UPDATE verification_runs SET worker_id = 'worker-0009'", 'UPDATE verification_runs SET lease_until = NULL', "UPDATE verification_runs SET log = 'x'",
    "UPDATE application_start_steps SET version = 2", "UPDATE start_steps_proposals SET asked_by = 'x'"]) await assert.rejects(as(statement), /permission denied/, statement);
});
