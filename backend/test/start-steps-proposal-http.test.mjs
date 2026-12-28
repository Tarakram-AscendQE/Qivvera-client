/**
 * What the Execution Agent proposes as start steps, over HTTP (spec/verification-workflow/SPEC-execution-worker.md): an Author asks from a
 * frozen set, before the first run or after a run that could not start; the agents service answers once; the Author approves steps. The agents
 * service, GitHub and the containers are stand-ins. The cross-tenant negative is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AGENTS, author, author2 } from './evaluation-http-fixture.mjs';
import { SECRETS, json, leaks } from './evaluation-fakes.mjs';
import { key, MODEL } from './policy-mapping-fixture.mjs';
import { COMMIT } from './coverage-fixture.mjs';
import { STEPS, approved, failing, refused, saveSteps } from './verification-run-fixture.mjs';

const LOG = '== Starting the application ==\n$ npm run db:migrate\nError: connect ECONNREFUSED 127.0.0.1:5432';
const changed = change => { const steps = structuredClone(STEPS); change(steps.application, steps.tests); return steps; };

async function ready(t, options) {
  const h = await approved(t, options), path = `/api/frozen-sets/${h.set.id}/start-steps-proposals`;
  const view = async (session = h.session) => (await h.call(path, { session })).body;
  const ask = (over = {}, session = h.session) => h.post(path, { requestKey: key(), afterRunId: null, aiConfirmed: true, ...over }, session);
  const internal = async (id, what, data, token = AGENTS.token) => {
    const res = await fetch(`${h.base}/internal/start-steps-proposals/${id}/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
    return { status: res.status, body: await res.json(), text: '' };
  };
  const answer = (over = {}) => ({ tenant: 'test', model: MODEL, automationCommit: COMMIT, steps: STEPS, explanation: 'The Dockerfile starts dist/server.js on port 3000 with PostgreSQL 16.',
    sources: [{ from: 'APPLICATION', path: 'Dockerfile', quote: 'EXPOSE 3000', about: 'application.port' }, { from: 'TESTS', path: 'package.json', quote: '"verify": "playwright test"', about: 'tests.install' }],
    unsure: ['Whether the tests need seeded data.'], ...over });
  const save = (id, over) => internal(id, 'save', answer(over));
  const sent = () => h.net().calls.filter(c => c.url.startsWith(`${AGENTS.url}/v1/start-steps-proposals/`)).map(c => ({ url: c.url, body: JSON.parse(c.init.body) }));
  const steps = async () => (await h.call(`/api/applications/${h.appId}/start-steps`, { session: h.session })).body;
  const approveSteps = data => h.post(`/api/applications/${h.appId}/start-steps`, { requestKey: key(), steps: STEPS, ...data });
  /** A run that a worker began and that ended without results. */
  const couldNotStart = async (log = LOG) => {
    const { run } = (await h.run()).body, held = await h.take();
    assert.ok(await h.queue.renew({ ...held, step: 'Starting the application', log }));
    assert.equal(await h.queue.fail({ ...held, message: 'The application\'s database could not be prepared at this commit.', log }), true);
    return run;
  };
  return { ...h, view, ask, internal, answer, save, sent, readSteps: steps, approveSteps, couldNotStart };
}

test('PROPOSAL / before the first run an Author asks once: the agents service gets both repositories, the choices and no word about a result', async t => {
  const h = await ready(t, { steps: false });
  assert.deepEqual(await h.view(), { frozenSetId: h.set.id, model: MODEL, canAsk: true, askBlocked: null, afterRun: null, latest: null });
  const requestKey = key(), asked = await h.ask({ requestKey });
  assert.equal(asked.status, 202, asked.text);
  const { proposal } = asked.body;
  assert.deepEqual([proposal.status, proposal.timedOut, proposal.afterRun, proposal.steps, proposal.askedBy, proposal.pullNumber], ['RUNNING', false, null, null, author.email, 6]);
  const [{ url, body }] = h.sent(), { secrets, ...rest } = body;
  assert.equal(url, `${AGENTS.url}/v1/start-steps-proposals/${proposal.id}/run`);
  assert.deepEqual(rest, { tenant: 'test', applicationId: h.appId, proposalId: proposal.id, model: MODEL, development: { repository: 'acme/app', commit: h.set.headSha },
    automation: { repository: 'acme/verifiers', commit: null, defaultBranch: 'main' }, currentSteps: null, failedRun: null,
    choices: { format: 'qivvera.start-steps/1', nodeVersions: [20, 22, 24], databases: ['postgres:15', 'postgres:16', 'postgres:17'], placeholders: ['commit', 'commit_short', 'database_url', 'log_file', 'app_url'] } });
  assert.deepEqual(secrets, { githubDevelopment: SECRETS.dev, githubAutomation: SECRETS.aut, openrouterApiKey: SECRETS.or });
  assert.deepEqual(await h.sql('SELECT a.purpose, a.provider, a.model, a.confirmed_by FROM start_steps_proposals p JOIN ai_processing_consents a ON a.id = p.ai_consent_id'),
    [{ purpose: 'AGENTS', provider: 'openrouter', model: MODEL, confirmed_by: author.email }]);
  const again = await h.ask({ requestKey });
  assert.deepEqual([again.status, again.body.replayed, again.body.proposal.id, h.sent().length], [200, true, proposal.id, 1]);
  refused(await h.ask(), 409, 'PROPOSAL_RUNNING');
  assert.deepEqual([(await h.view()).canAsk, (await h.view()).askBlocked.code], [false, 'PROPOSAL_RUNNING']);
  assert.deepEqual(leaks(asked.text + JSON.stringify(await h.view())), []);
});

