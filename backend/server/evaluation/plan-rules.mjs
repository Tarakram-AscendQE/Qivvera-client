/**
 * The verification plan's rules (spec/verification-workflow/SPEC-verification-plan.md), the pure part: no database, model or
 * network. Code builds the plan from a coverage check; no model writes any line of it.
 *
 * - buildPlan: one line for each accepted obligation. Only a test the check judged can be planned; a test that was merely found
 *   never is.
 * - applyChanges: the Author's operations on a plan, giving the next version's body. The input is never changed. A test is named
 *   by where it is (path, startLine) and taken from the check's own list, so a request cannot invent one.
 * - withConflicts: the questions about tests that disagree with their obligation (D30), and what an Author's answers change. An answer
 *   is followed when it is new to the plan; what the Author changed afterwards stays.
 * - blockers: why a version cannot be approved. Everything it needs is in the body, which is what the digest covers.
 */
import { InputError } from '../errors.mjs';

export const PLAN_FORMAT = 'qivvera-verification-plan/1';
export const PLAN_RULES_VERSION = 2;
/** The same check PR assurance requires (backend/core/pr-assurance.ts): without it no result counts. */
export const ENVIRONMENT_CHECK = 'V1/qe-runs-head-commit';

const CASE_ACTIONS = { COVERED: 'NONE', NEEDS_UPDATE: 'UPDATE', MISSING: 'WRITE', NOT_CHECKED: 'NOT_PLANNED', NOT_CONFIRMED: 'NOT_PLANNED' };
const NO_ENDPOINT = 'It names no endpoint, so Qivvera cannot write an API test for it.';
const PART_ONLY = 'The tests listed check only part of it.';
const SKIPPED_ONLY = 'The test that checks all of it is marked skip, fixme or fail, so it does not run as written.';
const NONE_LEFT = 'No test is planned for it. Add one, ask for one to be written, or mark a gap.';
const DISAGREES = 'A test disagrees with it. The question about that test comes first.';
const REPLACE_WRONG = 'Its test is wrong, so it must be changed to check what the obligation says.';

const fail = (code, message, status = 400) => new InputError(code, message, status);
const placeOf = t => `${t.startLine} ${t.path}`;
const byPlace = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.startLine - b.startLine);

/** The check's tests as a plan stores them, with whether the title a run reports names exactly one of them. */
function catalogue(testList) {
    if (!Array.isArray(testList)) throw fail('TEST_LIST_NOT_RECORDED', 'This coverage check kept no list of the tests. Check coverage again, then make the plan.', 409);
    const titles = new Map();
    for (const t of testList) titles.set(t.title, (titles.get(t.title) ?? 0) + 1);
    const tests = testList.map(t => ({ path: t.path, startLine: t.startLine, title: t.title, fullTitle: t.fullTitle, modifier: t.modifier,
        ambiguous: titles.get(t.title) > 1 }));
    return { tests, at: new Map(tests.map(t => [placeOf(t), t])) };
}

const isEnvironment = t => t.title === ENVIRONMENT_CHECK && !t.modifier;

/** The questions of a line; a plan made by older rules has none. */
const questions = line => line.conflicts ?? [];
const isOpen = q => q.answer === null;
const says = answer => q => q.answer?.answer === answer;
/** The test may not be used for this line: a question about it is open, or it was not answered with "they do not disagree". */
const disputed = (line, t) => questions(line).some(q => placeOf(q) === placeOf(t) && !says('NO_CONFLICT')(q));
/** Nothing else can be decided for this line first. */
const waits = line => questions(line).some(q => isOpen(q) || says('OBLIGATION_WRONG')(q));

/** RUN when something checks all of it and runs, or the Author said the partial tests do together; else it must be extended. */
function settle(line) {
    const runs = line.tests.filter(t => !t.modifier);
    if (!line.tests.length) Object.assign(line, waits(line) ? { action: 'UNDECIDED', mode: null, reason: DISAGREES }
        : questions(line).some(says('TEST_WRONG')) ? { action: 'UPDATE', mode: 'REPLACE', reason: REPLACE_WRONG } : { action: 'UNDECIDED', mode: null, reason: NONE_LEFT });
    else if (line.together || runs.some(t => t.checks === 'ALL')) Object.assign(line, { action: 'RUN', mode: null, reason: '' });
    else Object.assign(line, { action: 'UPDATE', mode: 'EXTEND', reason: line.tests.some(t => t.checks === 'ALL') ? SKIPPED_ONLY : PART_ONLY });
}

