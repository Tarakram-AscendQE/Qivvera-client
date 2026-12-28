/**
 * The rules of a verification result (spec/verification-workflow/SPEC-disposition.md), the pure part: no database, model or network.
 * The states and the order of the rules are those of PR assurance (backend/core/pr-assurance.ts), fed from a plan and its runs.
 *
 * - decide: every completed run of a frozen set, oldest first, to a state for each obligation and one result. The latest run and its
 *   plan say what is tested now; a failure of any of the runs counts, because a later pass does not erase it. An Author's answer to a
 *   question the analyst raised about a test (test-conflicts.mjs) can take that test out, and then keeps the obligation from holding.
 * - headline: the result's reason as one or two sentences.
 *
 * Whatever no rule allows is not READY.
 */
import { runs as lineRuns } from './run-rules.mjs';

export const RESULT_FORMAT = 'qivvera-verification-result/1';
export const RESULT_RULES_VERSION = 2;

const LEVELS = ['low', 'medium', 'high', 'critical'];
const placeOf = t => `${t.line ?? t.startLine} ${t.path}`;

/** Critical unless every policy of the obligation states a lower severity. */
export const isCritical = policies => !policies.length || policies.some(p => !['low', 'medium', 'high'].includes(p.severity));

/** The tests this line had run: a test marked skip was never asked for. */
const askedBy = line => (lineRuns(line) ? line.tests.filter(t => !t.modifier) : []);

/** The answered question that says this test, as it is at the run's automation commit, is wrong for this obligation. */
const wrongTest = (conflicts, line, run, t) => conflicts.find(c => c.answer === 'TEST_WRONG' && c.obligationId === line.obligationId
    && c.automationCommit === run.automationCommit && placeOf(c) === placeOf(t))?.id ?? null;

/** Every failure at a check of this obligation's tests, newest run first, with the answered question that sets it aside. */
function failuresOf(line, runs, conflicts) {
    const now = new Set(askedBy(line).map(t => t.title));
    return [...runs].reverse().flatMap(run => {
        if (!run.results?.counts) return [];
        const then = new Set(run.lines.filter(l => l.obligationId === line.obligationId).flatMap(askedBy).map(placeOf));
        return run.results.tests.filter(t => t.outcome === 'FAILED_AT_CHECK' && (then.has(placeOf(t)) || now.has(t.title))).map(t => {
            const error = t.times[0].errors.find(e => e.check);
            return { runId: run.id, runNumber: run.number, automationCommit: run.automationCommit, path: t.path, line: t.line, title: t.title,
                message: error?.message ?? '', cut: error?.cut ?? false, at: error ? { path: error.path, line: error.line } : null,
                conflictId: wrongTest(conflicts, line, run, t) };
        });
    });
}

function itemOf(line, runs, conflicts) {
    const latest = runs.at(-1), did = new Map(latest.results.tests.map(t => [placeOf(t), t]));
    const tests = line.tests.map(t => {
        const place = { path: t.path, line: t.startLine }, asked = askedBy(line).includes(t), result = asked ? did.get(placeOf(t)) : undefined;
        return { ...place, title: t.title, checks: t.checks, by: t.by, outcome: asked ? result?.outcome ?? 'MISSING' : null, reason: result?.times[0]?.reason ?? '',
            conflictId: asked ? wrongTest(conflicts, line, latest, place) : null };
    });
    const failures = failuresOf(line, runs, conflicts), found = conflicts.filter(c => c.obligationId === line.obligationId);
    const wrong = found.some(c => c.answer === 'OBLIGATION_WRONG') ? 'OBLIGATION_WRONG' : found.some(c => c.answer === 'TEST_WRONG' && c.automationCommit === latest.automationCommit) ? 'TEST_WRONG' : null;
    const stated = line.policies.length > 0 && line.policies.every(p => LEVELS.includes(p.severity));
    return { obligationId: line.obligationId, obligationVersion: line.obligationVersion, title: line.title, statement: line.statement, ...stateOf(line, tests, failures, latest, wrong),
        severity: isCritical(line.policies) ? 'critical' : LEVELS.findLast(level => line.policies.some(p => p.severity === level)), severityStated: stated,
        policies: line.policies.map(p => ({ policyId: p.policyId, policyObligationId: p.policyObligationId })), plan: { action: line.action, mode: line.mode, reason: line.reason },
        tests, failures };
}

/**
 * The first that applies: broken, could not be checked, not fully tested, supported. `wrong`: an Author said that the obligation is wrong,
 * or a test of it that is still there at this automation commit. It then cannot hold, also when another test covers all of it.
 */
