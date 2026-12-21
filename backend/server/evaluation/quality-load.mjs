/**
 * Gathers what the quality card counts (quality.mjs) inside the caller's read transaction. Three small queries (facts, candidates and flags,
 * a fixed number whatever the size of the evaluation); everything else is what the review view has already read, so the card and the
 * list can never disagree. Facts and their verified citations come from the obligations' own facts: raw evidence rows and tool calls
 * are never read here, so what only the speculation Critic fetched cannot move a figure.
 */
import { changedItems, computeQuality, obligationStrengths } from './quality.mjs';

const SPECULATION_STEPS = ['agent.speculator', 'agent.speculation_critic'];
const ANALYST_STEP = 'agent.change_analyst', WRITER_STEP = 'agent.obligation_writer';

/**
 * Whether the agents' speculation was validated, from records only (spec/obligation-workflow/SPEC-speculated-obligations.md):
 *   DONE                    the save was recorded (the SPECULATION_SAVED event, written with the ideas in one transaction)
 *   OFF                     every speculation step was skipped (switched off, or nothing to speculate on); `reason` is its code
 *   FAILED                  a speculation step ran but nothing was saved: failed, or its save did; `reason` is the step's code (NOT_SAVED if none)
 *   NOT_IN_THIS_EVALUATION  no speculation step at all: an evaluation from before this module, or a run that never reached them
 * Anything but DONE shows no idea: an idea nobody validated must never reach a person as if it had been.
 */
export async function speculationState(c, evaluationId) {
    if ((await c.query("SELECT 1 FROM evaluation_events WHERE evaluation_id = $1 AND kind = 'SPECULATION_SAVED' LIMIT 1", [evaluationId])).rows.length)
        return { state: 'DONE', reason: null };
    const steps = (await c.query(`SELECT DISTINCT ON (step_key) step_key, status, failure_code FROM evaluation_steps WHERE evaluation_id = $1 AND step_key = ANY($2)
        ORDER BY step_key, attempt DESC`, [evaluationId, SPECULATION_STEPS])).rows;
    if (!steps.length) return { state: 'NOT_IN_THIS_EVALUATION', reason: null };
    if (steps.every(s => s.status === 'SKIPPED')) return { state: 'OFF', reason: steps[0].failure_code ?? null };
    return { state: 'FAILED', reason: steps.find(s => !['DONE', 'SKIPPED'].includes(s.status))?.failure_code ?? 'NOT_SAVED' };
}

/** Reads the steps' latest attempts: the returned function answers a step's saved answer, or null when that attempt is not finished or unreadable. */
export async function finishedOutputs(c, evaluationId, keys) {
    const steps = (await c.query(`SELECT DISTINCT ON (step_key) step_key, status, output FROM evaluation_steps WHERE evaluation_id = $1 AND step_key = ANY($2)
        ORDER BY step_key, attempt DESC`, [evaluationId, keys])).rows;
    return key => {
        const step = steps.find(s => s.step_key === key);
        if (step?.status !== 'DONE' || !step.output) return null;
        try { return JSON.parse(step.output); } catch { return null; }
    };
}

/** The spec promises the Change Analyst did not find done. The developer's own claims, shown to a person and counted nowhere: never evidence. */
export async function specGaps(c, evaluationId) {
    const claims = (await finishedOutputs(c, evaluationId, [ANALYST_STEP]))(ANALYST_STEP)?.declaredIntent;
    return (Array.isArray(claims) ? claims : [])
        .filter(g => ['NOT_SEEN', 'DIFFERS'].includes(g?.status) && typeof g.path === 'string' && typeof g.quote === 'string' && g.quote)
        .map(g => ({ path: g.path.slice(0, 500), quote: g.quote.slice(0, 300), status: g.status, note: typeof g.note === 'string' ? g.note.slice(0, 500) : '' }));
}

/**
 * @param c            the transaction's query function holder (`c.query`)
 * @param evaluationId the evaluation being read
 * @param items        the review view's obligations (id, origin, reviewState, facts with citations)
 * @param speculation  `{ state, reason }` from the review view
 * @param ideas        the review view's speculated ideas (only when the state is DONE)
 * @param now          an ISO time (this module reads no clock)
 * @returns { quality, strengths }   the card, and { obligationId: STRONG | WEAK | NONE }
 *
 * Change coverage is RECORDED only when the Writer's finished step says it was shown the changed items (`changeItemsShown`) and that
 * count equals what the Change Analyst's finished step lists now. An evaluation from before this, a run that named nothing to show, or
 * records that disagree are NOT_RECORDED: never a zero that was not measured.
 */
export async function loadQuality(c, evaluationId, items, speculation, ideas, now) {
    const candidates = (await c.query('SELECT id, status FROM obligation_candidates WHERE evaluation_id = $1', [evaluationId])).rows;
    const flags = (await c.query('SELECT kind, raised_by, candidate_id FROM validation_flags WHERE evaluation_id = $1', [evaluationId])).rows
        .map(f => ({ kind: f.kind, raisedBy: f.raised_by, candidateId: f.candidate_id }));
    const covers = new Map((await c.query('SELECT obligation_id, covers FROM obligation_details WHERE evaluation_id = $1', [evaluationId])).rows.map(r => [r.obligation_id, r.covers]));
    const finished = await finishedOutputs(c, evaluationId, [ANALYST_STEP, WRITER_STEP]);
    const shown = Number(finished(WRITER_STEP)?.changeItemsShown);
    const listed = shown > 0 && finished(ANALYST_STEP) ? changedItems(finished(ANALYST_STEP)) : [];
    const changeItems = listed.length && listed.length === shown ? listed : null;
    const stateOf = new Map(items.map(i => [i.id, i.reviewState]));
    // Every fact of the evaluation (the uncovered requirements are the ones no obligation cites), with the citations the obligations' own facts carry.
    const facts = new Map((await c.query('SELECT id, kind, step_key, statement FROM facts WHERE evaluation_id = $1', [evaluationId])).rows
        .map(f => [f.id, { id: f.id, kind: f.kind, step: f.step_key, statement: f.statement, citations: [] }]));
    for (const item of items) for (const f of item.facts)
        facts.set(f.id, { id: f.id, kind: f.kind, step: f.step, statement: f.statement, citations: f.citations.map(x => x.evidenceKind) });
    const obligations = items.map(i => ({ id: i.id, origin: i.origin, state: i.reviewState, factIds: i.facts.map(f => f.id), covers: covers.get(i.id) ?? [] }));
    const input = { obligations, facts: [...facts.values()], candidates, flags, changeItems, computedAt: now,
        speculation: { state: speculation.state, reason: speculation.reason, rows: ideas.map(i => ({ status: i.status, droppedBy: i.droppedBy, obligationState: stateOf.get(i.obligationId) })) } };
    return { quality: computeQuality(input), strengths: obligationStrengths(obligations, input.facts) };
}