/** The other tests of the files a planned test is in, and the checks a policy names: warnings only, never evidence. */
function suitesOf(body, tests) {
    const planned = new Set([...body.lines.flatMap(l => l.tests), ...(body.environment ? [body.environment] : [])].map(placeOf));
    const files = new Set(body.lines.flatMap(l => l.tests).map(t => t.path));
    const named = new Set(body.lines.flatMap(l => l.named).flatMap(n => (n.test ? [placeOf(n.test)] : [])));
    const unticked = new Set(body.excluded.map(placeOf));
    return tests.filter(t => !planned.has(placeOf(t)) && !body.lines.some(l => disputed(l, t)) && (files.has(t.path) || named.has(placeOf(t))) && !t.modifier && !t.ambiguous && !t.title.includes('${'))
        .sort(byPlace).map(t => ({ ...t, included: !unticked.has(placeOf(t)) }));
}

export function buildPlan({ pins, trial, obligations, items, testList, policies, caseNote }) {
    const { tests, at } = catalogue(testList);
    const itemOf = new Map(items.map(i => [i.obligationId, i]));
    if (itemOf.size !== items.length || items.length !== obligations.length || obligations.some(o => itemOf.get(o.id)?.obligationVersion !== o.version))
        throw fail('PLAN_ITEMS_MISMATCH', 'The coverage check does not list exactly the accepted obligations of this frozen set.', 409);
    const lines = obligations.map(o => {
        const item = itemOf.get(o.id);
        const judged = item.matches.filter(m => m.verdict !== null);
        const planned = judged.filter(m => m.source === 'SCRIPT' && m.verdict !== 'CONFLICT').map(m => {
            const test = at.get(placeOf(m));
            if (!test) throw fail('PLAN_ITEMS_MISMATCH', 'A test the coverage check matched is not in its list of tests.', 409);
            return { ...test, checks: m.verdict === 'COVERS' ? 'ALL' : 'PART', by: 'coverage' };
        }).sort(byPlace);
        const linked = policies.filter(p => p.obligationId === o.id);
        const line = { obligationId: o.id, obligationVersion: o.version, title: o.title, statement: o.statement, action: 'UNDECIDED', mode: null,
            reason: item.scriptReason, endpoints: o.apis, tests: [], together: null,
            case: { action: caseNote !== null && item.caseStatus === 'MISSING' ? 'NOT_PLANNED' : CASE_ACTIONS[item.caseStatus],
                keys: judged.filter(m => m.source === 'CASE').map(m => m.key), reason: item.caseReason },
            policies: linked.map(p => ({ policyId: p.policyId, policyObligationId: p.policyObligationId, verifier: p.verifier, check: p.check, severity: p.severity })),
            named: [...new Set(linked.map(p => p.check).filter(Boolean))].map(check => ({ check, test: tests.find(t => t.title === check) ?? null })),
            conflicts: [], changes: [] };
        if (item.scriptStatus === 'COVERED') Object.assign(line, { action: 'RUN', reason: '', tests: planned.filter(t => !t.modifier) });
        else if (item.scriptStatus === 'NEEDS_UPDATE') Object.assign(line, planned.length ? { action: 'UPDATE', mode: 'EXTEND', tests: planned } : { reason: DISAGREES });
        else if (item.scriptStatus === 'MISSING') Object.assign(line, o.apis.length
            ? { action: 'WRITE' } : { action: 'GAP', reason: `${item.scriptReason} ${NO_ENDPOINT}` });
        return line;
    });
    const body = { format: PLAN_FORMAT, rules: PLAN_RULES_VERSION, pins, trial, xray: { read: caseNote === null, note: caseNote },
        environment: tests.find(isEnvironment) ?? null, lines, excluded: [], suites: [] };
    body.suites = suitesOf(body, tests);
    return body;
}

/** Whether a stored question matters at this automation commit: it is about a test there, or it was answered with "the obligation is wrong". */
export const isAbout = (q, automationCommit) => q.automationCommit === automationCommit || q.answers.at(-1)?.answer === 'OBLIGATION_WRONG';

const ANSWERED = {
    TEST_WRONG: () => 'is wrong: it must follow the obligation',
    OBLIGATION_WRONG: () => 'is right, and the obligation is wrong',
    NO_CONFLICT: a => `does not disagree with it${a.checks ? ` and checks ${a.checks === 'ALL' ? 'all' : 'part'} of it` : ''}`,
};

/**
 * The body with every question about its tests as it stands now; the same content when there is nothing new. `conflicts`: every question
 * of the frozen set (conflict-store.mjs). A question is about a test at one automation commit, so those of another commit are left out,
 * except an obligation found to be wrong: that does not change with the tests.
 */