test('PROPOSAL / the answer is shown to every role, starts nothing, and an Author approves it as it is or changed', async t => {
  const h = await ready(t, { steps: false }), { proposal } = (await h.ask()).body;
  assert.equal((await h.save(proposal.id)).status, 200);
  const { latest } = await h.view(h.sessions.viewer);
  assert.deepEqual([latest.status, latest.steps, latest.explanation, latest.sources.length, latest.unsure, latest.automationCommit, latest.approvedAs],
    ['DONE', STEPS, h.answer().explanation, 2, h.answer().unsure, COMMIT, null]);
  assert.equal((await h.readSteps()).version, 0, 'a proposal approves nothing');
  assert.equal((await h.runs()).startBlocked.code, 'START_STEPS_MISSING');
  const steps = changed(a => { a.prepare = ['npm run db:migrate']; }), done = await h.approveSteps({ after: 0, steps, proposalId: proposal.id });
  assert.deepEqual([done.status, done.body.latest.proposalId, done.body.latest.steps], [201, proposal.id, steps]);
  assert.equal((await h.view()).latest.approvedAs, 1);
  assert.equal((await h.runs()).canStart, true);
});

test('PROPOSAL / only one that is finished, has steps and is this application\'s can be named in an approval', async t => {
  const h = await ready(t, { steps: false }), { proposal } = (await h.ask()).body;
  refused(await h.approveSteps({ after: 0, proposalId: proposal.id }), 409, 'PROPOSAL_NOT_USABLE');
  await h.internal(proposal.id, 'fail', { tenant: 'test', code: 'MODEL_FAILED', message: 'No answer.' });
  for (const proposalId of [proposal.id, randomUUID()]) refused(await h.approveSteps({ after: 0, proposalId }), 409, 'PROPOSAL_NOT_USABLE');
  refused(await h.approveSteps({ after: 0, proposalId: 7 }), 400, 'INVALID_FIELD');
  assert.equal((await h.readSteps()).version, 0);
});

test('PROPOSAL / after a run that could not start, the agent gets that run\'s steps, stage, message and log, at its commits', async t => {
  const h = await ready(t), run = await h.couldNotStart();
  assert.deepEqual((await h.view()).afterRun, { id: run.id, number: 1 });
  const asked = await h.ask({ afterRunId: run.id });
  assert.equal(asked.status, 202, asked.text);
  assert.deepEqual([asked.body.proposal.afterRun, asked.body.proposal.automationCommit], [{ id: run.id, number: 1 }, run.automationCommit]);
  const [{ body }] = h.sent();
  assert.deepEqual([body.development.commit, body.automation.commit, body.currentSteps], [run.headSha, run.automationCommit, STEPS]);
  assert.deepEqual(body.failedRun, { stage: 'Starting the application', message: 'The application\'s database could not be prepared at this commit.', log: LOG });
  const fromLog = [{ from: 'LOG', path: null, quote: 'connect ECONNREFUSED 127.0.0.1:5432', about: 'failure' }], id = asked.body.proposal.id;
  const wrong = await h.save(id, { sources: [{ ...fromLog[0], quote: 'connect ECONNREFUSED 10.0.0.1' }] });
  assert.deepEqual([wrong.status, wrong.body.error], [400, 'QUOTE_NOT_EXACT']);
  assert.equal((await h.save(id, { steps: null, sources: fromLog, explanation: 'The migration script ignores DATABASE_URL at this commit.' })).status, 200);
  const { latest, afterRun, canAsk } = await h.view();
  assert.deepEqual([latest.steps, latest.explanation, latest.sources], [null, 'The migration script ignores DATABASE_URL at this commit.', fromLog]);
  assert.deepEqual([afterRun, canAsk], [null, true], 'this run was explained; it is not asked about twice');
  refused(await h.ask({ afterRunId: run.id }), 409, 'RUN_ALREADY_EXPLAINED');
  refused(await h.approveSteps({ after: 1, proposalId: id }), 409, 'PROPOSAL_NOT_USABLE');
});

