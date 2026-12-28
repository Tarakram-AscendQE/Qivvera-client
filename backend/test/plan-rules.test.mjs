// The verification plan's rules (spec/verification-workflow/SPEC-verification-plan.md): pure, no database and no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPlan, applyChanges, withConflicts, blockers, ENVIRONMENT_CHECK } from '../server/evaluation/plan-rules.mjs';

const PINS = { frozenSetId: 'set-1', frozenSetDigest: 'sha256:aa', mappingRoundId: 'round-1', coverageCheckId: 'check-1',
  headSha: 'a'.repeat(40), automationCommit: 'c'.repeat(40), policiesCommit: 'd'.repeat(40) };
const listed = (path, startLine, title, over = {}) => ({ path, title, fullTitle: `bank > ${title}`, startLine, endLine: startLine + 3, modifier: '', ...over });
const SELF = listed('tests/bank.spec.ts', 10, 'V1/self-approval');
const PART = listed('tests/bank.spec.ts', 20, 'approver can approve');
const OTHER = listed('tests/bank.spec.ts', 30, 'V2/request-is-recorded');
const SKIPPED = listed('tests/bank.spec.ts', 40, 'old check', { modifier: 'skip' });
const MASK = listed('tests/ui.spec.ts', 5, 'V4/ui-masked');
const ENV = listed('tests/env.spec.ts', 1, ENVIRONMENT_CHECK);
const TESTS = [SELF, PART, OTHER, SKIPPED, MASK, ENV];

const obligation = (id, over = {}) => ({ id, version: 1, title: `Title ${id}`, statement: `Statement ${id}.`, apis: ['POST /api/x'], ...over });
const match = (t, verdict = 'COVERS') => ({ source: 'SCRIPT', path: t.path, title: t.fullTitle, startLine: t.startLine, endLine: t.endLine, modifier: t.modifier,
  candidate: [], verdict, quote: verdict && 'q', reason: verdict && 'r' });
const item = (id, scriptStatus, matches = [], over = {}) => ({ obligationId: id, obligationVersion: 1, scriptStatus, scriptReason: scriptStatus === 'COVERED' ? '' : 'Why.',
  caseStatus: 'NOT_CHECKED', caseReason: 'No Xray.', matches, ...over });
const build = (items, over = {}) => buildPlan({ pins: PINS, trial: false, testList: TESTS, policies: [], caseNote: 'The application has no Xray connection.',
  obligations: items.map(i => obligation(i.obligationId)), items, ...over });
const line = (plan, id) => plan.lines.find(l => l.obligationId === id);
const change = (plan, ...operations) => applyChanges(plan, operations, { email: 'author@example.com', testList: TESTS });
const at = t => ({ path: t.path, startLine: t.startLine });
const codes = plan => blockers(plan).map(b => b.code);

test('plan rules / each coverage status gives one action, and every obligation appears exactly once', () => {
  const plan = build([
    item('covered', 'COVERED', [match(SELF), match(PART, 'PARTIAL'), match(OTHER, null)]),
    item('update', 'NEEDS_UPDATE', [match(PART, 'PARTIAL')]),
    item('missing', 'MISSING'),
    item('unchecked', 'NOT_CHECKED'),
  ]);
  assert.deepEqual(plan.lines.map(l => [l.obligationId, l.action, l.mode]),
    [['covered', 'RUN', null], ['update', 'UPDATE', 'EXTEND'], ['missing', 'WRITE', null], ['unchecked', 'UNDECIDED', null]]);
  assert.deepEqual(line(plan, 'covered').tests.map(t => [t.title, t.fullTitle, t.checks, t.by]),
    [['V1/self-approval', 'bank > V1/self-approval', 'ALL', 'coverage'], ['approver can approve', 'bank > approver can approve', 'PART', 'coverage']],
    'a test that was only found, never judged, is not run');
  assert.deepEqual([plan.environment.title, plan.trial, plan.pins], [ENVIRONMENT_CHECK, false, PINS]);
});