export function withConflicts(body, conflicts, { testList }) {
    const next = structuredClone(body), { tests, at } = catalogue(testList);
    let changed = false;
    for (const line of next.lines) {
        const before = new Map(questions(line).map(q => [q.id, q]));
        const now = conflicts.filter(q => q.obligationId === line.obligationId && isAbout(q, body.pins.automationCommit)).map(q => ({ id: q.id, automationCommit: q.automationCommit, path: q.path, startLine: q.startLine,
            title: q.title, testQuote: q.testQuote, obligationQuote: q.obligationQuote, policy: q.policy, reason: q.reason, afterFailure: q.afterFailure, answer: q.answers.at(-1) ?? null }));
        const news = now.filter(q => !before.has(q.id) || before.get(q.id).answer?.number !== q.answer?.number);
        if (!news.length && now.length === before.size) continue;
        changed = true;
        line.conflicts = now;
        const planned = line.tests;
        const answered = news.filter(q => q.answer).sort((a, b) => (a.answer.at < b.answer.at ? -1 : 1));
        for (const q of answered) {
            line.changes.push({ by: q.answer.by, what: `Answered: "${q.title}" (${q.path}) ${ANSWERED[q.answer.answer](q.answer)}`, reason: q.answer.reason });
            const test = q.automationCommit === body.pins.automationCommit ? at.get(placeOf(q)) : undefined, already = line.tests.find(t => placeOf(t) === placeOf(q));
            if (says('TEST_WRONG')(q) && already) line.tests = line.tests.filter(t => t !== already);
            else if (says('NO_CONFLICT')(q) && test && !disputed(line, test)) {
                if (!already || q.answer.checks) line.tests = [...line.tests.filter(t => t !== already), { ...test, checks: q.answer.checks ?? 'PART', by: q.answer.by }].sort(byPlace);
            }
        }
        if (line.tests !== planned) line.together = null;
        if (line.tests !== planned || !line.tests.length) settle(line);
    }
    if (changed) next.suites = suitesOf(next, tests);
    return next;
}

const needReason = operation => {
    const reason = typeof operation.reason === 'string' ? operation.reason.trim() : '';
    if (!reason || reason.length > 500) throw fail('INVALID_FIELD', 'reason: say why, in 1–500 characters.');
    return reason;
};

/** Each operation: what it may name, and what it does to the body. `record` adds who and why to the line it changed. */
const OPERATIONS = {
    DROP_TEST(line, operation) {
        const test = line.tests.find(t => placeOf(t) === placeOf(operation));
        if (!test) throw fail('TEST_UNKNOWN', 'That test is not planned for this obligation.');
        const reason = needReason(operation);
        line.tests = line.tests.filter(t => t !== test);
        line.together = null;
        settle(line);
        return { what: `Dropped "${test.title}" (${test.path})`, reason };
    },
    ADD_TEST(line, operation, { catalogued, email }) {
        const test = catalogued.at.get(placeOf(operation));
        if (!test) throw fail('TEST_UNKNOWN', 'That test is not among the tests the coverage check read.');
        if (isEnvironment(test)) throw fail('TEST_IS_ENVIRONMENT_CHECK', 'The environment check runs every time; it does not check an obligation.');
        if (test.modifier) throw fail('TEST_DOES_NOT_RUN', 'That test is marked skip, fixme or fail, so it does not run as written.');
        if (disputed(line, test)) throw fail('TEST_DISAGREES', 'That test disagrees with this obligation. The question about it decides whether it can be used.', 409);
        if (line.tests.some(t => placeOf(t) === placeOf(test))) throw fail('TEST_ALREADY_PLANNED', 'That test is already planned for this obligation.', 409);
        if (!['ALL', 'PART'].includes(operation.checks)) throw fail('INVALID_FIELD', 'checks: ALL of the obligation, or PART of it.');
        const reason = operation.reason === undefined || operation.reason === '' ? '' : needReason(operation);
        line.tests = [...line.tests, { ...test, checks: operation.checks, by: email }].sort(byPlace);
        line.together = null;
        settle(line);
        return { what: `Added "${test.title}" (${test.path}), checking ${operation.checks === 'ALL' ? 'all' : 'part'} of it`, reason };
    },
    SET_ACTION(line, operation) {
        if (!['WRITE', 'GAP'].includes(operation.action)) throw fail('INVALID_FIELD', 'action: WRITE a new test, or mark a GAP.');
        if (line.tests.length) throw fail('LINE_HAS_TESTS', 'Drop the planned tests first.', 409);
        if (waits(line)) throw fail('TEST_DISAGREES', DISAGREES, 409);
        const reason = needReason(operation);
        Object.assign(line, { action: operation.action, mode: null, reason });
        return { what: operation.action === 'GAP' ? 'Marked as a gap' : 'Asked for a test to be written', reason };
    },
    SET_UPDATE_MODE(line, operation) {
        if (line.action !== 'UPDATE' || !['EXTEND', 'REPLACE'].includes(operation.mode))
            throw fail('INVALID_FIELD', 'mode: EXTEND or REPLACE, for a test that needs an update.');
        if (operation.mode === 'EXTEND' && !line.tests.length) throw fail('NO_TEST_TO_EXTEND', 'No test is left to extend: the one it had is wrong.', 409);
        const reason = needReason(operation);
        line.mode = operation.mode;
        return { what: operation.mode === 'REPLACE' ? 'Its assertion is outdated: replace it' : 'Extend it: its failures count', reason };
    },
    CONFIRM_TOGETHER(line, operation, { email }) {
        if (line.tests.filter(t => !t.modifier).length < 2) throw fail('NOT_ENOUGH_TESTS', 'Two or more tests that run are needed.', 409);
        const reason = needReason(operation);
        line.together = { by: email };
        settle(line);
        return { what: 'Confirmed that these tests together check all of it', reason };
    },
};

