/**
 * The questions about a test that disagrees with its obligation (D30, spec/verification-workflow/SPEC-disposition.md), as they are stored
 * and read. Every function works in the caller's transaction and decides nothing: who may ask or answer is in test-conflicts.mjs, what
 * an answer means for a plan in plan-rules.mjs and for a result in result-rules.mjs.
 */
import { randomUUID } from 'node:crypto';
import { InputError } from '../errors.mjs';

const CHECK_TIMEOUT_MS = 15 * 60_000;
export const checkTimedOut = (check, now = Date.now()) => check.status === 'RUNNING' && Date.parse(check.asked_at) + CHECK_TIMEOUT_MS < now;

const strings = value => (Array.isArray(value) ? value.filter(v => typeof v === 'string') : []);

/** The policies the Author linked to each obligation in a policy check: obligation id -> [{ id, statement }]. */
export async function linkedPolicies(c, roundId) {
    const rows = (await c.query(`SELECT p.obligation_id, s.policy_obligation_id, s.statement FROM policy_mapping_proposals p
        JOIN policy_mapping_decisions d ON d.proposal_id = p.id AND d.action = 'CONFIRM'
        JOIN policy_mapping_policies s ON s.round_id = p.round_id AND s.label = p.policy_label
        WHERE p.round_id = $1 ORDER BY p.obligation_id, substring(s.label from 2)::int`, [roundId])).rows;
    const linked = new Map();
    for (const r of rows) linked.set(r.obligation_id, [...(linked.get(r.obligation_id) ?? []), { id: r.policy_obligation_id, statement: r.statement }]);
    return linked;
}

/**
 * Which text a quote was copied from exactly: { policy: null } for the obligation's own words (its statement or one acceptance
 * criterion), { policy: id } for a linked policy. Refuses any other quote.
 */
function sourceOf(quote, obligation, policies) {
    if ([obligation.statement, ...strings(obligation.acceptanceCriteria)].some(text => text.includes(quote))) return { policy: null };
    const policy = policies.find(p => p.statement.includes(quote));
    if (!policy) throw new InputError('QUOTE_NOT_EXACT', 'A quote is not copied exactly from the obligation it is about or from a policy linked to it.', 400);
    return { policy: policy.id };
}

/**
 * Keeps what a running check found. `found`: { obligationId, path, startLine, title, quote, obligationQuote, reason }; one without a path is
 * an Xray test case: its quote is checked, but it never runs, so there is no question about it. Returns how many are new questions: the
 * same disagreement at the same automation commit is already one.
 */
export async function keepConflicts(c, found, { set, body, roundId, coverageCheckId = null, conflictCheckId = null, automationCommit, model, at }) {
    if (!found.length) return 0;
    const linked = await linkedPolicies(c, roundId), obligations = new Map(body.obligations.map(o => [o.id, o]));
    let added = 0;
    for (const f of found) {
        const { policy } = sourceOf(f.obligationQuote, obligations.get(f.obligationId), linked.get(f.obligationId) ?? []);
        if (!f.path) continue;
        added += (await c.query(`INSERT INTO test_conflicts (id, frozen_set_id, obligation_id, coverage_check_id, conflict_check_id, automation_commit, test_path, test_line,
            test_title, test_quote, obligation_quote, policy_obligation_id, reason, model, found_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) ON CONFLICT DO NOTHING RETURNING id`,
        [randomUUID(), set, f.obligationId, coverageCheckId, conflictCheckId, automationCommit, f.path, f.startLine, f.title, f.quote, f.obligationQuote, policy,
            f.reason, model, at])).rows.length;
    }
    return added;
}

/** Every question of a frozen set in the order found, each with all its answers; the newest answer counts. */
export async function conflictsOf(c, setId) {
    const rows = (await c.query('SELECT * FROM test_conflicts WHERE frozen_set_id = $1 ORDER BY found_at, id', [setId])).rows;
    const answers = rows.length ? (await c.query('SELECT * FROM test_conflict_answers WHERE conflict_id = ANY($1) ORDER BY number', [rows.map(r => r.id)])).rows : [];
    return rows.map(r => ({ id: r.id, obligationId: r.obligation_id, automationCommit: r.automation_commit, path: r.test_path, startLine: Number(r.test_line), title: r.test_title,
        testQuote: r.test_quote, obligationQuote: r.obligation_quote, policy: r.policy_obligation_id, reason: r.reason, model: r.model, foundAt: r.found_at,
        afterFailure: r.conflict_check_id !== null,
        answers: answers.filter(a => a.conflict_id === r.id).map(a => ({ number: Number(a.number), answer: a.answer, checks: a.checks, reason: a.reason, by: a.answered_by, at: a.answered_at })) }));
}

/** Every comparison of a failed test that an Author asked for in this frozen set, in the order asked. */
export async function checksOf(c, setId) {
    return (await c.query('SELECT * FROM test_conflict_checks WHERE frozen_set_id = $1 ORDER BY asked_at, id', [setId])).rows.map(k => ({ id: k.id, obligationId: k.obligation_id,
        automationCommit: k.automation_commit, path: k.test_path, line: Number(k.test_line), status: k.status, timedOut: checkTimedOut(k), found: k.found,
        failureMessage: k.failure_message, askedBy: k.asked_by, askedAt: k.asked_at, finishedAt: k.finished_at }));
}
