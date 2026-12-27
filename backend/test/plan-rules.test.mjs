// The verification plan's rules (spec/verification-workflow/SPEC-verification-plan.md): pure, no database and no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPlan, applyChanges, blockers, ENVIRONMENT_CHECK } from '../server/evaluation/plan-rules.mjs';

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