export function applyChanges(body, operations, { email, testList }) {
    if (!Array.isArray(operations) || !operations.length || operations.length > 500) throw fail('INVALID_FIELD', 'changes: 1–500 changes.');
    const next = structuredClone(body), catalogued = catalogue(testList);
    for (const operation of operations) {
        if (operation?.op === 'SET_SUITE') {
            if (typeof operation.included !== 'boolean' || !next.suites.some(s => placeOf(s) === placeOf(operation)))
                throw fail('INVALID_FIELD', 'changes: that is not a suggested suite.');
            next.excluded = next.excluded.filter(t => placeOf(t) !== placeOf(operation));
            if (!operation.included) next.excluded.push({ path: operation.path, startLine: operation.startLine });
            next.excluded.sort(byPlace);
        } else {
            const run = Object.hasOwn(OPERATIONS, operation?.op) ? OPERATIONS[operation.op] : null;
            const line = next.lines.find(l => l.obligationId === operation?.obligationId);
            if (!run || !line) throw fail('INVALID_FIELD', 'changes: an unknown change, or an obligation that is not in this plan.');
            const { what, reason } = run(line, operation, { catalogued, email });
            line.changes.push({ by: email, what, reason });
        }
        next.suites = suitesOf(next, catalogued.tests);
    }
    return next;
}

export function blockers(body) {
    const found = [];
    const open = body.lines.flatMap(questions).filter(isOpen).length, wrong = body.lines.filter(l => questions(l).some(says('OBLIGATION_WRONG'))).length;
    if (open) found.push({ code: 'CONFLICT_OPEN', message: `${open} test${open === 1 ? ' disagrees with its obligation' : 's disagree with their obligations'}. Answer the question${open === 1 ? '' : 's'} first.` });
    if (wrong) found.push({ code: 'OBLIGATION_WRONG', message: `${wrong} obligation${wrong === 1 ? ' was' : 's were'} found to be wrong, so the frozen set needs a new version. Qivvera cannot make one yet.` });
    const undecided = body.lines.filter(l => l.action === 'UNDECIDED' && !waits(l)).length;
    if (undecided) found.push({ code: 'UNDECIDED_LINES', message: `${undecided} obligation${undecided === 1 ? ' is' : 's are'} undecided.` });
    if (!body.environment)
        found.push({ code: 'ENVIRONMENT_CHECK_MISSING', message: `The automation repository has no test called ${ENVIRONMENT_CHECK} that runs, so no result could count.` });
    const planned = [...body.lines.flatMap(l => l.tests), ...(body.environment ? [body.environment] : [])];
    const titles = tests => [...new Set(tests.map(t => `"${t.title}"`))].slice(0, 3).join(', ');
    const ambiguous = planned.filter(t => t.ambiguous), made = planned.filter(t => t.title.includes('${'));
    if (ambiguous.length) found.push({ code: 'TEST_TITLE_AMBIGUOUS', message: `More than one test is called ${titles(ambiguous)}, so a run could not be matched to it.` });
    if (made.length) found.push({ code: 'TEST_TITLE_NOT_FIXED', message: `The title ${titles(made)} is made while the test runs, so a run could not be matched to it.` });
    return found;
}
