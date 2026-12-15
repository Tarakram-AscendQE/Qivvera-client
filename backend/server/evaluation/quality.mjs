/**
 * The obligation quality card (spec/obligation-workflow/SPEC-obligation-quality.md): pure code, no database, no clock, no model.
 *
 * Everything here is counted from FACTS and their verified citations, the obligations, the candidates, the validation flags, the
 * speculation rows and the Change Analyst's stored list, as the loader hands them over. It never reads raw evidence rows or tool
 * calls, so what only the speculation Critic read can never move a figure. The card has no score and no verdict: counts and lists,
 * each measured against what the agents found (it does not show that nothing was missed).
 *
 * Rule `strength/v1`:
 *   no cited facts                                                            -> NONE
 *   a REQUIREMENT or CONSTRAINT fact with a citation from an independent source -> STRONG
 *   otherwise (only code, or only behaviour/risk/gap/conflict facts)           -> WEAK
 * "Independent" = JIRA_ISSUE, JIRA_SEARCH, XRAY_TEST, RAG_RESULT, or a GRAPH_RESULT found by the Policy Analyst.
 * Known limit (owner accepted it for v1, 2026-12-15): the Policy Analyst's `query_graph` tool reads the code graph and the policy
 * graph with one tool, so a GRAPH_RESULT it found is a proxy for "a policy said so", not proof of it. Recording which graph was read
 * on the evidence row would be exact, and needs a schema change. Until then WEAK/STRONG is advice that shows its rule version.
 * A speculated or hand-made obligation is NONE whatever its links (it is never evidence); origin is shown beside strength.
 */
export const RULE = 'strength/v1';
export const INDEPENDENT = new Set(['JIRA_ISSUE', 'JIRA_SEARCH', 'XRAY_TEST', 'RAG_RESULT']);
export const STATEMENT_KINDS = new Set(['REQUIREMENT', 'CONSTRAINT']);
export const POLICY_STEP = 'agent.policy_analyst';
const STRENGTHS = ['STRONG', 'WEAK', 'NONE'];
const ORIGINS = { GENERATED: 'AGENT', SPECULATED: 'SPECULATED', MANUAL: 'MANUAL' };
const DECIDED = new Set(['ACCEPTED', 'REJECTED']);
const STATES = ['DRAFT', 'IN_REVIEW', 'CLARIFICATION_REQUIRED', 'ACCEPTED', 'REJECTED'];
const FLAG_KINDS = ['DUPLICATE', 'VAGUE', 'NOT_ATOMIC', 'UNCOVERED_FACT', 'CONFLICT', 'QUESTION', 'DROPPED_CITATION', 'UNKNOWN_FACT'];

const count = (list, test) => list.reduce((n, item) => n + (test(item) ? 1 : 0), 0);

/** @param facts this obligation's cited facts: [{ kind, step, citations: [evidenceKind, ...] }] (verified citations only) */
export function strengthOf(facts) {
    if (!facts.length) return 'NONE';
    const independent = fact => fact.citations.some(kind => INDEPENDENT.has(kind) || (kind === 'GRAPH_RESULT' && fact.step === POLICY_STEP));
    return facts.some(fact => STATEMENT_KINDS.has(fact.kind) && independent(fact)) ? 'STRONG' : 'WEAK';
}

/** { obligationId: 'STRONG' | 'WEAK' | 'NONE' } for obligations [{ id, origin, factIds }]; only an agent obligation can rest on evidence. */
export function obligationStrengths(obligations, facts) {
    const byId = new Map(facts.map(fact => [fact.id, fact]));
    const out = {};
    for (const o of obligations)
        out[o.id] = o.origin === 'GENERATED' ? strengthOf((o.factIds ?? []).map(id => byId.get(id)).filter(Boolean)) : 'NONE';
    return out;
}

function evidenceMix(obligations, strengths) {
    const mix = Object.fromEntries(STRENGTHS.map(s => [s, { AGENT: 0, SPECULATED: 0, MANUAL: 0 }]));
    for (const o of obligations) mix[strengths[o.id]][ORIGINS[o.origin]]++;
    return mix;
}

function requirementCoverage(obligations, facts) {
    const cited = new Set(obligations.flatMap(o => o.factIds ?? []));   // a rejected obligation still covers it: that is a decision, not a gap
    const wanted = facts.filter(f => STATEMENT_KINDS.has(f.kind));
    const uncovered = wanted.filter(f => !cited.has(f.id)).map(f => ({ factId: f.id, statement: f.statement, foundBy: f.step }));
    return { covered: wanted.length - uncovered.length, total: wanted.length, uncovered };
}

function validation(candidates, flags) {
    const flagged = kinds => new Set(flags.filter(f => kinds.includes(f.kind) && f.candidateId).map(f => f.candidateId));
    const duplicate = flagged(['DUPLICATE']), vague = flagged(['VAGUE', 'NOT_ATOMIC']);
    const dropped = candidates.filter(c => c.status === 'DROPPED');
    const byKind = Object.fromEntries(FLAG_KINDS.map(kind => [kind, count(flags, f => f.kind === kind)]));
    return {
        proposed: candidates.length,
        dropped: { duplicate: count(dropped, c => duplicate.has(c.id)), vague: count(dropped, c => !duplicate.has(c.id) && vague.has(c.id)),
            other: count(dropped, c => !duplicate.has(c.id) && !vague.has(c.id)) },
        published: count(candidates, c => c.status === 'PUBLISHED'),
        discardedClaims: byKind.DROPPED_CITATION,
        flags: byKind,
        raisedBy: { CODE: count(flags, f => f.raisedBy === 'CODE'), CRITIC: count(flags, f => f.raisedBy === 'CRITIC') },
    };
}

