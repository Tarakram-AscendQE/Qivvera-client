/**
 * The rules of a verification run (spec/verification-workflow/SPEC-test-execution.md), the pure part: no database or network.
 *
 * - testsOf / runProblem: which tests a plan runs, and why it can run none.
 * - readFacts: what of a run's facts is accepted as evidence, whoever ran the tests. The text comes from outside: anything unexpected
 *   refuses it. readCheckRun unpacks it from GitHub first.
 * - resultsOf: what each test did, worked out from the plain facts. It says what happened, never READY or NOT READY.
 */
import { createHash } from 'node:crypto';
import { ENVIRONMENT_CHECK } from './plan-rules.mjs';

/** The facts of one run are kept as one text of limited length (execution/runner/shared.mjs). */
export const MAX_RUN_TESTS = 50;
export const RUN_KIND = 'qivvera.verification-run/1';
export const FACTS_KIND = 'qivvera.verification-evidence/1';
/** Worst first: when a test ran more than once, the worst counts. */
export const OUTCOMES = ['FAILED_AT_CHECK', 'DID_NOT_REACH', 'MISSING', 'SKIPPED', 'PASSED'];

const MAX_TEXT = 65_535, MAX_RESULTS = 1000;
const STATUSES = ['passed', 'failed', 'timedOut', 'skipped', 'interrupted'];
const placeOf = t => `${t.line} ${t.path}`;

/**
 * The tests a plan runs, each once: the environment check, the tests on Run lines and on Update lines that extend a test, and
 * the suggested ones left ticked (neither `environment` nor `planned`: warnings only).
 */
