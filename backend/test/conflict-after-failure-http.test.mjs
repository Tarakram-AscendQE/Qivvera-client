/**
 * After a test failed at its check, over HTTP (D30, spec/verification-workflow/SPEC-disposition.md): an Author has the analyst compare that
 * test with its obligation, as it was at the commit it ran at. If they disagree there is a question, and its answer can give a new result.
 * The agents service and GitHub are stand-ins. Before a run: conflict-http.test.mjs. The cross-tenant negative is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AGENTS, author, author2 } from './evaluation-http-fixture.mjs';
import { SECRETS, json, leaks } from './evaluation-fakes.mjs';
import { key, MODEL } from './policy-mapping-fixture.mjs';
import { item, script, TESTS, COMMIT } from './coverage-fixture.mjs';
import { ran } from './github-actions-fixture.mjs';
import { PLANNED, ENVIRONMENT, SUGGESTED, approved, brokenRule, evidence, github, refused } from './verification-run-fixture.mjs';

const failing = [ran(PLANNED, 'failed', [brokenRule]), ran(ENVIRONMENT), ran(SUGGESTED)], passing = [ran(PLANNED), ran(ENVIRONMENT), ran(SUGGESTED)];
const POLICY = 'The person who requested a bank account change cannot approve it.';

/** A result in which the planned test found its obligation broken, and the calls to ask about that test. */
async function failed(t, options) {
  const h = await approved(t, options), first = await h.finished(failing);
  const results = async (session = h.session) => (await h.call(`/api/frozen-sets/${h.set.id}/results`, { session })).body;
  const about = { obligationId: h.o.id, runId: first.id, path: PLANNED.path, line: PLANNED.startLine }, resultId = (await results()).latest.id;
  const ask = (over = {}, session = h.session, id = resultId) => h.post(`/api/verification-results/${id}/conflict-checks`, { requestKey: key(), ...about, aiConfirmed: true, ...over }, session);
  const internal = async (checkId, what, data, token = AGENTS.token) => {
    const res = await fetch(`${h.base}/internal/conflict-checks/${checkId}/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
    return { status: res.status, body: await res.json() };
  };
  const found = (over = {}) => ({ quote: 'expect(res.status()).toBe(403)', obligationQuote: h.o.statement.slice(0, 24), reason: 'It expects another refusal than the obligation names.', ...over });
  const save = (checkId, conflict = found(), over = {}) => internal(checkId, 'save', { tenant: 'test', model: MODEL, conflict, ...over });
  /** Asked and found to disagree: the question's id. */
  const question = async () => {
    const { check } = (await ask()).body;
    assert.equal((await save(check.id)).status, 200);
    return (await results()).conflicts.at(-1).id;
  };
  const answer = (id, over = {}, session) => h.post(`/api/test-conflicts/${id}/answer`, { answer: 'TEST_WRONG', checks: null, reason: '', after: 0, ...over }, session);
  const asked = () => h.net().calls.filter(c => c.url.startsWith(`${AGENTS.url}/v1/conflict-checks/`)).map(c => ({ url: c.url, body: JSON.parse(c.init.body) }));
  const stored = async () => (await h.sql('SELECT status, found, failure_code FROM test_conflict_checks ORDER BY asked_at')).map(r => [r.status, r.found, r.failure_code]);
  return { ...h, first, results, resultId, ask, internal, found, save, question, answer, asked, stored };
}
const verdict = ({ latest }) => [latest.number, latest.body.disposition, latest.body.items[0].state, latest.body.items[0].why];

test('after a failure HTTP / an Author asks about the failed test once; the agents service gets that test\'s place, and not that it failed', async t => {
  const h = await failed(t), before = await h.results();
  assert.deepEqual([before.conflicts, before.checks, before.canAnswer, before.ask], [[], [], true, { model: MODEL, blocked: null }]);
  const requestKey = key(), started = await h.ask({ requestKey });
  assert.equal(started.status, 202, started.text);
  const { check } = started.body;
  assert.deepEqual([check.status, check.timedOut, check.found, check.obligationId, check.automationCommit, check.path, check.line, check.askedBy],
    ['RUNNING', false, null, h.o.id, COMMIT, PLANNED.path, PLANNED.startLine, author.email]);
  const [{ url, body }] = h.asked(), { secrets, obligation, ...rest } = body;
  assert.equal(url, `${AGENTS.url}/v1/conflict-checks/${check.id}/run`);
  assert.deepEqual(rest, { tenant: 'test', applicationId: h.appId, checkId: check.id, automation: { repository: 'acme/verifiers', commit: COMMIT }, model: MODEL,
    test: { path: PLANNED.path, line: PLANNED.startLine, title: PLANNED.title } });
  assert.deepEqual([obligation.id, obligation.statement, obligation.policies], [h.o.id, h.o.statement, [POLICY]]);
  assert.deepEqual(secrets, { githubAutomation: SECRETS.aut, openrouterApiKey: SECRETS.or });
  assert.ok(!/fail|broken|Received|VIOLATED/i.test(JSON.stringify(rest) + JSON.stringify(obligation)), 'the analyst is not led to blame the test');
  assert.deepEqual((await h.sql(`SELECT a.purpose, a.provider, a.model, a.confirmed_by FROM test_conflict_checks k JOIN ai_processing_consents a ON a.id = k.ai_consent_id`)),
    [{ purpose: 'AGENTS', provider: 'openrouter', model: MODEL, confirmed_by: author.email }]);
  const again = await h.ask({ requestKey });
  assert.deepEqual([again.status, again.body.replayed, again.body.check.id, h.asked().length], [200, true, check.id, 1]);
  refused(await h.ask(), 409, 'CONFLICT_CHECK_RUNNING');
  for (const who of ['authority', 'viewer']) {
    const theirs = await h.results(h.sessions[who]);
    assert.deepEqual([theirs.checks, theirs.canAnswer, theirs.ask], [[check], false, null], `${who} reads it`);
    refused(await h.ask({}, h.sessions[who]), 403, 'FORBIDDEN');
  }
  refused(await h.ask({}, h.sessions.other), 403, 'FORBIDDEN');
  await h.grant(author2, 'AUTHOR');
  refused(await h.ask({ requestKey }, h.sessions.other), 409, 'REQUEST_KEY_REUSED');
  assert.deepEqual([(await h.results()).latest, await h.stored()], [before.latest, [['RUNNING', null, null]]], 'asking changes no result');
  assert.deepEqual(leaks(started.text + JSON.stringify(await h.results())), []);
});

test('after a failure HTTP / only an open failure of the newest result can be asked about, and only with the AI confirmation', async t => {
  const h = await failed(t);
  for (const [over, status, code] of [[{ aiConfirmed: false }, 400, 'INVALID_FIELD'], [{ aiConfirmed: undefined }, 400, 'INVALID_FIELD'], [{ requestKey: 'x' }, 400, 'INVALID_FIELD'], [{ line: '3' }, 400, 'INVALID_FIELD'],
    [{ title: 'x' }, 400, 'UNKNOWN_FIELD'], [{ line: SUGGESTED.startLine }, 409, 'NOT_AN_OPEN_FAILURE'], [{ runId: randomUUID() }, 409, 'NOT_AN_OPEN_FAILURE'], [{ obligationId: randomUUID() }, 409, 'NOT_AN_OPEN_FAILURE'],
    [{ path: 'tests/other.spec.ts' }, 409, 'NOT_AN_OPEN_FAILURE']]) refused(await h.ask(over), status, code);
  refused(await h.ask({}, h.session, randomUUID()), 404, 'RESULT_NOT_FOUND');
  await h.finished(passing);
  refused(await h.ask(), 409, 'RESULT_CHANGED');
  assert.deepEqual([h.asked(), await h.sql('SELECT id FROM ai_processing_consents WHERE id IN (SELECT ai_consent_id FROM test_conflict_checks)')], [[], []]);
  const { latest } = await h.results();
  await h.sql("UPDATE application_integrations SET config = replace(config, 'acme/verifiers', 'acme/others') WHERE kind = 'GITHUB_AUTOMATION'");
  assert.match((await h.results()).ask.blocked, /another automation repository/);
  refused(await h.ask({}, h.session, latest.id), 409, 'AUTOMATION_CHANGED');
  await h.sql("UPDATE application_integrations SET config = replace(config, 'acme/others', 'acme/verifiers') WHERE kind = 'GITHUB_AUTOMATION'");
  assert.equal((await h.ask({}, h.session, latest.id)).status, 202, 'the failure of run 1 is still open in the newest result');
  await h.sql("DELETE FROM application_integrations WHERE kind = 'OPENROUTER'");
  assert.match((await h.results()).ask.blocked, /no AI model/);
});

test('after a failure HTTP / what the analyst found becomes a question with two exact texts; it is stored once and only by the agents service', async t => {
  const h = await failed(t), { check } = (await h.ask()).body;
  const no = async (res, status, code) => { const { status: s, body } = await res; assert.deepEqual([s, body.error], [status, code], JSON.stringify(body)); };
  await no(h.save(check.id, h.found({ obligationQuote: 'Anybody may approve it.' })), 400, 'QUOTE_NOT_EXACT');
  await no(h.save(check.id, h.found({ quote: '' })), 400, 'INVALID_FIELD');
  await no(h.save(check.id, h.found({ verdict: 'TEST_WRONG' })), 400, 'UNKNOWN_FIELD');
  await no(h.save(check.id, undefined, { conflict: undefined }), 400, 'INVALID_INPUT');
  await no(h.save(check.id, undefined, { model: 'another/model' }), 409, 'MODEL_NOT_CONFIRMED');
  await no(h.save(check.id, undefined, { tenant: 'beta' }), 409, 'TENANT_MISMATCH');
  await no(h.internal(check.id, 'save', { tenant: 'test', model: MODEL, conflict: h.found() }, 'x'.repeat(40)), 401, 'SERVICE_TOKEN_REQUIRED');
  await no(h.save(randomUUID()), 404, 'CHECK_NOT_FOUND');
  assert.deepEqual([await h.stored(), await h.sql('SELECT id FROM test_conflicts')], [[['RUNNING', null, null]], []], 'a refused save keeps nothing');
  const saved = await h.save(check.id, h.found({ obligationQuote: POLICY }));
  assert.deepEqual([saved.status, saved.body], [200, { status: 'DONE', found: true }]);
  const seen = await h.results(), [question] = seen.conflicts;
  assert.deepEqual([question.obligationId, question.path, question.startLine, question.title, question.testQuote, question.obligationQuote, question.policy, question.afterFailure, question.automationCommit, question.answers],
    [h.o.id, PLANNED.path, PLANNED.startLine, PLANNED.title, 'expect(res.status()).toBe(403)', POLICY, 'FIN-001.1', true, COMMIT, []]);
  assert.deepEqual(seen.checks.map(k => [k.id, k.status, k.found]), [[check.id, 'DONE', true]]);
  assert.deepEqual(verdict(seen), [1, 'NOT_READY', 'VIOLATED', 'FAILED'], 'a question alone changes nothing');
  await no(h.save(check.id), 409, 'CHECK_NOT_RUNNING');
  await no(h.internal(check.id, 'fail', { tenant: 'test', code: 'MODEL_FAILED', message: 'x' }), 409, 'CHECK_NOT_RUNNING');
  refused(await h.ask(), 409, 'CONFLICT_KNOWN');
  const { notifications } = await h.notes(h.session);
  assert.deepEqual(notifications.filter(n => n.kind === 'CONFLICT_FOUND').map(n => [n.ref, n.message]), [[h.set.id, "Pull request #6: 1 test disagrees with its obligation and waits for an Author's answer."]]);
  const plans = (await h.call(`/api/frozen-sets/${h.set.id}/plans`, { session: h.session })).body;
  assert.deepEqual([plans.plan.id, plans.plan.approval.approvedBy, plans.plan.blockers, plans.conflicts.length], [h.plan.id, author.email, [], 1], 'the approved plan stays as it was');
});

test('after a failure HTTP / no disagreement is final for that test and commit, and the failure keeps counting', async t => {
  const h = await failed(t), { check } = (await h.ask()).body;
  assert.deepEqual((await h.save(check.id, null)).body, { status: 'DONE', found: false });
  refused(await h.ask(), 409, 'CONFLICT_CHECK_DONE');
  const seen = await h.results();
  assert.deepEqual([seen.conflicts, seen.checks.map(k => [k.status, k.found]), verdict(seen)], [[], [['DONE', false]], [1, 'NOT_READY', 'VIOLATED', 'FAILED']]);
  await h.finished(failing);
  refused(await h.ask({}, h.session, (await h.results()).latest.id), 409, 'CONFLICT_CHECK_DONE');      // also when it fails again
  assert.equal((await h.notes(h.session)).notifications.filter(n => n.kind === 'CONFLICT_FOUND').length, 0);
});

test('after a failure HTTP / a comparison that failed or got no answer for 15 minutes can be asked again; a late answer is refused', async t => {
  const h = await failed(t), { check } = (await h.ask()).body;
  const reserved = await h.internal(check.id, 'fail', { tenant: 'test', code: 'CHECK_TIMED_OUT', message: 'x' });
  assert.deepEqual([reserved.status, reserved.body.error], [400, 'INVALID_FIELD'], 'a code only the server writes');
  assert.equal((await h.internal(check.id, 'fail', { tenant: 'test', code: 'MODEL_FAILED', message: 'The model gave no answer.' })).status, 200);
  assert.deepEqual((await h.results()).checks.map(k => [k.status, k.failureMessage]), [['FAILED', 'The model gave no answer.']]);
  const second = (await h.ask()).body.check;
  await h.sql('ALTER TABLE test_conflict_checks DISABLE TRIGGER USER');
  await h.sql('UPDATE test_conflict_checks SET asked_at = $2 WHERE id = $1', [second.id, new Date(Date.now() - 16 * 60_000).toISOString()]);
  await h.sql('ALTER TABLE test_conflict_checks ENABLE TRIGGER USER');
  assert.deepEqual((await h.results()).checks.find(k => k.id === second.id).timedOut, true);
  const late = await h.save(second.id);
  assert.deepEqual([late.status, late.body.error, (await h.results()).conflicts], [409, 'CHECK_TIMED_OUT', []]);
  const third = (await h.ask()).body.check;
  await h.sql('ALTER TABLE test_conflict_checks DISABLE TRIGGER USER');
  await h.sql('UPDATE test_conflict_checks SET asked_at = $2 WHERE id = $1', [third.id, new Date(Date.now() - 16 * 60_000).toISOString()]);
  await h.sql('ALTER TABLE test_conflict_checks ENABLE TRIGGER USER');
  h.setNet({ '*': url => (url.startsWith(AGENTS.url) ? json(500, {}) : h.hub.answer(url, { method: 'GET' })) });
  const down = await h.ask();         // ends the third, which nobody answered, and is itself not started
  assert.deepEqual([down.status, down.body.check.status], [202, 'FAILED'], down.text);
  assert.match(down.body.check.failureMessage, /agents service/);
  assert.deepEqual((await h.stored()).map(r => r[2]).sort(), ['AGENTS_UNAVAILABLE', 'CHECK_TIMED_OUT', 'CHECK_TIMED_OUT', 'MODEL_FAILED']);
});

test('after a failure HTTP / "the test is wrong" gives a new result beside the old one, never READY; the answer can be taken back', async t => {
  const h = await failed(t), old = (await h.results()).latest, id = await h.question();
  const said = await h.answer(id, { reason: 'The request was already decided.' });
  assert.deepEqual([said.status, said.body.replayed, said.body.notice], [200, false, null], said.text);
  const seen = await h.results(), { body } = seen.latest;
  assert.deepEqual([verdict(seen), body.run.id, seen.latest.staleReason], [[2, 'NOT_READY', 'INSUFFICIENT', 'TEST_WRONG'], h.first.id, null]);
  assert.deepEqual([body.items[0].failures.map(f => [f.runNumber, f.conflictId]), body.items[0].tests.map(x => x.conflictId)], [[[1, id]], [id]], 'the failure stays listed');
  assert.deepEqual(body.conflicts.map(q => [q.id, q.answer.answer, q.answer.reason, q.answer.by]), [[id, 'TEST_WRONG', 'The request was already decided.', author.email]]);
  const kept = (await h.call(`/api/verification-results/${old.id}`, { session: h.session })).body;
  assert.deepEqual([kept.body, kept.digest, kept.staleReason], [old.body, old.digest, 'There is a newer result.']);
  assert.deepEqual([(await h.answer(id, { reason: 'The request was already decided.' })).body.replayed, (await h.results()).latest.id], [true, seen.latest.id]);
  refused(await h.ask({}, h.session, seen.latest.id), 409, 'NOT_AN_OPEN_FAILURE');
  const plan = async () => (await h.call(`/api/frozen-sets/${h.set.id}/plans`, { session: h.session })).body.plan;
  assert.deepEqual([(await plan()).id, (await plan()).digest], [h.plan.id, h.plan.digest], 'the approved plan is not changed');
  // Passing does not bring it back either: the wrong test does not count for the obligation at this commit.
  await h.finished(passing);
  assert.deepEqual(verdict(await h.results()), [3, 'NOT_READY', 'INSUFFICIENT', 'TEST_WRONG']);
  assert.equal((await h.answer(id, { answer: 'NO_CONFLICT', after: 1 })).status, 200);
  assert.deepEqual(verdict(await h.results()), [4, 'NOT_READY', 'VIOLATED', 'FAILED'], 'the failure counts again');
  assert.equal((await h.answer(id, { answer: 'OBLIGATION_WRONG', after: 2 })).status, 200);
  assert.deepEqual([verdict(await h.results()), (await h.results()).conflicts[0].answers.length], [[4, 'NOT_READY', 'VIOLATED', 'FAILED'], 3], 'an answer that changes nothing makes no result');
  assert.deepEqual((await h.notes(h.sessions.authority)).notifications.filter(n => n.kind === 'RESULT_READY').map(n => n.message.slice(0, 8)).sort(), ['Result 1', 'Result 2', 'Result 3', 'Result 4']);
});

test('after a failure HTTP / the newest run decides, and evidence that is damaged gives no new result but keeps the answer', async t => {
  const h = await failed(t), id = await h.question();
  await h.sql('ALTER TABLE verification_evidence DISABLE TRIGGER USER');
  const [lost] = await h.sql('DELETE FROM verification_evidence RETURNING *');
  assert.equal((await h.answer(id)).status, 200);
  const seen = await h.results();
  assert.deepEqual([verdict(seen), seen.conflicts[0].answers.length], [[1, 'NOT_READY', 'VIOLATED', 'FAILED'], 1]);
  await h.sql('INSERT INTO verification_evidence (run_id, body, sha256, accepted_at) VALUES ($1, $2, $3, $4)', [lost.run_id, lost.body, lost.sha256, lost.accepted_at]);
  const second = await h.finished(passing);
  assert.equal((await h.answer(id, { answer: 'NO_CONFLICT', after: 1 })).status, 200);
  const now = await h.results();
  assert.deepEqual([verdict(now), now.latest.body.run.id], [[3, 'NOT_READY', 'VIOLATED', 'FAILED'], second.id]);
});

test('after a failure HTTP / an answer in the plan changes the result too, and the pull request is told once', async t => {
  const APP = 'https://api.github.com/repos/acme/app';
  const contradicts = h => ({ items: [item(h, { scriptStatus: 'NEEDS_UPDATE', scriptReason: 'A test disagrees with it.', matches: [script({ title: TESTS[0].fullTitle, verdict: 'CONFLICT', quote: 'expect(res.status()).toBe(403)',
    obligationQuote: h.o.statement.slice(0, 24), reason: 'It expects another refusal.' })] })] });
  const h = await approved(t, { save: contradicts, approve: false, service: { githubWrite: true } }), base = h.hub.answer;
  let refuse = false;
  h.hub.answer = (url, init) => {
    if (url === 'https://api.github.com/user') return json(200, { login: 'qivvera-bot' });
    if (url.startsWith(`${APP}/statuses/`)) return refuse ? json(403, {}) : json(201, {});
    if (url.startsWith(`${APP}/issues/`)) return init.method === 'GET' ? json(200, []) : json(201, {});
    return base(url, init);
  };
  const told = () => github(h).filter(c => c.url.startsWith(`${APP}/statuses/`)).map(c => JSON.parse(c.init.body).description);
  const plans = async () => (await h.call(`/api/frozen-sets/${h.set.id}/plans`, { session: h.session })).body, [{ id }] = (await plans()).conflicts;
  const answer = over => h.post(`/api/test-conflicts/${id}/answer`, { answer: 'NO_CONFLICT', checks: 'ALL', reason: '', after: 0, ...over });
  await answer();
  const { plan } = await plans();
  assert.equal((await h.post(`/api/plans/${plan.id}/approve`, { digest: plan.digest })).status, 200);
  const { run } = (await h.post(`/api/plans/${plan.id}/runs`, { requestKey: key(), digest: plan.digest })).body;
  h.hub.started(run.id, { status: 'completed', conclusion: 'success' });
  h.hub.published(run.id, evidence(run.id, [ran(PLANNED, 'failed', [brokenRule]), ran(ENVIRONMENT), ran(SUGGESTED)]));
  await h.sync(run.id);
  assert.deepEqual(told(), ['NOT READY. 1 of 1 obligation is broken.']);
  const said = await answer({ answer: 'TEST_WRONG', checks: null, after: 1 });
  assert.deepEqual([said.status, said.body.notice, told().at(-1), told().length], [200, null, 'NOT READY. 1 of 1 obligation is not fully tested.', 2], said.text);
  refuse = true;
  const back = await answer({ after: 2 });
  assert.match(back.body.notice, /could not update the pull request on GitHub/);
  assert.deepEqual([(await answer({ after: 2 })).body, told().length], [{ replayed: true, conflict: back.body.conflict, notice: null }, 3], 'a repeated answer writes nothing');
  assert.equal((await h.call(`/api/frozen-sets/${h.set.id}/results`, { session: h.session })).body.latest.number, 3);
});