test('plan rules / a missing test is a gap when the obligation names no endpoint, and a check never makes a plan without its test list', () => {
  const plan = build([item('logs', 'MISSING')], { obligations: [obligation('logs', { apis: [] })] });
  assert.equal(line(plan, 'logs').action, 'GAP');
  assert.match(line(plan, 'logs').reason, /names no endpoint/);
  assert.throws(() => build([item('a', 'MISSING')], { testList: null }), e => e.code === 'TEST_LIST_NOT_RECORDED');
  assert.throws(() => build([item('a', 'MISSING')], { obligations: [obligation('a'), obligation('b')] }), e => e.code === 'PLAN_ITEMS_MISMATCH');
});

test('plan rules / the Xray case is planned on its own, and not at all without an Xray connection', () => {
  const none = build([item('a', 'MISSING')]);
  assert.deepEqual([none.xray.read, line(none, 'a').case.action], [false, 'NOT_PLANNED']);
  const read = build([item('a', 'COVERED', [match(SELF)], { caseStatus: 'MISSING', caseReason: 'No case.' }),
    item('b', 'COVERED', [match(SELF), { source: 'CASE', key: 'VP-30', verdict: 'PARTIAL', candidate: [], quote: 'q', reason: 'r' }],
      { caseStatus: 'NEEDS_UPDATE', caseReason: 'Part.' })], { caseNote: null });
  assert.deepEqual(read.lines.map(l => [l.action, l.case.action, l.case.keys]), [['RUN', 'WRITE', []], ['RUN', 'UPDATE', ['VP-30']]]);
});

test('plan rules / suites are the other tests of the planned files, without skipped ones, and can be unticked', () => {
  const plan = build([item('a', 'COVERED', [match(SELF)])]);
  assert.deepEqual(plan.suites.map(s => [s.title, s.included]), [['approver can approve', true], ['V2/request-is-recorded', true]]);
  const unticked = change(plan, { op: 'SET_SUITE', ...at(OTHER), included: false });
  assert.deepEqual(unticked.suites.map(s => s.included), [true, false]);
  assert.deepEqual(plan.suites.map(s => s.included), [true, true], 'the version it was made from is not touched');
});

test('plan rules / the check a policy names is listed with its obligation; the policy\'s words are kept', () => {
  const policies = [{ obligationId: 'a', policyId: 'FIN-001', policyObligationId: 'FIN-001.1', verifier: 'playwright', check: 'V4/ui-masked', severity: 'critical' },
    { obligationId: 'a', policyId: 'FIN-001', policyObligationId: 'FIN-001.2', verifier: '', check: 'V9/nowhere', severity: 'critical' }];
  const plan = build([item('a', 'COVERED', [match(SELF)])], { policies });
  const a = line(plan, 'a');
  assert.deepEqual(a.named.map(n => [n.check, n.test?.path ?? null]), [['V4/ui-masked', 'tests/ui.spec.ts'], ['V9/nowhere', null]]);
  assert.deepEqual(a.policies.map(p => [p.policyObligationId, p.severity]), [['FIN-001.1', 'critical'], ['FIN-001.2', 'critical']]);
  assert.ok(plan.suites.some(s => s.title === 'V4/ui-masked'), 'a named test nobody judged runs as a warning-only suite');
  assert.deepEqual(a.tests.map(t => t.title), ['V1/self-approval'], 'and is not evidence until the Author adds it');
});

test('plan rules / dropping tests never leaves an empty run, and every change says who and why', () => {
  const plan = build([item('a', 'COVERED', [match(SELF), match(PART, 'PARTIAL')])]);
  const partOnly = change(plan, { op: 'DROP_TEST', obligationId: 'a', ...at(SELF), reason: 'It tests another rule.' });
  assert.deepEqual([line(partOnly, 'a').action, line(partOnly, 'a').mode], ['UPDATE', 'EXTEND']);
  const none = change(partOnly, { op: 'DROP_TEST', obligationId: 'a', ...at(PART), reason: 'Neither does this.' });
  assert.deepEqual([line(none, 'a').action, line(none, 'a').tests], ['UNDECIDED', []]);
  assert.deepEqual(line(none, 'a').changes.map(c => [c.by, c.reason]),
    [['author@example.com', 'It tests another rule.'], ['author@example.com', 'Neither does this.']]);
  assert.deepEqual(codes(none), ['UNDECIDED_LINES']);
});

