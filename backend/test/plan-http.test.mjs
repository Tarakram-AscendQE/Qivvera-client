/**
 * The verification plan (spec/verification-workflow/SPEC-verification-plan.md): made from a coverage check, changed as new
 * versions, and approved only after both repositories' heads are read again. The rules are in plan-rules.test.mjs; the
 * cross-tenant negative is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENTS, author2 } from './evaluation-http-fixture.mjs';
import { SECRETS, json, leaks } from './evaluation-fakes.mjs';
import { key } from './policy-mapping-fixture.mjs';
import { H1 } from './evaluation-agents-fixture.mjs';
import { submitted, item, result, script, TESTS, COMMIT } from './coverage-fixture.mjs';
import { ENVIRONMENT_CHECK } from '../server/evaluation/plan-rules.mjs';

const PULL = 'GET https://api.github.com/repos/acme/app/pulls/6';
const BRANCH = 'GET https://api.github.com/repos/acme/verifiers/git/ref/heads/main';

/** A finished coverage check, GitHub answering with the commits it was made from, and the plan's calls. */
async function covered(t, { save = () => ({}), start = {}, action } = {}) {
  const h = await submitted(t, { action });
  const github = { head: H1, commit: COMMIT, down: false };
  const net = () => h.setNet({
    [PULL]: () => (github.down ? json(500, {}) : json(200, { head: { sha: github.head } })),
    [BRANCH]: () => json(200, { object: { sha: github.commit } }),
    '*': url => (url.startsWith(AGENTS.url + '/v1/coverage-checks/') ? json(202, { accepted: true }) : json(599, { message: 'unexpected ' + url })) });
  net();
  const check = async (over = {}) => {
    const started = await h.start(h.input({ ...start }));
    assert.equal(started.status, 202, started.text);
    const stored = await h.internal(started.body.check.id, 'save', result(h, { ...save(h), ...over }));
    assert.equal(stored.status, 200, JSON.stringify(stored.body));
    return started.body.check.id;
  };
  const checkId = await check();
  const plans = `/api/frozen-sets/${h.set.id}/plans`;
  const read = async (session = h.session) => (await h.call(plans, { session })).body;
  const make = (over = {}, session = h.session) => h.call(plans, { method: 'POST', session, data: { requestKey: key(), coverageCheckId: checkId, ...over } });
  const change = (plan, changes, over = {}, session = h.session) =>
    h.call(`/api/plans/${plan.id}/versions`, { method: 'POST', session, data: { requestKey: key(), digest: plan.digest, changes, ...over } });
  const approve = (plan, session = h.session, digest = plan.digest) => h.call(`/api/plans/${plan.id}/approve`, { method: 'POST', session, data: { digest } });
  return { ...h, github, check, checkId, readPlans: read, make, change, approve };
}
const refused = (res, status, error) => assert.deepEqual([res.status, res.body?.error], [status, error], res.text);
const drop = (h, over = {}) => ({ op: 'DROP_TEST', obligationId: h.o.id, path: TESTS[0].path, startLine: TESTS[0].startLine, reason: 'It tests another rule.', ...over });
const add = h => ({ op: 'ADD_TEST', obligationId: h.o.id, path: TESTS[2].path, startLine: TESTS[2].startLine, checks: 'ALL' });

test('plan HTTP / an Author makes one plan from the coverage check; everyone on the application reads it', async t => {
  const h = await covered(t);
  const before = await h.readPlans();
  assert.deepEqual([before.canMake, before.coverageCheckId, before.plan, before.makeBlocked], [true, h.checkId, null, null]);
  const requestKey = key();
  const made = await h.make({ requestKey });
  assert.equal(made.status, 201, made.text);
  const { plan } = made.body;
  assert.deepEqual([plan.version, plan.approval, plan.staleReason, plan.blockers, plan.body.trial], [1, null, null, [], false]);
  assert.deepEqual(plan.body.lines.map(l => [l.obligationId, l.action, l.tests.map(x => x.title)]), [[h.o.id, 'RUN', ['requester cannot approve']]]);
  assert.deepEqual([plan.body.pins.headSha, plan.body.pins.automationCommit, plan.body.environment.title], [H1, COMMIT, ENVIRONMENT_CHECK]);
  assert.match(plan.automationRepository, /^[\w.-]+\/[\w.-]+$/, 'so the page can link to each test');
  assert.deepEqual(plan.body.lines[0].policies.map(p => p.policyObligationId), ['FIN-001.1'], 'the confirmed link, with the policy it names');
  const again = await h.make({ requestKey });
  assert.deepEqual([again.status, again.body.replayed, again.body.plan.id], [200, true, plan.id]);
  refused(await h.make(), 409, 'PLAN_EXISTS');
  refused(await h.make({ coverageCheckId: key() }), 409, 'COVERAGE_CHANGED');

  const mine = await h.readPlans();
  assert.deepEqual([mine.canMake, mine.canChange, mine.canApprove, mine.tests.length, mine.history.length], [false, true, true, 4, 1]);
  for (const who of ['authority', 'viewer']) {
    const theirs = await h.readPlans(h.sessions[who]);
    assert.deepEqual([theirs.plan.id, theirs.canMake, theirs.canChange, theirs.canApprove, theirs.tests], [plan.id, false, false, false, null], who);
    assert.equal((await h.change(plan, [drop(h)], {}, h.sessions[who])).status, 403, who);
    assert.equal((await h.approve(plan, h.sessions[who])).status, 403, who);
  }
  assert.equal((await h.call(`/api/frozen-sets/${h.set.id}/plans`, { session: h.sessions.other })).status, 403, 'no role on the application');
  assert.deepEqual(leaks(made.text + JSON.stringify(mine)), []);
});

