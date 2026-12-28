/**
 * An application's start steps over HTTP (spec/verification-workflow/SPEC-execution-worker.md): any role reads them, an Author approves a new
 * version of them, and nobody can overwrite one. The rules for the steps themselves are in execution-start-steps.test.mjs; the cross-tenant
 * negative is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, author, author2, authority, viewer, registration } from './evaluation-http-fixture.mjs';
import { key } from './policy-mapping-fixture.mjs';
import { STEPS, saveSteps, refused } from './verification-run-fixture.mjs';

const changed = change => { const steps = structuredClone(STEPS); change(steps.application, steps.tests); return steps; };

async function registered(t) {
  const h = await fixture(t), session = await h.login(author);
  const app = await h.call('/api/registrations', { method: 'POST', session, data: registration() });
  assert.equal(app.status, 201, app.text);
  const appId = app.body.application.id, path = `/api/applications/${appId}/start-steps`;
  const give = async (account, role) => h.sql(`INSERT INTO application_roles (application_id, user_id, role, granted_by, granted_at)
    SELECT $1, id, $3, 'operator@example.test', $4 FROM workspace_users WHERE email = $2`, [appId, account.email, role, new Date().toISOString()]);
  const read = async (who = session) => h.call(path, { session: who });
  const approve = (over = {}, who = session) => h.call(path, { method: 'POST', session: who, data: { requestKey: key(), after: 0, steps: STEPS, ...over } });
  const stored = () => h.sql('SELECT version, approved_by FROM application_start_steps ORDER BY version');
  return { ...h, session, appId, path, give, read, approve, stored };
}

test('START STEPS / none yet: the page says so and what can be chosen, and reading writes nothing', async t => {
  const h = await registered(t), { status, body } = await h.read();
  assert.equal(status, 200);
  assert.deepEqual(body, { applicationId: h.appId, version: 0, latest: null, problem: null, canApprove: true,
    choices: { format: 'qivvera.start-steps/1', nodeVersions: [20, 22, 24], databases: ['postgres:15', 'postgres:16', 'postgres:17'], placeholders: ['commit', 'commit_short', 'database_url', 'log_file', 'app_url'] } });
  assert.deepEqual(await h.stored(), []);
});

test('START STEPS / an Author approves them; each change is a new version, and the earlier one stays as it was', async t => {
  const h = await registered(t), first = await h.approve();
  assert.equal(first.status, 201, first.text);
  assert.deepEqual([first.body.version, first.body.latest.version, first.body.latest.approvedBy, first.body.latest.steps], [1, 1, author.email, STEPS]);
  assert.match(first.body.latest.digest, /^sha256:[0-9a-f]{64}$/);
  const steps = changed(a => { a.port = 4000; }), second = await h.approve({ after: 1, steps });
  assert.equal(second.status, 201, second.text);
  assert.deepEqual((await h.read()).body.latest, second.body.latest);
  assert.deepEqual([second.body.version, second.body.latest.steps.application.port], [2, 4000]);
  assert.deepEqual((await h.stored()).map(r => Number(r.version)), [1, 2]);
  assert.equal(JSON.parse((await h.sql('SELECT steps FROM application_start_steps WHERE version = 1'))[0].steps).application.port, 3000);
});

test('START STEPS / a repeated request is answered with what it stored; its key with other steps or by someone else is refused', async t => {
  const h = await registered(t), requestKey = key(), first = await h.approve({ requestKey });
  const again = await h.approve({ requestKey });
  assert.deepEqual([again.status, again.body.replayed, again.body.latest], [200, true, first.body.latest]);
  refused(await h.approve({ requestKey, steps: changed(a => { a.port = 4000; }) }), 409, 'REQUEST_KEY_REUSED');
  await h.give(author2, 'AUTHOR');
  refused(await h.approve({ requestKey }, await h.login(author2)), 409, 'REQUEST_KEY_REUSED');
  assert.equal((await h.stored()).length, 1);
});

test('START STEPS / a page that showed an older version cannot replace a newer one, also when two approve at the same moment', async t => {
  const h = await registered(t);
  const both = await Promise.all([h.approve(), h.approve({ steps: changed(a => { a.port = 4000; }) })]);
  assert.deepEqual(both.map(r => r.status).sort(), [201, 409]);
  refused(both.find(r => r.status === 409), 409, 'START_STEPS_CHANGED');
  refused(await h.approve({ after: 0 }), 409, 'START_STEPS_CHANGED');
  refused(await h.approve({ after: 2 }), 409, 'START_STEPS_CHANGED');
  assert.equal((await h.stored()).length, 1);
});

test('START STEPS / every role reads them and only an Author approves; without a role nothing is shown', async t => {
  const h = await registered(t), other = await h.login(author2), policy = await h.login(authority), looking = await h.login(viewer);
  refused(await h.read(other), 403, 'FORBIDDEN');
  refused(await h.approve({}, other), 403, 'FORBIDDEN');
  await h.give(authority, 'POLICY_AUTHORITY');
  await h.give(viewer, 'VIEWER');
  for (const who of [policy, looking]) {
    const { status, body } = await h.read(who);
    assert.deepEqual([status, body.canApprove], [200, false]);
    refused(await h.approve({}, who), 403, 'FORBIDDEN');
  }
  assert.equal((await h.call(h.path)).status, 401);
  assert.equal((await h.call(h.path, { method: 'POST', data: {} })).status, 401);
  assert.equal((await h.call(h.path, { method: 'POST', session: { ...h.session, csrfToken: 'wrong' }, data: {} })).status, 403);
  refused(await h.call(`/api/applications/${randomUUID()}/start-steps`, { session: h.session }), 404, 'APPLICATION_NOT_FOUND');
  assert.deepEqual(await h.stored(), []);
});

test('START STEPS / of an archived application are still shown, and cannot be changed', async t => {
  const h = await registered(t);
  assert.equal((await h.approve()).status, 201);
  assert.equal((await h.call(`/api/applications/${h.appId}/archive`, { method: 'POST', session: h.session, data: {} })).status, 200);
  const { status, body } = await h.read();
  assert.deepEqual([status, body.version, body.canApprove], [200, 1, false]);
  refused(await h.approve({ after: 1 }), 409, 'APPLICATION_ARCHIVED');
});

test('START STEPS / anything that is not steps is refused and nothing is stored', async t => {
  const h = await registered(t);
  for (const [over, error] of [[{ steps: undefined }, 'START_STEPS_INVALID'], [{ steps: { ...STEPS, image: 'other/image' } }, 'START_STEPS_INVALID'], [{ steps: changed(a => { a.start = 'node {{commit}}.js'; }) }, 'START_STEPS_INVALID'],
    [{ after: -1 }, 'INVALID_FIELD'], [{ after: '0' }, 'INVALID_FIELD'], [{ requestKey: 'short' }, 'INVALID_FIELD'], [{ approvedBy: author2.email }, 'UNKNOWN_FIELD'], [{ tenant: 'other' }, 'UNKNOWN_FIELD']])
    refused(await h.approve(over), 400, error);
  assert.deepEqual(await h.stored(), []);
});

test('START STEPS / a password or token is refused wherever it stands, and is not repeated in the answer', async t => {
  const h = await registered(t), token = 'ghp_' + 'a1B2'.repeat(9);
  for (const steps of [changed(a => { a.environment.API_KEY = token; }), changed(a => { a.install = [`npm ci --token=${token}`]; }), changed(a => { a.start = `TOKEN=${token} node x.js`; }),
    changed(a => { a.prepare = [`echo ${token}`]; }), changed((_, tests) => { tests.environment.KEY = token; }), changed((_, tests) => { tests.install = [`npm ci # ${token}`]; }),
    changed(a => { a.environment.QUEUE = 'amqps://live:s3cretvalue@queue.example.com'; })]) {
    const answer = await h.approve({ steps });
    refused(answer, 400, 'START_STEPS_SECRET');
    assert.ok(!answer.text.includes(token) && !answer.text.includes('s3cretvalue'));
  }
  // Test values that only look long are fine: an account number, a name with a dash.
  const fine = changed(a => { Object.assign(a.environment, { ACCOUNT: '123456789012', MODE: 'risk-assessment-of-suppliers' }); });
  assert.equal((await h.approve({ steps: fine })).status, 201);
});

test('START STEPS / damaged ones, or ones today\'s rules refuse, are said to be unusable and can be replaced', async t => {
  const h = await registered(t);
  await saveSteps(h, { digest: undefined, steps: { ...STEPS, format: 'qivvera.start-steps/0' } });
  const { body } = await h.read();
  assert.deepEqual([body.version, body.latest, body.problem.code, body.canApprove], [1, null, 'START_STEPS_INVALID', true]);
  const replaced = await h.approve({ after: 1 });
  assert.deepEqual([replaced.status, replaced.body.version, replaced.body.problem], [201, 2, null]);
});

test('START STEPS / as large as the rules allow, they can still be sent', async t => {
  const h = await registered(t), many = Object.fromEntries(Array.from({ length: 50 }, (_, n) => [`NAME_${n}`, 'x'.repeat(1000)]));
  const saved = await h.approve({ steps: changed((a, tests) => { a.environment = many; tests.environment = many; }) });
  assert.equal(saved.status, 201, saved.text.slice(0, 300));
});
