/**
 * Test coverage of a frozen set (spec/verification-workflow/SPEC-test-coverage.md): starting a check after the policy
 * check, what the agents service is asked, and what it may save. The cross-tenant negative is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AGENTS } from './evaluation-http-fixture.mjs';
import { SECRETS, json, leaks } from './evaluation-fakes.mjs';
import { running, saved, key, MODEL } from './policy-mapping-fixture.mjs';

const COMMIT = 'c'.repeat(40);

/** A frozen set whose policy check was submitted (PASSED, or STOPPED when the one link is removed), with the coverage calls. */
async function submitted(t, { action = 'CONFIRM', before } = {}) {
  const h = await running(t);
  assert.equal((await h.save(saved(h))).status, 200);
  const shown = (await h.read()).body.rounds[0];
  const done = await h.call(`/api/policy-mapping-rounds/${h.roundId}/submit`, { method: 'POST', session: h.session, data: {
    requestKey: key(), proposalsDigest: shown.proposalsDigest, decisions: shown.proposals.map(p => ({ proposalId: p.id, action })), added: [] } });
  assert.equal(done.status, 200, done.text);
  if (before) await before(h);
  const asked = [];
  h.setNet({ '*': (url, init) => {
    if (url.startsWith(AGENTS.url + '/v1/coverage-checks/')) { asked.push({ url, body: JSON.parse(init.body) }); return json(202, { accepted: true }); }
    return json(599, { message: 'unexpected ' + url });
  } });
  const path = `/api/frozen-sets/${h.set.id}/coverage`;
  const input = (over = {}) => ({ requestKey: key(), roundId: h.roundId, aiConfirmed: true, trial: action !== 'CONFIRM', ...over });
  const start = (data = input(), session = h.session) => h.call(path, { method: 'POST', session, data });
  const read = async (session = h.session) => (await h.call(path, { session })).body;
  const internal = async (checkId, what, data, token = AGENTS.token) => {
    const res = await fetch(`${h.base}/internal/coverage-checks/${checkId}/${what}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
    return { status: res.status, body: await res.json() };
  };
  return { ...h, asked, path, input, start, read, internal };
}

const script = (over = {}) => ({ source: 'SCRIPT', path: 'tests/bank.spec.ts', title: 'requester cannot approve', startLine: 3, endLine: 9, modifier: '',
  candidate: ['Calls POST /api/x'], verdict: 'COVERS', quote: 'expect(res.status()).toBe(403)', reason: 'It refuses self-approval.', ...over });
const item = (h, over = {}) => ({ obligationId: h.o.id, obligationVersion: h.o.version, scriptStatus: 'COVERED', scriptReason: '',
  caseStatus: 'NOT_CHECKED', caseReason: 'The Xray tests have not been indexed yet. Use Index now.', matches: [script()], ...over });
const listed = (startLine, endLine, title, over = {}) => ({ path: 'tests/bank.spec.ts', title, fullTitle: title, startLine, endLine, modifier: '', ...over });
const TESTS = [listed(3, 9, 'requester cannot approve'), listed(11, 14, 'V1/qe-runs-head-commit'), listed(16, 18, 'masks the account'),
  listed(20, 22, 'old check', { fullTitle: 'bank changes > old check', modifier: 'skip' })];
const result = (h, over = {}) => ({ tenant: 'test', commit: COMMIT, model: MODEL, note: null, tests: 4, testList: TESTS, items: [item(h)], ...over });

test('coverage HTTP / an Author starts one check after a passed policy check; the agents service gets the obligations and tokens once', async t => {
  const h = await submitted(t);
  const before = await h.read();
  assert.deepEqual([before.canStart, before.trialRequired, before.roundId, before.checks], [true, false, h.roundId, []]);
  const wanted = h.input();
  const started = await h.start(wanted);
  assert.equal(started.status, 202, started.text);
  const { check } = started.body;
  assert.deepEqual([check.status, check.trial, check.number, check.aiConfirmed, check.automationRepository, check.caseNote],
    ['RUNNING', false, 1, true, 'acme/verifiers', 'The Xray tests have not been indexed yet. Use Index now.']);
  const [{ url, body }] = h.asked;
  assert.equal(url, `${AGENTS.url}/v1/coverage-checks/${check.id}/run`);
  const { secrets, obligations, ...rest } = body;
  assert.deepEqual(rest, { tenant: 'test', applicationId: h.appId, checkId: check.id, automation: { repository: 'acme/verifiers', defaultBranch: 'main' },
    model: MODEL, caseNote: check.caseNote, cases: [] });
  assert.deepEqual(secrets, { githubAutomation: SECRETS.aut, openrouterApiKey: SECRETS.or });
  assert.deepEqual(obligations.map(o => [o.id, o.version, o.statement, Array.isArray(o.apis), Array.isArray(o.jiraKeys)]),
    [[h.o.id, h.o.version, h.o.statement, true, true]]);
  const again = await h.start(wanted);
  assert.deepEqual([again.status, again.body.replayed, again.body.check.id, h.asked.length], [200, true, check.id, 1]);
  const second = await h.start();
  assert.deepEqual([second.status, second.body.error], [409, 'CHECK_RUNNING']);
  const viewer = await h.start(h.input(), h.sessions.viewer);
  assert.equal(viewer.status, 403);
  assert.deepEqual(leaks(started.text + again.text + JSON.stringify(await h.read())), []);
});

test('coverage HTTP / without AI no model or key is sent; a stopped policy check allows only a trial', async t => {
  const h = await submitted(t, { action: 'REMOVE' });
  assert.equal((await h.read()).trialRequired, true);
  const plain = await h.start(h.input({ trial: false, aiConfirmed: false }));
  assert.deepEqual([plain.status, plain.body.error], [409, 'TRIAL_REQUIRED']);
  const old = await h.start(h.input({ roundId: randomUUID(), aiConfirmed: false }));
  assert.deepEqual([old.status, old.body.error], [409, 'ROUND_CHANGED']);
  assert.equal(h.asked.length, 0);
  const trial = await h.start(h.input({ aiConfirmed: false }));
  assert.equal(trial.status, 202, trial.text);
  assert.deepEqual([trial.body.check.trial, trial.body.check.aiConfirmed], [true, false]);
  assert.deepEqual([h.asked[0].body.model, Object.keys(h.asked[0].body.secrets)], [null, ['githubAutomation']]);
  // No list (too many tests, or an older agents service): the check is stored, and the list is "not recorded".
  const unlisted = result(h, { model: null, items: [item(h, { scriptStatus: 'NOT_CONFIRMED', matches: [] })] });
  delete unlisted.testList;
  const stored = await h.internal(trial.body.check.id, 'save', unlisted);
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  assert.deepEqual(await h.sql('SELECT test_list FROM coverage_checks'), [{ test_list: null }]);
});

test('coverage HTTP / the save is all or nothing and every status must agree with what was found', async t => {
  const h = await submitted(t);
  const { check } = (await h.start()).body;
  const refused = async (data, code, status = 400) => {
    const res = await h.internal(check.id, 'save', data);
    assert.deepEqual([res.status, res.body.error], [status, code], JSON.stringify(res.body));
  };
  await refused(result(h, { tenant: 'other' }), 'TENANT_MISMATCH', 409);
  await refused(result(h, { items: [] }), 'ITEMS_MISMATCH');
  await refused(result(h, { items: [item(h), item(h)] }), 'ITEMS_MISMATCH');
  await refused(result(h, { items: [item(h, { matches: [] })] }), 'STATUS_MISMATCH');                       // covered by nothing
  await refused(result(h, { items: [item(h, { matches: [script({ modifier: 'skip' })] })] }), 'STATUS_MISMATCH');
  await refused(result(h, { items: [item(h, { scriptStatus: 'MISSING' })] }), 'STATUS_MISMATCH');
  await refused(result(h, { items: [item(h, { caseStatus: 'MISSING', caseReason: 'none' })] }), 'STATUS_MISMATCH');   // Xray was not read
  await refused(result(h, { model: null, note: 'By hand.' }), 'INVALID_FIELD');                            // a verdict with no model
  await refused(result(h, { model: 'other/model' }), 'MODEL_NOT_CONFIRMED', 409);
  await refused(result(h, { testList: TESTS.slice(0, 3) }), 'TEST_LIST_MISMATCH');                          // fewer than were read
  await refused(result(h, { testList: [listed(99, 99, 'another'), ...TESTS.slice(1)] }), 'TEST_LIST_MISMATCH');   // a match not in it
  assert.equal((await h.internal(check.id, 'save', result(h), 'not-the-token')).status, 401);
  assert.equal((await h.read()).checks[0].status, 'RUNNING');

  // Real quotes often run over several lines, with tabs.
  const quote = 'expect(res.status(), \"own request\")\n\t.toBe(403);';
  const stored = await h.internal(check.id, 'save', result(h, { items: [item(h, { matches: [script({ quote })] })] }));
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  await refused(result(h), 'CHECK_NOT_RUNNING', 409);
  const [done] = (await h.read(h.sessions.authority)).checks;
  assert.deepEqual([done.status, done.automationCommit, done.automationTests, done.model, done.outOfDate], ['DONE', COMMIT, 4, MODEL, false]);
  assert.deepEqual(done.items.map(i => [i.scriptStatus, i.caseStatus, i.matches[0].quote]), [['COVERED', 'NOT_CHECKED', quote]]);
  const [kept] = await h.sql('SELECT test_list FROM coverage_checks');
  assert.deepEqual(JSON.parse(kept.test_list), TESTS);
  assert.equal(done.testList, undefined, 'the list is not part of what the page reads');
  const notices = await h.sql("SELECT message FROM notifications WHERE kind = 'COVERAGE_READY'");
  assert.equal(notices.length, 1);
  assert.match(notices[0].message, /1 covered, 0 need an update, 0 missing/);
  await assert.rejects(h.sql('DELETE FROM coverage_items'), /COVERAGE_IS_FINAL/);
  await assert.rejects(h.sql("UPDATE coverage_checks SET status = 'RUNNING'"), /COVERAGE_IS_FINAL/);
});

test('coverage HTTP / Xray test cases go to the check and a quote from one must be exact; a failed check says why', async t => {
  const h = await submitted(t, { before: async h => {
    const at = new Date().toISOString();
    await h.sql(`INSERT INTO index_runs (id, application_id, trigger, target, status, started_at, finished_at)
      VALUES ($1, $2, 'MANUAL', 'XRAY', 'DONE', $3, $3)`, [randomUUID(), h.appId, at]);
    await h.sql(`INSERT INTO rag_xray_tests (id, application_id, test_key, test_type, summary, steps, linked_issue_keys, test_updated, content,
      content_digest, embedding, embedding_model, indexed_at) VALUES ($1, $2, 'VP-30', 'Manual', 'Requester cannot approve', 'Approve. Expect 403.',
      '{VP-9}', $3, 'text', $4, $5, 'm', $3)`, [randomUUID(), h.appId, at, 'a'.repeat(64), JSON.stringify(Array(1536).fill(0))]);
  } });
  const { check } = (await h.start()).body;
  assert.deepEqual([check.caseNote, check.caseTotal], [null, 1]);
  assert.deepEqual(h.asked[0].body.cases.map(c => [c.key, c.linkedIssueKeys]), [['VP-30', ['VP-9']]]);
  const caseMatch = quote => ({ source: 'CASE', key: 'VP-30', summary: 'Requester cannot approve', updated: null, candidate: [], verdict: 'COVERS', quote, reason: 'r' });
  const items = quote => [item(h, { caseStatus: 'COVERED', caseReason: '', matches: [script(), caseMatch(quote)] })];
  const made = await h.internal(check.id, 'save', result(h, { items: items('Expect 200.') }));
  assert.deepEqual([made.status, made.body.error], [400, 'QUOTE_NOT_EXACT']);
  const failed = await h.internal(check.id, 'fail', { tenant: 'test', code: 'MODEL_FAILED', message: 'The model gave no answer.' });
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  const [ended] = (await h.read()).checks;
  assert.deepEqual([ended.status, ended.failureCode, ended.items], ['FAILED', 'MODEL_FAILED', []]);
  assert.equal((await h.sql("SELECT count(*)::int AS n FROM notifications WHERE kind = 'COVERAGE_FAILED'"))[0].n, 1);
  const next = await h.start();
  assert.deepEqual([next.status, next.body.check.number], [202, 2]);
});