test('plan rules / the Author adds a test by name, or decides gap or write, with a reason', () => {
  const plan = build([item('a', 'NOT_CHECKED'), item('b', 'MISSING')]);
  const added = change(plan, { op: 'ADD_TEST', obligationId: 'a', ...at(MASK), checks: 'ALL' });
  assert.deepEqual([line(added, 'a').action, line(added, 'a').tests[0].by], ['RUN', 'author@example.com']);
  assert.equal(line(change(plan, { op: 'SET_ACTION', obligationId: 'a', action: 'GAP', reason: 'Only visible in the screen.' }), 'a').action, 'GAP');
  assert.equal(line(change(plan, { op: 'SET_ACTION', obligationId: 'b', action: 'GAP', reason: 'No API for it.' }), 'b').action, 'GAP');
  for (const [operation, code] of [
    [{ op: 'ADD_TEST', obligationId: 'a', ...at(SKIPPED), checks: 'ALL' }, 'TEST_DOES_NOT_RUN'],
    [{ op: 'ADD_TEST', obligationId: 'a', path: 'tests/none.spec.ts', startLine: 1, checks: 'ALL' }, 'TEST_UNKNOWN'],
    [{ op: 'ADD_TEST', obligationId: 'a', ...at(ENV), checks: 'ALL' }, 'TEST_IS_ENVIRONMENT_CHECK'],
    [{ op: 'SET_ACTION', obligationId: 'b', action: 'GAP' }, 'INVALID_FIELD'],
    [{ op: 'SET_ACTION', obligationId: 'nobody', action: 'GAP', reason: 'x' }, 'INVALID_FIELD'],
    [{ op: 'SET_ACTION', obligationId: 'b', action: 'RUN', reason: 'x' }, 'INVALID_FIELD'],
    [{ op: 'DELETE_EVERYTHING' }, 'INVALID_FIELD'],
  ]) assert.throws(() => change(plan, operation), e => e.code === code, JSON.stringify(operation));
  assert.throws(() => change(added, { op: 'ADD_TEST', obligationId: 'a', ...at(MASK), checks: 'ALL' }), e => e.code === 'TEST_ALREADY_PLANNED');
  assert.throws(() => change(added, { op: 'SET_ACTION', obligationId: 'a', action: 'GAP', reason: 'x' }), e => e.code === 'LINE_HAS_TESTS');
});

test('plan rules / several partial tests check all of it only when the Author says so; an update can replace an outdated assertion', () => {
  const plan = build([item('a', 'NEEDS_UPDATE', [match(PART, 'PARTIAL'), match(OTHER, 'PARTIAL')])]);
  const together = change(plan, { op: 'CONFIRM_TOGETHER', obligationId: 'a', reason: 'One checks the refusal, one the record.' });
  assert.deepEqual([line(together, 'a').action, line(together, 'a').together], ['RUN', { by: 'author@example.com' }]);
  const dropped = change(together, { op: 'DROP_TEST', obligationId: 'a', ...at(OTHER), reason: 'Unrelated.' });
  assert.deepEqual([line(dropped, 'a').action, line(dropped, 'a').together], ['UPDATE', null], 'the confirmation was for those tests');
  const replace = change(plan, { op: 'SET_UPDATE_MODE', obligationId: 'a', mode: 'REPLACE', reason: 'It expects the old status.' });
  assert.equal(line(replace, 'a').mode, 'REPLACE');
  assert.throws(() => change(dropped, { op: 'CONFIRM_TOGETHER', obligationId: 'a', reason: 'x' }), e => e.code === 'NOT_ENOUGH_TESTS');
});

test('plan rules / approval is blocked without the environment check, and by a title that does not name one test', () => {
  const covered = [item('a', 'COVERED', [match(SELF)])];
  assert.deepEqual(codes(build(covered)), []);
  assert.deepEqual(codes(build(covered, { testList: [SELF] })), ['ENVIRONMENT_CHECK_MISSING']);
  assert.deepEqual(codes(build(covered, { testList: [SELF, ENV, listed('tests/copy.spec.ts', 3, 'V1/self-approval')] })), ['TEST_TITLE_AMBIGUOUS']);
  const made = listed('tests/loop.spec.ts', 3, 'refuses ${role}');
  assert.deepEqual(codes(build([item('a', 'COVERED', [match(made)])], { testList: [made, ENV] })), ['TEST_TITLE_NOT_FIXED']);
});