test('plan HTTP / a change is a new version with who and why; approval covers only the version and digest that were shown', async t => {
  const h = await covered(t);
  const v1 = (await h.make()).body.plan;
  refused(await h.change(v1, [drop(h, { reason: '' })]), 400, 'INVALID_FIELD');
  refused(await h.change(v1, []), 400, 'INVALID_FIELD');
  const v2 = (await h.change(v1, [drop(h)])).body.plan;
  assert.deepEqual([v2.version, v2.body.lines[0].action, v2.blockers.map(b => b.code)], [2, 'UNDECIDED', ['UNDECIDED_LINES']]);
  assert.deepEqual(v2.body.lines[0].changes.map(c => [c.by, c.reason]), [[v2.createdBy, 'It tests another rule.']]);
  refused(await h.approve(v2), 409, 'PLAN_BLOCKED');
  refused(await h.change(v1, [drop(h)]), 409, 'PLAN_CHANGED');
  refused(await h.approve(v1), 409, 'PLAN_CHANGED');
  refused(await h.approve(v2, h.session, v1.digest), 409, 'PLAN_CHANGED');
  // Two changes of the same version at once: one is stored, the other is told to reload.
  const both = await Promise.all([h.change(v2, [add(h)]), h.change(v2, [add(h)])]);
  assert.deepEqual(both.map(r => r.status).sort(), [201, 409]);
  const v3 = both.find(r => r.status === 201).body.plan;
  const approved = await h.approve(v3);
  assert.equal(approved.status, 200, approved.text);
  assert.deepEqual([approved.body.replayed, approved.body.plan.approval.approvedBy, approved.body.plan.approval.headSha, approved.body.plan.approval.automationCommit],
    [false, v3.createdBy, H1, COMMIT]);
  assert.equal((await h.approve(v3)).body.replayed, true);
  const tokens = h.net().calls.filter(c => c.url.startsWith('https://api.github.com')).map(c => c.init.headers.Authorization);
  assert.deepEqual([...new Set(tokens)].sort(), [`Bearer ${SECRETS.aut}`, `Bearer ${SECRETS.dev}`].sort(), 'each repository is read with its own token');
  // A change after approval is a new version, not approved; the approval stays with the version it was for.
  const v4 = (await h.change(v3, [{ op: 'SET_SUITE', path: TESTS[0].path, startLine: TESTS[0].startLine, included: false }])).body.plan;
  assert.deepEqual([v4.version, v4.approval], [4, null]);
  const seen = await h.readPlans();
  assert.deepEqual([seen.plan.id, seen.history.map(p => [p.version, !!p.approvedBy])], [v4.id, [[4, false], [3, true], [2, false], [1, false]]]);
  for (const sql of ["UPDATE verification_plans SET body = '{}'", 'DELETE FROM verification_plan_approvals', 'DELETE FROM verification_plans'])
    await assert.rejects(h.sql(sql), /PLAN_IS_FINAL/, sql);
});

