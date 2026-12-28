/**
 * A test that disagrees with its obligation (D30, spec/verification-workflow/SPEC-disposition.md) over HTTP: the question in the plan, the
 * Author's answer, and what follows it. What an answer means is in plan-rules.test.mjs and result-rules.test.mjs, how the coverage check
 * keeps a question in coverage-http.test.mjs; the cross-tenant negative is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { author, author2 } from './evaluation-http-fixture.mjs';
import { leaks } from './evaluation-fakes.mjs';
import { key } from './policy-mapping-fixture.mjs';
import { item, result, script, TESTS, COMMIT } from './coverage-fixture.mjs';
import { ran } from './github-actions-fixture.mjs';
import { PLANNED, ENVIRONMENT, approved, evidence, refused } from './verification-run-fixture.mjs';

const at = i => ({ path: TESTS[i].path, startLine: TESTS[i].startLine, endLine: TESTS[i].endLine, title: TESTS[i].fullTitle, modifier: TESTS[i].modifier });
const contradicts = (h, i = 0) => script({ ...at(i), verdict: 'CONFLICT', quote: 'expect(res.status()).toBe(200)', obligationQuote: h.o.statement.slice(0, 24), reason: 'It expects the approval to go through.' });
/** The one test disagrees; or, with `beside`, another test covers the obligation and this one disagrees. */
const only = h => ({ items: [item(h, { scriptStatus: 'NEEDS_UPDATE', scriptReason: 'Its test disagrees with it.', matches: [contradicts(h)] })] });
const beside = h => ({ items: [item(h, { matches: [script(), contradicts(h, 2)] })] });

/** A plan with a question in it, and the calls for its answers. */
async function questioned(t, { save = only, ...options } = {}) {
  const h = await approved(t, { save, approve: false, ...options });
  const plans = async (session = h.session) => (await h.call(`/api/frozen-sets/${h.set.id}/plans`, { session })).body;
  const [{ id }] = (await plans()).conflicts;
  const answer = (over = {}, session = h.session, conflict = id) => h.post(`/api/test-conflicts/${conflict}/answer`, { answer: 'TEST_WRONG', checks: null, reason: '', after: 0, ...over }, session);
  const approve = plan => h.post(`/api/plans/${plan.id}/approve`, { digest: plan.digest });
  const change = (plan, changes) => h.post(`/api/plans/${plan.id}/versions`, { requestKey: key(), digest: plan.digest, changes });
  const recheck = async save => {
    const { check } = (await h.start()).body;
    assert.equal((await h.internal(check.id, 'save', result(h, save(h)))).status, 200);
    return check.id;
  };
  return { ...h, id, plans, answer, approve, change, recheck };
}
const lineOf = plan => { const [l] = plan.body.lines; return [l.action, l.mode, l.tests.map(x => [x.title, x.checks, x.by])]; };

test('conflict HTTP / the plan asks one question with both texts, and nobody approves it before an Author answered', async t => {
  const h = await questioned(t), seen = await h.plans();
  assert.deepEqual([lineOf(seen.plan), seen.plan.blockers.map(b => b.code), seen.canApprove, seen.canAnswer], [['UNDECIDED', null, []], ['CONFLICT_OPEN'], false, true]);
  const [question] = seen.conflicts;
  assert.deepEqual([question.obligationId, question.path, question.startLine, question.title, question.testQuote, question.obligationQuote, question.policy, question.afterFailure, question.automationCommit, question.answers],
    [h.o.id, PLANNED.path, PLANNED.startLine, PLANNED.title, 'expect(res.status()).toBe(200)', h.o.statement.slice(0, 24), null, false, COMMIT, []]);
  refused(await h.approve(seen.plan), 409, 'PLAN_BLOCKED');
  refused(await h.change(seen.plan, [{ op: 'ADD_TEST', obligationId: h.o.id, path: PLANNED.path, startLine: PLANNED.startLine, checks: 'ALL' }]), 409, 'TEST_DISAGREES');
  for (const who of ['authority', 'viewer']) {
    const theirs = await h.plans(h.sessions[who]);
    assert.deepEqual([theirs.conflicts, theirs.canAnswer], [seen.conflicts, false], `${who} reads it`);
    refused(await h.answer({}, h.sessions[who]), 403, 'FORBIDDEN');
  }
  refused(await h.answer({}, h.sessions.other), 403, 'FORBIDDEN');
  for (const [over, code] of [[{ answer: 'ACCEPT' }, 'INVALID_FIELD'], [{ answer: undefined }, 'INVALID_FIELD'], [{ checks: 'ALL' }, 'INVALID_FIELD'], [{ answer: 'NO_CONFLICT' }, 'INVALID_FIELD'],
    [{ answer: 'NO_CONFLICT', checks: 'SOME' }, 'INVALID_FIELD'], [{ after: -1 }, 'INVALID_FIELD'], [{ after: '0' }, 'INVALID_FIELD'], [{ reason: 'x'.repeat(501) }, 'INVALID_FIELD'], [{ by: author.email }, 'UNKNOWN_FIELD']])
    refused(await h.answer(over), 400, code);
  refused(await h.answer({}, h.session, randomUUID()), 404, 'CONFLICT_NOT_FOUND');
  assert.deepEqual(await h.sql('SELECT * FROM test_conflict_answers'), []);
  assert.deepEqual(leaks(JSON.stringify(seen)), []);
});