test('PROPOSAL / the same steps as the ones that failed are no proposal', async t => {
  const h = await ready(t), run = await h.couldNotStart(), { proposal } = (await h.ask({ afterRunId: run.id })).body;
  assert.equal((await h.save(proposal.id)).status, 200);
  assert.equal((await h.view()).latest.steps, null);
});

test('PROPOSAL / a run with results, a cancelled run, one no worker finished, an older one and one with other steps cannot be asked about', async t => {
  const h = await ready(t);
  const unasked = async (id, code = 'RUN_NOT_ASKABLE') => { assert.equal((await h.view()).afterRun, null); refused(await h.ask({ afterRunId: id }), 409, code); };
  const completed = (await h.run()).body.run;
  await h.finish(failing);
  await unasked(completed.id);
  const cancelled = (await h.run()).body.run;
  await h.cancel(cancelled.id);
  await unasked(cancelled.id);
  const stopped = (await h.run()).body.run;
  await h.take();
  await h.past(stopped.id, 'lease_until', 0);
  assert.equal((await h.sync(stopped.id)).run.failure.code, 'WORKER_STOPPED');
  await unasked(stopped.id);
  const first = await h.couldNotStart();
  assert.equal((await h.view()).afterRun.id, first.id);
  await saveSteps(h, { version: 2, steps: changed(a => { a.port = 4000; }) });
  await unasked(first.id);
  const second = await h.couldNotStart();
  assert.equal((await h.view()).afterRun.id, second.id);
  refused(await h.ask({ afterRunId: first.id }), 409, 'RUN_NOT_ASKABLE');
  refused(await h.ask({ afterRunId: randomUUID() }), 404, 'RUN_NOT_FOUND');
  assert.equal((await h.ask({ afterRunId: second.id })).status, 202);
  await assert.rejects(h.sql(`INSERT INTO start_steps_proposals (id, application_id, frozen_set_id, after_run_id, head_sha, status, request_key, ai_consent_id, asked_by, asked_at)
    SELECT 'proposal-0001', application_id, frozen_set_id, $1, head_sha, 'RUNNING', 'proposalkey1', ai_consent_id, asked_by, asked_at FROM start_steps_proposals LIMIT 1`, [completed.id]), /PROPOSAL_NEEDS_A_RUN_WITHOUT_RESULTS/);
});

test('PROPOSAL / only an Author asks, only with the AI confirmation, and only when both repositories and a model are there', async t => {
  const h = await ready(t, { steps: false });
  for (const who of ['authority', 'viewer']) {
    const seen = await h.view(h.sessions[who]);
    assert.deepEqual([seen.canAsk, seen.askBlocked], [false, null], who);
    refused(await h.ask({}, h.sessions[who]), 403, 'FORBIDDEN');
  }
  refused(await h.ask({}, h.sessions.other), 403, 'FORBIDDEN');
  assert.equal((await h.call(`/api/frozen-sets/${h.set.id}/start-steps-proposals`, { session: h.sessions.other })).status, 403);
  for (const over of [{ aiConfirmed: false }, { aiConfirmed: undefined }, { requestKey: 'x' }, { afterRunId: 5 }, { afterRunId: undefined }]) refused(await h.ask(over), 400, 'INVALID_FIELD');
  refused(await h.ask({ log: 'mine' }), 400, 'UNKNOWN_FIELD');
  await h.sql("DELETE FROM application_integrations WHERE kind = 'OPENROUTER'");
  assert.deepEqual([(await h.view()).canAsk, (await h.view()).askBlocked.code], [false, 'OPENROUTER_NOT_CONFIGURED']);
  refused(await h.ask(), 409, 'OPENROUTER_NOT_CONFIGURED');
  assert.deepEqual([h.sent(), await h.sql('SELECT id FROM start_steps_proposals')], [[], []]);
});

