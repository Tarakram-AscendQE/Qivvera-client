// The rules of a verification run (spec/verification-workflow/SPEC-test-execution.md). The results are a real check run's text,
// saved from the runner with real Playwright (automation/verification-runner: npm run sample).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { testsOf, runProblem, readCheckRun, resultsOf, MAX_RUN_TESTS } from '../server/evaluation/run-rules.mjs';
import { ENVIRONMENT_CHECK } from '../server/evaluation/plan-rules.mjs';

const TEXT = readFileSync(new URL('./fixtures/verification-check-run.json', import.meta.url), 'utf8').trim();
const SENT = JSON.parse(TEXT), FACTS = JSON.parse(SENT.evidence);
const ASKED = [...new Map(FACTS.tests.map(t => [`${t.path}:${t.line}`, { path: t.path, line: t.line, title: t.title, environment: t.title === ENVIRONMENT_CHECK, planned: true }])).values()];
const RUN = { runId: SENT.runId, appCommit: FACTS.appCommit, automationCommit: FACTS.automationCommit, asked: ASKED };
/** The same text with changed facts, and with a digest that matches them unless `sent` says otherwise. */
const changed = (edit, sent = {}) => {
  const facts = structuredClone(FACTS);
  edit(facts);
  const evidence = JSON.stringify(facts);
  return JSON.stringify({ ...SENT, evidence, sha256: createHash('sha256').update(evidence).digest('hex'), ...sent });
};

const planned = (path, startLine, over = {}) => ({ path, startLine, title: `test ${startLine}`, modifier: '', ambiguous: false, ...over });
const line = (action, tests = [], mode = null) => ({ action, mode, tests });
const plan = (over = {}) => ({ environment: planned('env.ts', 1, { title: ENVIRONMENT_CHECK }), lines: [], suites: [], ...over });
const places = body => testsOf(body).map(t => `${t.path}:${t.line}${t.environment ? ' environment' : ''}${t.planned ? ' planned' : ''}`);

test('run rules / a plan runs the environment check, Run lines, extending Update lines and ticked suggestions, each once', () => {
  const body = plan({ lines: [
    line('RUN', [planned('b.ts', 20), planned('a.ts', 3), planned('a.ts', 9, { modifier: 'skip' })]),
    line('UPDATE', [planned('a.ts', 3), planned('a.ts', 5)], 'EXTEND'), line('UPDATE', [planned('a.ts', 7)], 'REPLACE'), line('WRITE'), line('GAP')],
    suites: [{ ...planned('a.ts', 11), included: true }, { ...planned('a.ts', 13), included: false }] });
  assert.deepEqual(places(body), ['a.ts:3 planned', 'a.ts:5 planned', 'a.ts:11', 'b.ts:20 planned', 'env.ts:1 environment']);
  assert.equal(runProblem(body), null);
});

test('run rules / the plan says when it has nothing to run, or too much', () => {
  assert.equal(runProblem(plan({ lines: [line('WRITE'), line('UPDATE', [planned('a.ts', 7)], 'REPLACE')], suites: [{ ...planned('a.ts', 11), included: true }] })).code, 'NO_TEST_TO_RUN');
  const many = n => plan({ lines: [line('RUN', Array.from({ length: n }, (_, i) => planned('a.ts', i + 1)))] });
  assert.equal(runProblem(many(MAX_RUN_TESTS - 1)), null, 'the environment check is one of them');
  assert.deepEqual([runProblem(many(MAX_RUN_TESTS)).code, /51 tests/.test(runProblem(many(MAX_RUN_TESTS)).message)], ['TOO_MANY_TESTS', true]);
});

const OUTCOMES = {
  FAILED_AT_CHECK: ['check fails', 'check fails inside a step', 'soft check fails, then the test goes on', 'check fails, then the clean-up hangs',
    'soft check fails, then the test times out', 'polled check fails in its own time', 'retried block fails in its own time', 'serial first fails',
    'element check fails in its own time', 'marks itself as expected to fail and fails', 'fails, then passes when repeated'],
  DID_NOT_REACH: ['check fails while arranging', 'check fails in a step while arranging', 'soft check fails while arranging', 'check fails in a fixture', 'check fails in a hook',
    'check fails while cleaning up', 'times out', 'polled check is cut off by the test time', 'retried block is cut off by the test time',
    'element check is cut off by the test time', 'click times out', 'script error', 'caught check, then a script error', 'throws its own error',
    'marks itself as expected to fail and passes', 'first after a failing beforeAll', 'second after a failing beforeAll', 'serial second never runs'],
  SKIPPED: ['skips itself'],
  PASSED: [ENVIRONMENT_CHECK, 'passes', 'caught check, then passes'],
};

