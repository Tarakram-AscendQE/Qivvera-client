/**
 * Test coverage of a frozen set (spec/verification-workflow/SPEC-test-coverage.md): starting a check after the policy
 * check, what the agents service is asked, and what it may save. The cross-tenant negative is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AGENTS } from './evaluation-http-fixture.mjs';
import { SECRETS, leaks } from './evaluation-fakes.mjs';
import { MODEL, saved } from './policy-mapping-fixture.mjs';
import { submitted, script, item, listed, result, TESTS, COMMIT } from './coverage-fixture.mjs';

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
  assert.deepEqual(obligations[0].policies, ['The person who requested a bank account change cannot approve it.'], 'the words of the policy the Author linked to it, and no other');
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
  assert.deepEqual(h.asked[0].body.obligations.map(o => o.policies), [[]], 'the link was removed, so no policy is named');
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

test('coverage HTTP / a test that contradicts its obligation becomes one question to the Authors, with both texts exact', async t => {
  const h = await submitted(t);
  const { check } = (await h.start()).body, [policy] = saved(h).policies;
  const own = h.o.statement.slice(0, 24), criterion = h.o.acceptanceCriteria[0], ofPolicy = policy.statement.slice(0, 24);
  const conflict = (over = {}) => script({ verdict: 'CONFLICT', quote: 'expect(res.status()).toBe(200)', obligationQuote: own, reason: 'It expects the approval to go through.', ...over });
  const save = (matches, over = {}) => h.internal(check.id, 'save', result(h, { items: [item(h, { scriptStatus: 'NEEDS_UPDATE', scriptReason: 'A test disagrees with it.', matches, ...over })] }));
  const refused = async (res, code) => { const { status, body } = await res; assert.deepEqual([status, body.error], [400, code], JSON.stringify(body)); };
  await refused(save([conflict()], { scriptStatus: 'COVERED' }), 'STATUS_MISMATCH');                   // a contradiction covers nothing
  await refused(save([conflict({ obligationQuote: `${own} and more` })]), 'QUOTE_NOT_EXACT');
  await refused(save([conflict({ obligationQuote: own.toUpperCase() })]), 'QUOTE_NOT_EXACT');
  await refused(save([conflict({ obligationQuote: undefined })]), 'INVALID_FIELD');
  await refused(save([script({ verdict: 'PARTIAL', obligationQuote: own })]), 'UNKNOWN_FIELD');         // only a contradiction quotes it
  assert.deepEqual(await h.sql('SELECT id FROM test_conflicts'), [], 'a refused save keeps no question');

  const at = i => ({ path: TESTS[i].path, startLine: TESTS[i].startLine, endLine: TESTS[i].endLine, title: TESTS[i].fullTitle, modifier: TESTS[i].modifier });
  const stored = await save([conflict(), conflict({ ...at(2), obligationQuote: criterion }), conflict({ ...at(3), obligationQuote: ofPolicy })]);
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  const rows = await h.sql('SELECT * FROM test_conflicts ORDER BY test_line');
  assert.deepEqual(rows.map(r => [r.test_line, r.test_title, r.obligation_quote, r.policy_obligation_id]), [[3, 'requester cannot approve', own, null],
    [16, 'masks the account', criterion, null], [20, 'old check', ofPolicy, policy.policyObligationId]], 'the own title, and which text was quoted');
  assert.deepEqual([rows[0].coverage_check_id, rows[0].conflict_check_id, rows[0].automation_commit, rows[0].model], [check.id, null, COMMIT, MODEL]);
  assert.equal((await h.read()).checks[0].items[0].matches[0].obligationQuote, own, 'the coverage list shows both texts');
  assert.match((await h.sql("SELECT message FROM notifications WHERE kind = 'COVERAGE_READY'"))[0].message, /3 tests disagree with their obligations and wait for an Author's answer/);
  assert.deepEqual(await h.sql("SELECT id FROM notifications WHERE kind = 'CONFLICT_FOUND'"), [], 'the only Author started the check and was told with it');

  // Final, from a running check only, and the same disagreement found again at that commit is the same question.
  for (const sql of ['DELETE FROM test_conflicts', "UPDATE test_conflicts SET reason = 'x'"]) await assert.rejects(h.sql(sql), /CONFLICT_IS_FINAL/);
  await assert.rejects(h.sql(`INSERT INTO test_conflicts SELECT gen_random_uuid()::text, frozen_set_id, obligation_id, coverage_check_id, NULL, automation_commit, test_path, 99, test_title,
    test_quote, obligation_quote, NULL, reason, model, found_at FROM test_conflicts LIMIT 1`), /CONFLICT_NEEDS_A_RUNNING_CHECK/);
  const again = (await h.start()).body.check;
  const second = await h.internal(again.id, 'save', result(h, { items: [item(h, { matches: [script({ ...at(2) }), conflict()] })] }));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal((await h.sql('SELECT count(*)::int AS n FROM test_conflicts'))[0].n, 3, 'another test covers it, and the question stays one');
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
  // A test case that contradicts the obligation is listed for an update. It never runs, so there is no question about it.
  const disagrees = quote => [item(h, { caseStatus: 'NEEDS_UPDATE', caseReason: 'A test case disagrees with it.', matches: [script(), { ...caseMatch('Expect 403.'), verdict: 'CONFLICT', obligationQuote: quote }] })];
  assert.equal((await h.internal(check.id, 'save', result(h, { items: disagrees('not its words') }))).body.error, 'QUOTE_NOT_EXACT');
  const failed = await h.internal(check.id, 'fail', { tenant: 'test', code: 'MODEL_FAILED', message: 'The model gave no answer.' });
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  const [ended] = (await h.read()).checks;
  assert.deepEqual([ended.status, ended.failureCode, ended.items], ['FAILED', 'MODEL_FAILED', []]);
  assert.equal((await h.sql("SELECT count(*)::int AS n FROM notifications WHERE kind = 'COVERAGE_FAILED'"))[0].n, 1);
  const next = await h.start();
  assert.deepEqual([next.status, next.body.check.number], [202, 2]);
});