test('PROPOSAL / an answer that breaks a rule is refused whole; the first valid one counts, and nothing after it', async t => {
  const h = await ready(t, { steps: false }), { proposal } = (await h.ask()).body, token = 'ghp_' + 'a1B2'.repeat(9), source = h.answer().sources[0];
  for (const [over, error, status = 400] of [[{ steps: { ...STEPS, image: 'x' } }, 'START_STEPS_INVALID'], [{ steps: changed(a => { a.environment.KEY = token; }) }, 'START_STEPS_SECRET'], [{ steps: null }, 'STEPS_REQUIRED'],
    [{ model: 'other/model' }, 'MODEL_NOT_CONFIRMED', 409], [{ tenant: 'other' }, 'TENANT_MISMATCH', 409], [{ explanation: '' }, 'INVALID_FIELD'], [{ sources: [] }, 'INVALID_FIELD'], [{ sources: [{ ...source, about: 'everything' }] }, 'INVALID_FIELD'],
    [{ sources: [{ ...source, from: 'LOG', path: null }] }, 'QUOTE_NOT_EXACT'], [{ sources: [{ ...source, path: null }] }, 'INVALID_FIELD'], [{ automationCommit: 'main' }, 'INVALID_FIELD'], [{ approvedBy: 'x' }, 'UNKNOWN_FIELD'],
    [{ unsure: 'nothing' }, 'INVALID_FIELD']]) {
    const answer = await h.save(proposal.id, over);
    assert.deepEqual([answer.status, answer.body.error], [status, error], JSON.stringify(over).slice(0, 80));
  }
  assert.equal((await h.internal(proposal.id, 'save', h.answer(), 'not-the-token')).status, 401);
  assert.equal((await h.internal(randomUUID(), 'save', h.answer())).status, 404);
  assert.equal((await h.view()).latest.status, 'RUNNING');
  assert.equal((await h.save(proposal.id)).status, 200);
  for (const late of [h.save(proposal.id), h.internal(proposal.id, 'fail', { tenant: 'test', code: 'MODEL_FAILED', message: 'x' })])
    assert.deepEqual([(await late).status, (await late).body.error], [409, 'PROPOSAL_NOT_RUNNING']);
  for (const sql of ["UPDATE start_steps_proposals SET steps = '{}'", 'DELETE FROM start_steps_proposals']) await assert.rejects(h.sql(sql), /PROPOSAL_IS_FINAL/, sql);
});

test('PROPOSAL / one that failed, was never started or had no answer in time ends with its reason, and can be asked again', async t => {
  const h = await ready(t, { steps: false }), first = (await h.ask()).body.proposal;
  assert.equal((await h.internal(first.id, 'fail', { tenant: 'test', code: 'PROPOSAL_TIMED_OUT', message: 'x' })).status, 400, 'a code of the server\'s own');
  assert.equal((await h.internal(first.id, 'fail', { tenant: 'test', code: 'MODEL_FAILED', message: 'The model gave no answer.' })).status, 200);
  assert.deepEqual((await h.view()).latest.failure, { code: 'MODEL_FAILED', message: 'The model gave no answer.' });
  h.setNet({ '*': () => json(503, { error: 'DOWN' }) });
  const unreachable = (await h.ask()).body.proposal;
  assert.deepEqual([unreachable.status, unreachable.failure.code], ['FAILED', 'AGENTS_UNAVAILABLE']);
  h.setNet({ '*': () => json(202, { accepted: true }) });
  const slow = (await h.ask()).body.proposal;
  await h.sql('ALTER TABLE start_steps_proposals DISABLE TRIGGER USER');
  await h.sql("UPDATE start_steps_proposals SET asked_at = to_char(asked_at::timestamptz AT TIME ZONE 'UTC' - interval '16 minutes', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')");
  await h.sql('ALTER TABLE start_steps_proposals ENABLE TRIGGER USER');
  assert.deepEqual([(await h.view()).latest.timedOut, (await h.view()).canAsk], [true, true]);
  const late = await h.save(slow.id);
  assert.deepEqual([late.status, late.body.error], [409, 'PROPOSAL_TIMED_OUT']);
  assert.equal((await h.ask()).status, 202);
  assert.deepEqual((await h.sql('SELECT failure_code FROM start_steps_proposals ORDER BY asked_at')).map(r => r.failure_code).sort(), ['AGENTS_UNAVAILABLE', 'MODEL_FAILED', 'PROPOSAL_TIMED_OUT', null].sort());
});

test('PROPOSAL / two people who ask at the same moment start one, and another person\'s key is refused', async t => {
  const h = await ready(t, { steps: false });
  await h.grant(author2, 'AUTHOR');
  const requestKey = key(), both = await Promise.all([h.ask({ requestKey }), h.ask({}, h.sessions.other)]);
  assert.deepEqual(both.map(r => r.status).sort(), [202, 409]);
  assert.equal(h.sent().length, 1);
  if (both[0].status === 202) refused(await h.ask({ requestKey }, h.sessions.other), 409, 'REQUEST_KEY_REUSED');
});