for (const [moved, from, words] of [['pull request', 'head', /newer commit on GitHub/], ['automation repository', 'commit', /automation repository has a newer commit/]]) {
  test(`plan HTTP / a newer commit of the ${moved} refuses the approval and leaves the plan out of date`, async t => {
    const h = await covered(t);
    const { plan } = (await h.make()).body;
    h.github.down = true;
    const down = await h.approve(plan);
    assert.ok(down.status >= 500, down.text);
    assert.equal((await h.readPlans()).plan.staleReason, null, 'GitHub not answering says nothing about the plan');
    h.github.down = false;
    h.github[from] = 'f'.repeat(40);
    const res = await h.approve(plan);
    refused(res, 409, 'PLAN_STALE');
    assert.match(res.body.message, words);
    h.github[from] = from === 'head' ? H1 : COMMIT;
    const seen = await h.readPlans();
    assert.match(seen.plan.staleReason, words);
    assert.deepEqual([seen.canApprove, seen.canChange, seen.plan.approval], [false, false, null]);
    refused(await h.approve(plan), 409, 'PLAN_STALE');
    assert.equal((await h.sql('SELECT count(*)::int AS n FROM verification_plan_approvals'))[0].n, 0);
    const [note] = (await h.notes(h.session)).notifications.filter(n => n.kind === 'PLAN_STALE');
    assert.deepEqual([note.ref, words.test(note.message)], [h.set.id, true]);
    // The same coverage check would only give the same out-of-date plan again.
    assert.deepEqual([seen.canMake, seen.makeBlocked?.code, words.test(seen.makeBlocked?.message)], [false, 'PLAN_STALE', true]);
    refused(await h.make(), 409, 'PLAN_STALE');
    // A newer check reads the automation repository again, but this set stays frozen for the old pull request commit.
    const newer = await h.check();
    const remade = await h.make({ coverageCheckId: newer });
    if (from === 'commit') assert.equal(remade.status, 201, remade.text);
    else refused(remade, 409, 'PLAN_STALE');
  });
}

test('plan HTTP / a newer good coverage check makes the plan out of date; a running, failed or no-AI one does not', async t => {
  const h = await covered(t);
  const v1 = (await h.make()).body.plan;
  const noAi = await h.start(h.input({ aiConfirmed: false }));
  assert.equal((await h.readPlans()).plan.staleReason, null, 'still running');
  const plain = result(h, { model: null, items: [item(h, { scriptStatus: 'NOT_CONFIRMED', matches: [script({ verdict: null, quote: null, reason: null })] })] });
  assert.equal((await h.internal(noAi.body.check.id, 'save', plain)).status, 200);
  const failed = await h.start();
  assert.equal((await h.internal(failed.body.check.id, 'fail', { tenant: 'test', code: 'MODEL_FAILED', message: 'No answer.' })).status, 200);
  const still = await h.readPlans();
  assert.deepEqual([still.plan.staleReason, still.canApprove, still.coverageCheckId], [null, true, h.checkId]);

  const newer = await h.check();
  const old = await h.readPlans();
  assert.deepEqual([old.plan.staleReason, old.canApprove, old.canMake, old.coverageCheckId], ['Coverage was checked again.', false, true, newer]);
  refused(await h.approve(v1), 409, 'PLAN_STALE');
  refused(await h.change(v1, [drop(h)]), 409, 'PLAN_STALE');
  const next = await h.make({ coverageCheckId: newer });
  assert.deepEqual([next.status, next.body.plan.version, next.body.plan.staleReason], [201, 2, null]);
});

test('plan HTTP / no plan without a check made with AI, or from one that kept no test list; a trial stays a trial', async t => {
  const plain = await covered(t, { start: { aiConfirmed: false }, save: h => ({ model: null, items: [item(h, { scriptStatus: 'NOT_CONFIRMED', matches: [] })] }) });
  assert.equal((await plain.readPlans()).makeBlocked.code, 'NO_COVERAGE_CHECK');
  refused(await plain.make(), 409, 'NO_COVERAGE_CHECK');
  const h = await covered(t, { save: () => ({ testList: null }) });
  assert.equal((await h.readPlans()).makeBlocked.code, 'TEST_LIST_NOT_RECORDED');
  refused(await h.make(), 409, 'TEST_LIST_NOT_RECORDED');
  const trial = await covered(t, { action: 'REMOVE' });
  const { plan } = (await trial.make()).body;
  assert.deepEqual([plan.body.trial, plan.body.lines[0].policies], [true, []]);
});

test('plan HTTP / another Author is told a plan is ready; the one who made it is not', async t => {
  const h = await covered(t);
  await h.grant(author2, 'AUTHOR');
  await h.make();
  const notes = async s => (await h.notes(s)).notifications.filter(n => n.kind === 'PLAN_READY');
  assert.equal((await notes(h.session)).length, 0);
  const [note] = await notes(h.sessions.other);
  assert.equal(note.message, 'Verification plan for pull request #6 is ready to read: 1 to run, 0 to update, 0 to write, 0 gaps, 0 undecided.');
});