test('run rules / what every kind of ending means, from real results', () => {
  const read = readCheckRun(TEXT, RUN);
  assert.equal(read.problem, undefined);
  assert.deepEqual([read.sha256, read.evidence], [SENT.sha256, SENT.evidence]);
  const results = resultsOf(read.facts, ASKED);
  assert.deepEqual([results.counts, results.problem], [true, null]);
  const by = outcome => results.tests.filter(t => t.outcome === outcome).map(t => t.title).sort();
  for (const [outcome, titles] of Object.entries(OUTCOMES)) assert.deepEqual(by(outcome), [...titles].sort(), outcome);
  assert.equal(results.tests.length, Object.values(OUTCOMES).flat().length, 'every test is accounted for');

  const of = title => results.tests.find(t => t.title === title);
  assert.deepEqual(of('check fails, then the clean-up hangs').times[0].errors.map(e => e.check), [true, false], 'the failed check comes first');
  assert.deepEqual(of('fails, then passes when repeated').times.map(t => [t.outcome, t.attempt]), [['FAILED_AT_CHECK', 1], ['PASSED', 2]]);
  assert.equal(of('skips itself').times[0].reason, 'not at this commit');
  assert.match(of('second after a failing beforeAll').times[0].reason, /never started/);
  assert.match(of('polled check is cut off by the test time').times[0].reason, /ran out of time/);
  assert.match(of('check fails in a fixture').times[0].reason, /set-up or clean-up/);
  assert.match(of('throws its own error').times[0].reason, /not a check/);
});

test('run rules / an asked test without a result is missing', () => {
  const read = readCheckRun(changed(f => { f.tests = f.tests.filter(t => t.title !== 'passes'); }), RUN);
  assert.equal(resultsOf(read.facts, ASKED).tests.find(t => t.title === 'passes').outcome, 'MISSING');
});

test('run rules / no test counts unless the right version ran from start to end', () => {
  const env = f => f.tests.find(t => t.title === ENVIRONMENT_CHECK);
  const problem = edit => { const { facts } = readCheckRun(changed(edit), RUN), r = resultsOf(facts, ASKED); assert.equal(r.counts, false); return r.problem; };
  assert.match(problem(f => { env(f).status = 'failed'; }), /did not pass/);
  assert.match(problem(f => { f.tests = f.tests.filter(t => t !== env(f)); }), /did not pass/);
  assert.match(problem(f => { env(f).title = 'something else'; }), /did not pass/);
  assert.match(problem(f => { f.appVersion.same = false; }), /changed to another version/);
  assert.match(problem(f => { f.appVersion = { start: null, end: null, same: false }; }), /did not say which version/);
  assert.equal(resultsOf(FACTS, ASKED.filter(t => !t.environment)).counts, false);
});

test('run rules / anything that is not this run\'s evidence is refused, with the reason', () => {
  const cases = [
    [null, /no readable text/], ['x'.repeat(70_000), /no readable text/], ['{', /expected form/], ['null', /do not belong/],
    [JSON.stringify({ ...SENT, runId: 'other' }), /do not belong/], [JSON.stringify({ ...SENT, kind: 'qivvera.pr-assessment/v1' }), /do not belong/],
    [JSON.stringify({ ...SENT, evidence: SENT.evidence + ' ' }), /SHA-256/], [JSON.stringify({ ...SENT, evidence: undefined }), /SHA-256/],
    [changed(f => { f.runId = 'other'; }), /do not belong/], [changed(f => { f.appCommit = 'd'.repeat(40); }), /another commit of the application/],
    [changed(f => { f.automationCommit = f.automationCommit.slice(0, 7); }), /another commit of the automation/],
    [changed(f => { f.tests[1].line += 1000; }), /not asked for/],
    [changed(f => { f.tests[1].status = 'great'; }), /expected form/], [changed(f => { f.tests[1].errors = null; }), /expected form/],
    [changed(f => { f.tests = {}; }), /expected form/], [changed(f => { f.appVersion = null; }), /expected form/], [changed(f => { f.tests[0].title = 7; }), /expected form/],
  ];
  for (const [raw, reason] of cases) {
    const read = readCheckRun(raw, RUN);
    assert.match(read.problem, reason, String(raw).slice(0, 80));
    assert.equal(read.facts, undefined);
  }
});

test('run rules / a run that reports a problem gives its reason, never evidence', () => {
  const read = readCheckRun(JSON.stringify({ kind: SENT.kind, runId: SENT.runId, problem: 'The application did not build or start at this commit.', evidence: SENT.evidence, sha256: SENT.sha256 }), RUN);
  assert.deepEqual(read, { problem: 'The application did not build or start at this commit.' });
});