// D30: a test that disagrees with its obligation, and what an Author's answer to the question does to the plan.
const disagrees = (t, answers = [], over = {}) => ({ id: `q-${t.startLine}`, obligationId: 'a', automationCommit: PINS.automationCommit, path: t.path, startLine: t.startLine, title: t.title,
  testQuote: 'toBe(200)', obligationQuote: 'Statement a.', policy: null, reason: 'It expects the approval to go through.', afterFailure: false,
  answers: answers.map(([answer, checks = null, by = 'author@example.com'], i) => ({ number: i + 1, answer, checks, reason: 'Because.', by, at: `2026-12-28T10:0${i}:00.000Z` })), ...over });
const ask = (plan, ...conflicts) => withConflicts(plan, conflicts, { testList: TESTS });
const shown = (plan, id = 'a') => { const l = line(plan, id); return [l.action, l.mode, l.tests.map(t => [t.title, t.checks, t.by])]; };

test('plan rules / a line whose only test disagrees is never approved without its question', () => {
  const plan = build([item('a', 'NEEDS_UPDATE', [match(SELF, 'CONFLICT')])]);
  assert.deepEqual([shown(plan), codes(plan)], [['UNDECIDED', null, []], ['UNDECIDED_LINES']]);
});

test('plan rules / a test that disagrees is not planned: the question is open, nothing else can be decided for it, and approval waits', () => {
  const plan = ask(build([item('a', 'NEEDS_UPDATE', [match(SELF, 'CONFLICT')]), item('b', 'COVERED', [match(PART)])]), disagrees(SELF));
  assert.deepEqual(shown(plan), ['UNDECIDED', null, []]);
  assert.match(line(plan, 'a').reason, /disagrees/);
  assert.deepEqual(line(plan, 'a').conflicts, [{ id: 'q-10', automationCommit: PINS.automationCommit, ...at(SELF), title: SELF.title, testQuote: 'toBe(200)', obligationQuote: 'Statement a.', policy: null,
    reason: 'It expects the approval to go through.', afterFailure: false, answer: null }]);
  assert.deepEqual(codes(plan), ['CONFLICT_OPEN'], 'one reason, not also "undecided"');
  assert.match(blockers(plan)[0].message, /^1 test disagrees/);
  assert.ok(!plan.suites.some(s => s.title === SELF.title), 'nor is it suggested as a suite');
  for (const operation of [{ op: 'ADD_TEST', ...at(SELF), checks: 'ALL' }, { op: 'SET_ACTION', action: 'GAP', reason: 'Skip it.' }])
    assert.throws(() => change(plan, { obligationId: 'a', ...operation }), e => e.code === 'TEST_DISAGREES' && e.status === 409, operation.op);
  // Another test can be planned meanwhile, but the question still waits: also when that test checks all of it.
  const other = change(plan, { op: 'ADD_TEST', obligationId: 'a', ...at(MASK), checks: 'ALL' });
  assert.deepEqual([line(other, 'a').action, codes(other)], ['RUN', ['CONFLICT_OPEN']]);
  const covered = ask(build([item('a', 'COVERED', [match(MASK), match(SELF, 'CONFLICT')])]), disagrees(SELF));
  assert.deepEqual([shown(covered), codes(covered)], [['RUN', null, [['V4/ui-masked', 'ALL', 'coverage']]], ['CONFLICT_OPEN']]);
});