export function testsOf(body) {
    const found = new Map();
    const add = (t, as) => {
        const test = { path: t.path, line: t.startLine, title: t.title, environment: false, planned: false };
        found.set(placeOf(test), { ...test, ...found.get(placeOf(test)), ...as });
    };
    if (body.environment) add(body.environment, { environment: true });
    for (const line of body.lines) if (runs(line)) for (const t of line.tests) if (!t.modifier) add(t, { planned: true });
    for (const t of body.suites) if (t.included) add(t, {});
    return [...found.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
}
/** Whether a plan line's tests run: not a test it replaces, writes or leaves as a gap. */
export const runs = line => line.action === 'RUN' || (line.action === 'UPDATE' && line.mode === 'EXTEND');

/** Why this plan cannot be run, or null. It does not stop approval: a plan may only ask for tests to be written. */
export function runProblem(body) {
    const tests = testsOf(body);
    if (!tests.some(t => t.planned)) return { code: 'NO_TEST_TO_RUN', message: 'This plan names no existing test to run. New tests come in a later step.' };
    if (tests.length > MAX_RUN_TESTS) return { code: 'TOO_MANY_TESTS', message: `This plan would run ${tests.length} tests, and one run can hold ${MAX_RUN_TESTS}. Untick suggested tests or drop planned ones.` };
    return null;
}

const text = (value, max) => typeof value === 'string' && value.length <= max;
const count = value => Number.isSafeInteger(value) && value >= 0;
const step = s => !!s && text(s.category, 50) && text(s.title, 200);
const errorShape = e => !!e && text(e.message, 2000) && typeof e.cut === 'boolean' && typeof e.testTimeout === 'boolean' && (e.line === null || count(e.line))
    && (e.path === null || text(e.path, 1000)) && (e.raisedBy === null || step(e.raisedBy)) && Array.isArray(e.within) && e.within.length <= 100 && e.within.every(step);
const testShape = t => !!t && text(t.path, 500) && count(t.line) && text(t.title, 500) && text(t.project, 100) && count(t.attempt) && STATUSES.includes(t.status)
    && STATUSES.includes(t.expectedStatus) && count(t.durationMs) && text(t.note, 300) && count(t.moreErrors) && Array.isArray(t.errors) && t.errors.length <= 10 && t.errors.every(errorShape);
const factsShape = f => f?.kind === FACTS_KIND && Array.isArray(f.tests) && f.tests.length <= MAX_RESULTS && f.tests.every(testShape)
    && Array.isArray(f.errors) && f.errors.length <= 10 && f.errors.every(e => text(e, 2000)) && typeof f.appVersion?.same === 'boolean'
    && [f.appVersion.start, f.appVersion.end].every(v => v === null || text(v, 300));

const refused = why => ({ problem: `The results were not accepted: ${why}` });

/**
 * The facts of the run Qivvera started: { facts, evidence, sha256 } when they are accepted as evidence, or { problem } with the
 * reason. `asked` is the list the run was started with.
 */
export function readFacts(evidence, { runId, appCommit, automationCommit, asked }) {
    let facts;
    if (typeof evidence !== 'string' || evidence.length > MAX_TEXT) return refused('they are not in the expected form.');
    try { facts = JSON.parse(evidence); } catch { return refused('they are not in the expected form.'); }
    if (!factsShape(facts)) return refused('they are not in the expected form.');
    if (facts.runId !== runId) return refused('they do not belong to this run.');
    if (facts.appCommit !== appCommit) return refused('they are for another commit of the application.');
    if (facts.automationCommit !== automationCommit) return refused('they are for another commit of the automation repository.');
    const known = new Set(asked.map(placeOf));
    const extra = facts.tests.find(t => !known.has(placeOf(t)));
    if (extra) return refused(`a test that was not asked for ran (${extra.path}:${extra.line}).`);
    return { facts, evidence, sha256: createHash('sha256').update(evidence).digest('hex') };
}

/** One check run's text from GitHub: its envelope, then the facts in it. */
export function readCheckRun(raw, run) {
    if (typeof raw !== 'string' || raw.length > MAX_TEXT) return refused('GitHub returned no readable text.');
    let sent;
    try { sent = JSON.parse(raw); } catch { return refused('they are not in the expected form.'); }
    if (sent?.kind !== RUN_KIND || sent.runId !== run.runId) return refused('they do not belong to this run.');
    if (typeof sent.problem === 'string') return { problem: sent.problem.slice(0, 1500) || 'The run gave no reason.' };
    if (typeof sent.evidence !== 'string' || createHash('sha256').update(sent.evidence).digest('hex') !== sent.sha256) return refused('they do not match their SHA-256.');
    return readFacts(sent.evidence, run);
}

const SETUP = ['hook', 'fixture'];
const isSetup = s => SETUP.includes(s.category) || (s.category === 'test.step' && s.title.startsWith('arrange:'));
/** This error is a check that failed: raised by an `expect`, outside setup, that was not still waiting when time ran out. */
const failedCheck = e => e.raisedBy?.category === 'expect' && !e.within.some(isSetup) && !e.testTimeout;

/** What one time running a test means. Playwright reports `timedOut` only when time ran out before any check had failed. */
export function outcomeOf(t) {
    if (t.status === 'failed' && t.errors.some(failedCheck)) return 'FAILED_AT_CHECK';
    if (t.status === 'skipped' && t.expectedStatus === 'skipped') return 'SKIPPED';
    return t.status === 'passed' && t.expectedStatus === 'passed' ? 'PASSED' : 'DID_NOT_REACH';
}

function whyNot(t) {
    if (t.status === 'skipped') return t.expectedStatus === 'skipped' ? t.note : 'It never started, because the set-up or an earlier test of its group failed.';
    if (t.expectedStatus !== 'passed') return 'It marks itself as expected to fail.';
    if (t.status === 'timedOut' || t.errors.some(e => e.testTimeout)) return 'It ran out of time.';
    if (t.status === 'interrupted') return 'It was stopped.';
    return t.errors.some(e => e.within.some(isSetup) || (e.raisedBy && isSetup(e.raisedBy))) ? 'Its set-up or clean-up failed.' : 'It ended with an error that is not a check.';
}

/** Each asked test with what it did, in the order it was asked; the errors that decide come first. */
export function resultsOf(facts, asked) {
    const tests = asked.map(a => {
        const times = facts.tests.filter(t => placeOf(t) === placeOf(a)).map(t => ({ outcome: outcomeOf(t), project: t.project, attempt: t.attempt, durationMs: t.durationMs,
            reason: ['SKIPPED', 'DID_NOT_REACH'].includes(outcomeOf(t)) ? whyNot(t) : '', moreErrors: t.moreErrors,
            errors: t.errors.map(e => ({ message: e.message, cut: e.cut, path: e.path, line: e.line, check: failedCheck(e) })).sort((x, y) => y.check - x.check) }))
            .sort((x, y) => OUTCOMES.indexOf(x.outcome) - OUTCOMES.indexOf(y.outcome));
        return { ...a, outcome: times[0]?.outcome ?? 'MISSING', times };
    });
    return { ...environmentOf(facts, tests), tests, errors: facts.errors };
}

/** Whether the results count at all: the environment check passed, and the application stayed the same build. */
function environmentOf(facts, tests) {
    const check = tests.find(t => t.environment);
    const named = facts.tests.filter(t => check && placeOf(t) === placeOf(check)).every(t => t.title === ENVIRONMENT_CHECK);
    let problem = null;
    if (!check || check.outcome !== 'PASSED' || !named) problem = `The check that the right commit was running (${ENVIRONMENT_CHECK}) did not pass, so no test of this run counts.`;
    else if (!facts.appVersion.same) problem = facts.appVersion.start === null || facts.appVersion.end === null
        ? 'The application did not say which version was running, so no test of this run counts.' : 'The application changed to another version during the run, so no test of this run counts.';
    return { counts: problem === null, problem };
}