function review(obligations) {
    const out = Object.fromEntries(STATES.map(s => [s, count(obligations, o => o.state === s)]));
    const agent = obligations.filter(o => o.origin === 'GENERATED' && DECIDED.has(o.state));
    return { ...out, agentDecided: agent.length, agentAccepted: count(agent, o => o.state === 'ACCEPTED') };
}

/**
 * The funnel: raised = droppedByCode + droppedByCritic + kept, and kept = submitted + dismissed + untriaged, because each is a
 * count over the same rows by status. Without a DONE state there are no figures at all: "did not run" is not "none raised".
 */
function speculation(state, reason, rows, outcomeOf) {
    if (state !== 'DONE') return { state, reason: reason ?? null };
    const status = s => count(rows, r => r.status === s);
    const submitted = rows.filter(r => r.status === 'SUBMITTED').map(outcomeOf);
    return { state, reason: null, raised: rows.length,
        droppedByCode: count(rows, r => r.status === 'DROPPED' && r.droppedBy === 'CODE'), droppedByCritic: count(rows, r => r.status === 'DROPPED' && r.droppedBy === 'CRITIC'),
        kept: status('PROPOSED') + status('SUBMITTED') + status('DISMISSED'), submitted: status('SUBMITTED'), dismissed: status('DISMISSED'), untriaged: status('PROPOSED'),
        submittedOutcome: { accepted: count(submitted, s => s === 'ACCEPTED'), rejected: count(submitted, s => s === 'REJECTED'), open: count(submitted, s => !DECIDED.has(s)) } };
}

const CHANGE_KEYS = [['changedRoutes', 'ROUTE'], ['changedFunctions', 'FUNCTION'], ['changedTables', 'TABLE']];
export const CHANGE_NAME_MAX = 300;

/**
 * The changed routes, functions and tables the Change Analyst saved, as [{ kind, name }], in the order the Writer was shown them
 * (routes, then functions, then tables). A name that is not text, is empty, is very long or repeats an earlier one in its list is
 * left out, exactly as the agents service leaves it out, so a name here is one the Writer could have pointed at.
 */
export function changedItems(output) {
    const items = [];
    for (const [key, kind] of CHANGE_KEYS) {
        const seen = new Set();
        const values = output && typeof output === 'object' ? output[key] : null;
        for (const name of Array.isArray(values) ? values : []) {
            if (typeof name !== 'string' || !name.trim() || [...name].length > CHANGE_NAME_MAX || seen.has(name)) continue;
            seen.add(name);
            items.push({ kind, name });
        }
    }
    return items;
}

/** "Named by an obligation", never "verified" or "tested": code only checks that a name exists. `items` null = nothing was recorded. */
function changeCoverage(obligations, items) {
    if (!Array.isArray(items)) return { state: 'NOT_RECORDED' };
    const named = new Set(obligations.flatMap(o => o.covers ?? []));
    const unnamed = items.filter(item => !named.has(item.name)).map(item => ({ kind: item.kind, name: item.name }));
    return { state: 'RECORDED', named: items.length - unnamed.length, total: items.length, unnamed };
}

function openItems({ obligations, requirements, change, speculationCard, flags }) {
    const items = [
        ['UNDECIDED_OBLIGATION', count(obligations, o => !DECIDED.has(o.state))],
        ['UNTRIAGED_SPECULATION', speculationCard.untriaged ?? 0],
        ['UNCOVERED_REQUIREMENT', requirements.uncovered.length],
        ['UNCOVERED_CHANGE_ITEM', change.state === 'RECORDED' ? change.unnamed.length : 0],
        ['OPEN_CONFLICT', count(flags, f => f.kind === 'CONFLICT')],
        ['OPEN_QUESTION', count(flags, f => f.kind === 'QUESTION')],
    ];
    return items.filter(([, n]) => n > 0).map(([kind, n]) => ({ kind, count: n }));
}

/**
 * @param input.obligations  [{ id, origin: GENERATED|MANUAL|SPECULATED, state, factIds, covers? }]
 * @param input.facts        [{ id, kind, step, statement, citations: [evidenceKind] }]   (verified citations only)
 * @param input.candidates   [{ id, status: PROPOSED|DROPPED|PUBLISHED }]
 * @param input.flags        [{ kind, raisedBy: CODE|CRITIC, candidateId? }]
 * @param input.speculation  { state: DONE|OFF|FAILED|NOT_IN_THIS_EVALUATION, reason?, rows: [{ status, droppedBy, obligationState? }] }
 * @param input.changeItems  [{ kind, name }] from the Change Analyst's stored output, or null when none was recorded
 * @param input.computedAt   an ISO time given by the caller (this module never reads a clock)
 */
export function computeQuality({ obligations, facts, candidates, flags, speculation: spec, changeItems, computedAt }) {
    const strengths = obligationStrengths(obligations, facts);
    const requirements = requirementCoverage(obligations, facts);
    const change = changeCoverage(obligations, changeItems);
    const speculationCard = speculation(spec.state, spec.reason, spec.rows ?? [], row => row.obligationState ?? 'OPEN');
    return { rule: RULE, computedAt,
        evidence: evidenceMix(obligations, strengths), changeItems: change, requirements,
        validation: validation(candidates, flags), review: review(obligations), speculation: speculationCard,
        open: openItems({ obligations, requirements, change, speculationCard, flags }) };
}