test('plan rules / "the test is wrong": it is replaced, never run, added or suggested, and the answer is in the log', () => {
  const open = ask(build([item('a', 'NEEDS_UPDATE', [match(SELF, 'CONFLICT')])]), disagrees(SELF));
  const plan = ask(open, disagrees(SELF, [['TEST_WRONG']]));
  assert.deepEqual([shown(plan), codes(plan)], [['UPDATE', 'REPLACE', []], []]);
  assert.deepEqual(line(plan, 'a').conflicts[0].answer, { number: 1, answer: 'TEST_WRONG', checks: null, reason: 'Because.', by: 'author@example.com', at: '2026-12-28T10:00:00.000Z' });
  assert.deepEqual(line(plan, 'a').changes.map(c => [c.by, /wrong/.test(c.what), c.reason]), [['author@example.com', true, 'Because.']]);
  assert.ok(!plan.suites.some(s => s.title === SELF.title));
  assert.deepEqual(line(open, 'a').conflicts[0].answer, null, 'the version it was made from is not touched');
  assert.throws(() => change(plan, { op: 'ADD_TEST', obligationId: 'a', ...at(SELF), checks: 'ALL' }), e => e.code === 'TEST_DISAGREES');
  assert.throws(() => change(plan, { op: 'SET_UPDATE_MODE', obligationId: 'a', mode: 'EXTEND', reason: 'x' }), e => e.code === 'NO_TEST_TO_EXTEND');
  assert.equal(line(change(plan, { op: 'SET_ACTION', obligationId: 'a', action: 'WRITE', reason: 'A new one is simpler.' }), 'a').action, 'WRITE');
  // A test the analyst called covering in a newer check of the same commit is still wrong; another one keeps the line running.
  const both = ask(build([item('a', 'COVERED', [match(SELF), match(MASK)])]), disagrees(SELF, [['TEST_WRONG']]));
  assert.deepEqual(shown(both), ['RUN', null, [['V4/ui-masked', 'ALL', 'coverage']]]);
  const dropped = change(both, { op: 'DROP_TEST', obligationId: 'a', ...at(MASK), reason: 'Unrelated.' });
  assert.deepEqual([shown(dropped), line(dropped, 'a').conflicts.length], [['UPDATE', 'REPLACE', []], 1], 'dropping a test never clears an answer');
  // Two partial tests confirmed together are no longer the two that were confirmed.
  const together = change(build([item('a', 'NEEDS_UPDATE', [match(SELF, 'PARTIAL'), match(PART, 'PARTIAL')])]), { op: 'CONFIRM_TOGETHER', obligationId: 'a', reason: 'Both.' });
  assert.deepEqual([shown(ask(together, disagrees(SELF, [['TEST_WRONG']]))), line(ask(together, disagrees(SELF, [['TEST_WRONG']])), 'a').together],
    [['UPDATE', 'EXTEND', [['approver can approve', 'PART', 'coverage']]], null]);
  // What the Author decided about the other tests stands when the wrong one was not among them.
  const rest = change(build([item('a', 'NEEDS_UPDATE', [match(PART, 'PARTIAL'), match(OTHER, 'PARTIAL')])]), { op: 'CONFIRM_TOGETHER', obligationId: 'a', reason: 'Both.' });
  const kept = ask(rest, disagrees(SELF, [['TEST_WRONG']]));
  assert.deepEqual([line(kept, 'a').action, line(kept, 'a').together], ['RUN', { by: 'author@example.com' }]);
  // The same test may be right for another obligation.
  const two = ask(build([item('a', 'NEEDS_UPDATE', [match(SELF, 'CONFLICT')]), item('b', 'COVERED', [match(SELF)])]), disagrees(SELF, [['TEST_WRONG']]));
  assert.deepEqual([shown(two)[2], shown(two, 'b')[2].length], [[], 1]);
});

test('plan rules / "they do not disagree": the test is planned with how much the Author says it checks, and as part of it when nobody said', () => {
  const base = build([item('a', 'NEEDS_UPDATE', [match(SELF, 'CONFLICT')])]);
  const by = 'author@example.com';
  assert.deepEqual(shown(ask(base, disagrees(SELF, [['NO_CONFLICT', 'ALL']]))), ['RUN', null, [['V1/self-approval', 'ALL', by]]]);
  assert.deepEqual(shown(ask(base, disagrees(SELF, [['NO_CONFLICT', 'PART']]))), ['UPDATE', 'EXTEND', [['V1/self-approval', 'PART', by]]]);
  assert.deepEqual(shown(ask(base, disagrees(SELF, [['NO_CONFLICT']]))), ['UPDATE', 'EXTEND', [['V1/self-approval', 'PART', by]]], 'never all of it by default');
  // Found after it failed: it is planned already, and what it checks stays as it was.
  const planned = build([item('a', 'COVERED', [match(SELF)])]);
  assert.deepEqual(shown(ask(planned, disagrees(SELF, [['NO_CONFLICT']], { afterFailure: true }))), ['RUN', null, [['V1/self-approval', 'ALL', 'coverage']]]);
  // Two disagreements about one test: it waits for both answers, and one "wrong" is enough to keep it out.
  const second = answers => disagrees(SELF, answers, { id: 'q-second', testQuote: 'toBe(201)' });
  const one = ask(base, disagrees(SELF, [['NO_CONFLICT', 'ALL']]), second([]));
  assert.deepEqual([shown(one)[2], codes(one)], [[], ['CONFLICT_OPEN']]);
  assert.deepEqual(shown(ask(one, disagrees(SELF, [['NO_CONFLICT', 'ALL']]), second([['TEST_WRONG']])))[2], []);
  assert.equal(shown(ask(one, disagrees(SELF, [['NO_CONFLICT', 'ALL']]), second([['NO_CONFLICT', 'ALL']])))[0], 'RUN');
});