test('conflict HTTP / "the test is wrong" gives the next plan version, which can be approved; a repeated or late answer changes nothing', async t => {
  const h = await questioned(t);
  const first = await h.answer({ reason: 'The obligation was reviewed.' });
  assert.deepEqual([first.status, first.body.replayed, first.body.conflict.answers.map(a => [a.number, a.answer, a.checks, a.reason, a.by])],
    [200, false, [[1, 'TEST_WRONG', null, 'The obligation was reviewed.', author.email]]], first.text);
  const seen = await h.plans();
  assert.deepEqual([seen.plan.version, lineOf(seen.plan), seen.plan.blockers, seen.canApprove], [2, ['UPDATE', 'REPLACE', []], [], true]);
  assert.deepEqual(seen.plan.body.lines[0].changes.map(c => [c.by, c.reason]), [[author.email, 'The obligation was reviewed.']]);
  const again = await h.answer({ reason: 'The obligation was reviewed.' });
  assert.deepEqual([again.status, again.body.replayed, (await h.plans()).plan.version], [200, true, 2]);
  refused(await h.answer({ answer: 'OBLIGATION_WRONG' }), 409, 'CONFLICT_ANSWERED');
  // The same words from another Author are their own answer, so theirs came too late.
  await h.grant(author2, 'AUTHOR');
  refused(await h.answer({ reason: 'The obligation was reviewed.' }, h.sessions.other), 409, 'CONFLICT_ANSWERED');
  const both = await Promise.all([h.answer({ answer: 'OBLIGATION_WRONG', after: 1 }), h.answer({ answer: 'NO_CONFLICT', checks: 'ALL', after: 1 }, h.sessions.other)]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
  assert.equal((await h.sql('SELECT count(*)::int AS n FROM test_conflict_answers'))[0].n, 2);
  for (const sql of ['DELETE FROM test_conflict_answers', "UPDATE test_conflict_answers SET answer = 'NO_CONFLICT'"]) await assert.rejects(h.sql(sql), /CONFLICT_ANSWER_IS_FINAL/);
  await assert.rejects(h.sql(`INSERT INTO test_conflict_answers SELECT conflict_id, 7, answer, checks, reason, answered_by, answered_at FROM test_conflict_answers LIMIT 1`), /CONFLICT_ANSWER_NUMBER/);
});

test('conflict HTTP / "the obligation is wrong" blocks the plan; "they do not disagree" plans the test as the Author said', async t => {
  const h = await questioned(t);
  assert.equal((await h.answer({ answer: 'OBLIGATION_WRONG' })).status, 200);
  const blocked = await h.plans();
  assert.deepEqual([lineOf(blocked.plan)[0], blocked.plan.blockers.map(b => b.code)], ['UNDECIDED', ['OBLIGATION_WRONG']]);
  refused(await h.approve(blocked.plan), 409, 'PLAN_BLOCKED');
  assert.equal((await h.answer({ answer: 'NO_CONFLICT', checks: 'ALL', after: 1 })).status, 200);
  const seen = await h.plans();
  assert.deepEqual([seen.plan.version, lineOf(seen.plan), seen.canApprove], [3, ['RUN', null, [[PLANNED.title, 'ALL', author.email]]], true]);
  assert.equal((await h.approve(seen.plan)).status, 200);
});

test('conflict HTTP / an approved plan is not changed by an answer: the answer is used when the plan is next changed', async t => {
  const h = await questioned(t, { save: beside });
  await h.answer();
  const { plan } = await h.plans();
  assert.deepEqual([plan.version, lineOf(plan)[0]], [2, 'RUN']);
  assert.equal((await h.approve(plan)).status, 200);
  assert.equal((await h.answer({ answer: 'OBLIGATION_WRONG', after: 1 })).status, 200);
  const still = await h.plans();
  assert.deepEqual([still.plan.id, still.plan.digest, still.plan.approval.approvedBy, still.plan.blockers], [plan.id, plan.digest, author.email, []]);
  assert.equal(still.conflicts[0].answers.length, 2, 'and the page shows the newest answer');
  const next = await h.change(still.plan, [{ op: 'SET_SUITE', path: 'tests/none.spec.ts', startLine: 1, included: false }]);
  refused(next, 400, 'INVALID_FIELD');
  const changed = await h.change(still.plan, [{ op: 'SET_UPDATE_MODE', obligationId: h.o.id, mode: 'REPLACE', reason: 'x' }]);
  refused(changed, 400, 'INVALID_FIELD');
  const dropped = await h.change(still.plan, [{ op: 'DROP_TEST', obligationId: h.o.id, path: PLANNED.path, startLine: PLANNED.startLine, reason: 'It tests another rule.' }]);
  assert.deepEqual([dropped.status, dropped.body.plan.blockers.map(b => b.code), dropped.body.plan.body.lines[0].conflicts[0].answer.answer], [201, ['OBLIGATION_WRONG'], 'OBLIGATION_WRONG'], dropped.text);
});

test('conflict HTTP / a new coverage check of the same commit neither loses nor repeats the question, whatever it says of the test', async t => {
  const h = await questioned(t);
  await h.answer();
  const old = (await h.plans()).plan;
  const checkId = await h.recheck(() => ({}));        // now the model says that this test covers it
  assert.equal((await h.answer({ answer: 'NO_CONFLICT', checks: 'PART', after: 1 })).status, 200);
  assert.deepEqual([(await h.plans()).plan.id, (await h.plans()).plan.staleReason], [old.id, 'Coverage was checked again.'], 'a plan that is out of date is left alone');
  assert.equal((await h.answer({ after: 2 })).status, 200);
  const made = await h.post(`/api/frozen-sets/${h.set.id}/plans`, { requestKey: key(), coverageCheckId: checkId });
  assert.deepEqual([made.status, lineOf(made.body.plan), made.body.plan.body.lines[0].conflicts.map(q => [q.id, q.answer.number])], [201, ['UPDATE', 'REPLACE', []], [[h.id, 3]]], made.text);
  assert.equal((await h.plans()).conflicts.length, 1);
});

test('conflict HTTP / a wrong test beside a good one: the run passes, and the obligation still does not hold', async t => {
  const h = await questioned(t, { save: beside });
  await h.answer({ reason: 'It expects the old status.' });
  const { plan } = await h.plans();
  assert.equal((await h.approve(plan)).status, 200);
  const started = await h.post(`/api/plans/${plan.id}/runs`, { requestKey: key(), digest: plan.digest });
  assert.deepEqual(started.body.run.asked.map(x => x.title).sort(), [ENVIRONMENT.title, PLANNED.title].sort(), 'the wrong test does not run, not even as a suggested one');
  h.hub.started(started.body.run.id, { status: 'completed', conclusion: 'success' });
  h.hub.published(started.body.run.id, evidence(started.body.run.id, [ran(PLANNED), ran(ENVIRONMENT)]));
  await h.sync(started.body.run.id);
  const { latest } = (await h.call(`/api/frozen-sets/${h.set.id}/results`, { session: h.session })).body;
  assert.deepEqual([latest.body.disposition, latest.body.code, latest.body.items[0].state, latest.body.items[0].why], ['NOT_READY', 'INSUFFICIENT', 'INSUFFICIENT', 'TEST_WRONG']);
  assert.deepEqual(latest.body.conflicts.map(q => [q.id, q.obligationId, q.testQuote, q.obligationQuote, q.answer.answer, q.answer.reason, q.answer.by]),
    [[h.id, h.o.id, 'expect(res.status()).toBe(200)', h.o.statement.slice(0, 24), 'TEST_WRONG', 'It expects the old status.', author.email]]);
});