function stateOf(line, tests, failures, latest, wrong) {
    if (failures.some(f => f.conflictId === null)) return { state: 'VIOLATED', why: 'FAILED' };
    const asked = tests.filter(t => t.outcome !== null), counted = asked.filter(t => t.conflictId === null);
    if (counted.length && !latest.results.counts) return { state: 'NOT_ASSESSED', why: 'RUN_DOES_NOT_COUNT' };
    if (counted.some(t => t.outcome !== 'PASSED')) return { state: 'NOT_ASSESSED', why: 'COULD_NOT_RUN' };
    if (wrong) return { state: 'INSUFFICIENT', why: wrong };
    const all = line.together ? asked.length > 1 : asked.some(t => t.checks === 'ALL');
    if (line.action === 'RUN' && all) return { state: 'SUPPORTED', why: 'PASSED' };
    if (line.action === 'UPDATE' && line.mode === 'REPLACE') return { state: 'INSUFFICIENT', why: 'TEST_OUTDATED' };
    if (!line.tests.length) return { state: 'INSUFFICIENT', why: 'NO_TEST' };
    return { state: 'INSUFFICIENT', why: asked.length ? 'PART_ONLY' : 'NO_TEST_RAN' };
}

/** The first rule that applies. A combination without a rule is INDETERMINATE. */
function ruleFor(items, damaged) {
    const any = predicate => items.some(predicate);
    if (!items.length) return ['INDETERMINATE', 'NOTHING_ASSESSED'];
    if (any(i => !i.policies.length)) return ['INDETERMINATE', 'NO_POLICY'];
    if (any(i => i.state === 'NOT_ASSESSED' && i.severity === 'critical')) return ['INDETERMINATE', 'CRITICAL_NOT_ASSESSED'];
    if (any(i => i.state === 'VIOLATED')) return ['NOT_READY', 'VIOLATED'];
    if (any(i => i.state === 'INSUFFICIENT')) return ['NOT_READY', 'INSUFFICIENT'];
    if (any(i => i.state !== 'SUPPORTED')) return ['INDETERMINATE', 'NOT_ASSESSED'];
    return damaged.length ? ['INDETERMINATE', 'EVIDENCE_DAMAGED'] : ['READY', 'ALL_SUPPORTED'];
}

/**
 * `runs`: the completed runs of one frozen set that are not trials, oldest first: { id, number, automationCommit, lines, results }, with
 * the lines of the plan each ran and what resultsOf (run-rules.mjs) says of its evidence. A run whose evidence or plan can no longer be
 * trusted has null for both. `conflicts`: every question about a test of this set that disagrees with its obligation, with its newest answer
 * or null: { id, obligationId, path, startLine, automationCommit, answer }.
 */
export function decide({ runs, conflicts = [] }) {
    const latest = runs.at(-1), damagedRuns = runs.filter(r => !r.results || !r.lines).map(r => r.number);
    if (!latest || damagedRuns.includes(latest.number)) throw new Error('EVIDENCE_DAMAGED');
    const readable = runs.filter(r => r.results && r.lines);
    const items = latest.lines.map(line => itemOf(line, readable, conflicts));
    const [disposition, code] = ruleFor(items, damagedRuns);
    const warnings = latest.results.tests.filter(t => !t.planned && !t.environment && t.outcome !== 'PASSED').map(t => ({ path: t.path, line: t.line, title: t.title, outcome: t.outcome }));
    return { disposition, code, items, warnings, damagedRuns };
}

const obligations = n => `obligation${n === 1 ? '' : 's'}`;
export function headline({ code, items, damagedRuns }) {
    const n = (state, critical = false) => items.filter(i => i.state === state && (!critical || i.severity === 'critical')).length;
    const total = items.length, violated = n('VIOLATED'), insufficient = n('INSUFFICIENT'), open = n('NOT_ASSESSED'), critical = n('NOT_ASSESSED', true);
    const none = items.filter(i => !i.policies.length).length;
    switch (code) {
        case 'ALL_SUPPORTED': return total === 1 ? 'The accepted obligation holds: its approved tests passed.' : `All ${total} accepted obligations hold: their approved tests passed.`;
        case 'VIOLATED': return [`${violated} of ${total} ${obligations(total)} ${violated === 1 ? 'is' : 'are'} broken.`,
            insufficient && `${insufficient} more ${insufficient === 1 ? 'is' : 'are'} not fully tested.`, open && `${open} more could not be checked.`].filter(Boolean).join(' ');
        case 'INSUFFICIENT': return [`${insufficient} of ${total} ${obligations(total)} ${insufficient === 1 ? 'is' : 'are'} not fully tested.`, open && `${open} more could not be checked.`].filter(Boolean).join(' ');
        case 'CRITICAL_NOT_ASSESSED': return `${critical} critical ${obligations(critical)} could not be checked.`;
        case 'NOT_ASSESSED': return `${open} of ${total} ${obligations(total)} could not be checked.`;
        case 'NO_POLICY': return `${none} of ${total} ${obligations(total)} ${none === 1 ? 'has' : 'have'} no policy.`;
        case 'EVIDENCE_DAMAGED': return `The stored evidence of ${damagedRuns.length === 1 ? 'run' : 'runs'} ${damagedRuns.join(', ')} is damaged or missing, so this cannot be called ready.`;
        default: return 'There is nothing to decide from.';
    }
}