test('plan rules / "the obligation is wrong" blocks approval, also from another automation commit; a changed answer is followed', () => {
  const base = build([item('a', 'NEEDS_UPDATE', [match(SELF, 'CONFLICT')])]);
  const wrong = ask(base, disagrees(SELF, [['OBLIGATION_WRONG']]));
  assert.deepEqual([shown(wrong), codes(wrong)], [['UNDECIDED', null, []], ['OBLIGATION_WRONG']]);
  assert.match(blockers(wrong)[0].message, /new version/);
  assert.throws(() => change(wrong, { op: 'SET_ACTION', obligationId: 'a', action: 'GAP', reason: 'x' }), e => e.code === 'TEST_DISAGREES');
  const elsewhere = { automationCommit: 'e'.repeat(40) }, covered = build([item('a', 'COVERED', [match(MASK)])]);
  assert.deepEqual(codes(ask(covered, disagrees(SELF, [['OBLIGATION_WRONG']], elsewhere))), ['OBLIGATION_WRONG'], 'the obligation did not change with the test');
  for (const answers of [[], [['TEST_WRONG']], [['NO_CONFLICT', 'ALL']], [['OBLIGATION_WRONG'], ['TEST_WRONG']]])
    assert.deepEqual(ask(covered, disagrees(SELF, answers, elsewhere)), covered, 'a question about the test at another commit is not about this one');
  // Each newer answer takes the place of the one before.
  const fixed = ask(wrong, disagrees(SELF, [['OBLIGATION_WRONG'], ['TEST_WRONG']]));
  assert.deepEqual([shown(fixed), codes(fixed), line(fixed, 'a').changes.length], [['UPDATE', 'REPLACE', []], [], 2]);
  const kept = ask(fixed, disagrees(SELF, [['OBLIGATION_WRONG'], ['TEST_WRONG'], ['NO_CONFLICT', 'ALL', 'second@example.com']]));
  assert.deepEqual([shown(kept), line(kept, 'a').changes.at(-1).by], [['RUN', null, [['V1/self-approval', 'ALL', 'second@example.com']]], 'second@example.com']);
  const back = ask(kept, disagrees(SELF, [['OBLIGATION_WRONG'], ['TEST_WRONG'], ['NO_CONFLICT', 'ALL'], ['TEST_WRONG']]));
  assert.deepEqual(shown(back), ['UPDATE', 'REPLACE', []]);
});

test('plan rules / questions that are already in the plan change nothing, and neither do later changes by the Author', () => {
  const answered = disagrees(SELF, [['NO_CONFLICT', 'ALL']]);
  const plan = ask(build([item('a', 'NEEDS_UPDATE', [match(SELF, 'CONFLICT')])]), answered);
  assert.deepEqual(ask(plan, answered), plan);
  const dropped = change(plan, { op: 'DROP_TEST', obligationId: 'a', ...at(SELF), reason: 'It tests another rule.' });
  assert.deepEqual(ask(dropped, answered), dropped, 'the answer does not bring the dropped test back');
  assert.deepEqual([shown(dropped), codes(dropped)], [['UNDECIDED', null, []], ['UNDECIDED_LINES']]);
  assert.equal(change(dropped, { op: 'ADD_TEST', obligationId: 'a', ...at(SELF), checks: 'PART' }).lines[0].tests.length, 1);
  const old = structuredClone(build([item('a', 'COVERED', [match(SELF)])]));
  for (const l of old.lines) delete l.conflicts;
  assert.deepEqual(codes(old), [], 'a plan from before there were questions can still be read');
});
