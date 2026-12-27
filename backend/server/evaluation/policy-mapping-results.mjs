/**
 * Verification of a frozen set, step 1: what the agents service posts back for a round (spec/verification-workflow/
 * SPEC-policy-mapping.md, Task 4). P-32: Python has no database login, so its results come through these two functions,
 * behind the internal routes (service token only).
 *
 * - Save: the round's pinned list, the checked proposals and the suggestions. Node checks every rule again, whatever the
 *   agents service checked: each proposal names a row of the pinned list, quotes that row's statement exactly and is for an
 *   accepted obligation of this set at its frozen version; no pinned id starts with SUGGESTED-; a suggestion cites only its
 *   obligation's own facts. One wrong item refuses the whole save, and nothing is stored. Then, in the same transaction, a
 *   Check-again round's commit is written (before its pinned rows, which name it), the rows are added, the round moves to
 *   AWAITING_AUTHOR (last), and the Author who started it gets the VERIFICATION_LINKS_READY notice.
 * - In a Check-again round the save also adds back the links the Author confirmed earlier, where the same policy obligation
 *   still has exactly the same statement, marked unchanged since the round that first confirmed it. They are only proposals:
 *   the Author decides each again.
 * - Fail: the round moves to FAILED with a code and a sentence, and its starter gets the VERIFICATION_FAILED notice (the
 *   user's decision 3a). A policy file the reader refused fails the round with POLICY_FILES_UNREADABLE, naming the files
 *   (decision 2a); the sentence is written here from the list.
 * - Both work once per round, on a RUNNING round only, under the round's row lock: a second call is refused. A round with
 *   no answer for 60 minutes has timed out (decision 4a): a late save or fail ends it FAILED with ROUND_TIMED_OUT, tells
 *   its starter, and is refused.
 * - Order, as the other agents routes: tenant (409 TENANT_MISMATCH) → input (400) → round (404) → state (409).
 * - Model text is data. It never supplies a role, a link outside the pinned list, a decision or a disposition.
 */
import { randomUUID } from 'node:crypto';
import { fields, identifier, InputError } from '../workflow-input.mjs';
import { tenantSlug } from './indexing.mjs';
import { string, list, matching, oneOf, ids } from './agents-store.mjs';
import { verificationReadyMessage } from './notification-text.mjs';
import { roundTimedOut, TIMED_OUT_MESSAGE, tellStarter, failRound } from './policy-mapping.mjs';

const SHA = /^[0-9a-f]{40}$/;
const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const SEVERITIES = ['low', 'medium', 'high', 'critical'];
const MAX_PINNED = 500, MAX_LINKS = 5, MAX_FILES_NAMED = 5;
/** Codes the server writes itself; the agents service may not claim them. */
const SERVER_CODES = ['POLICY_COMMIT_UNKNOWN', 'AGENTS_UNAVAILABLE', 'ROUND_TIMED_OUT'];
const ANALYST = 'agent.policy_analyst';

const invalid = (code, message) => new InputError(code, message, 400);
/** A policy obligation as it reads: two rows are the same only when both ids and the statement are exactly the same. */
const sameRow = (policyId, policyObligationId, statement) => JSON.stringify([policyId, policyObligationId, statement]);

export function createPolicyMappingResults({ db, database, iso }) {
    function served(input, allowed) {
        fields(input ?? {}, ['tenant', ...allowed]);
        if (input.tenant !== tenantSlug(database)) throw new InputError('TENANT_MISMATCH', 'This server does not serve that tenant.', 409);
        return input;
    }

    /** The round under its row lock, with what the checks need; 404 when it is not in this tenant, 409 unless RUNNING. */
    async function runningRound(c, roundId) {
        const round = (await c.query(`SELECT r.*, e.application_id, e.pull_number, k.model AS consent_model FROM policy_mapping_rounds r
            JOIN frozen_obligation_sets s ON s.id = r.frozen_set_id JOIN evaluations e ON e.id = s.evaluation_id
            LEFT JOIN ai_processing_consents k ON k.id = r.ai_consent_id WHERE r.id = $1 FOR UPDATE OF r`, [roundId])).rows[0];
        if (!round) throw new InputError('ROUND_NOT_FOUND', 'Verification round not found.', 404);
        if (round.status !== 'RUNNING') throw new InputError('ROUND_NOT_RUNNING', `This round is ${round.status.toLowerCase().replace('_', ' ')}; its results were already recorded.`, 409);
        return round;
    }

    /**
     * Runs `work` on the round under its lock. A round past its time limit is ended FAILED (ROUND_TIMED_OUT) and its starter
     * told, and that is kept; the late result is then refused.
     */
    async function onRunningRound(roundId, work) {
        const outcome = await db.transaction(async c => {
            const round = await runningRound(c, roundId);
            if (roundTimedOut(round)) { await failRound(c, round, 'ROUND_TIMED_OUT', TIMED_OUT_MESSAGE, iso()); return { timedOut: true }; }
            return { result: await work(c, round) };
        });
        if (outcome.timedOut) throw new InputError('ROUND_TIMED_OUT', 'This round had no answer for 60 minutes and has ended; its result is refused.', 409);
        return outcome.result;
    }

    /** The commit the agents read: a round 1 keeps the frozen set's; a Check-again round's is written once, now. */
    async function settleCommit(c, round, commit) {
        if (round.policies_ref === 'FROZEN_SET' || round.policies_commit !== null) {
            if (commit !== round.policies_commit) throw new InputError('COMMIT_MISMATCH', 'The policies were read at another commit than this round names.', 409);
            return;
        }
        await c.query('UPDATE policy_mapping_rounds SET policies_commit = $2 WHERE id = $1', [round.id, commit]);
    }

    /**
     * The links the Author confirmed in earlier rounds of this set, against the same policies repository: for each obligation
     * and policy obligation row, the latest decision, kept when it was CONFIRM.
     */
    async function confirmedEarlier(c, round) {
        const rows = (await c.query(`SELECT r.round, p.obligation_id, p.quote, p.reason, p.proposed_by, p.unchanged_since_round, d.action,
            s.policy_id, s.policy_obligation_id, s.statement
            FROM policy_mapping_rounds r
            JOIN policy_mapping_proposals p ON p.round_id = r.id
            JOIN policy_mapping_decisions d ON d.proposal_id = p.id
            JOIN policy_mapping_policies s ON s.round_id = p.round_id AND s.label = p.policy_label
            WHERE r.frozen_set_id = $1 AND r.policies_repository = $2 AND r.round < $3 ORDER BY r.round, p.created_at, p.id`,
        [round.frozen_set_id, round.policies_repository, round.round])).rows;
        const latest = new Map(rows.map(row => [JSON.stringify([row.obligation_id, sameRow(row.policy_id, row.policy_obligation_id, row.statement)]), row]));
        return [...latest.values()].filter(row => row.action === 'CONFIRM');
    }

    /**
     * This round's proposed links: the Policy Analyst's, and those confirmed earlier whose policy obligation is still pinned
     * with the same statement. One proposed again keeps this round's quote and reason; one that is not keeps what was recorded
     * when it was confirmed. Both say the first round that confirmed them.
     */
    async function withEarlier(c, round, wanted, accepted) {
        const links = wanted.proposals.map(p => ({ ...p, proposedBy: ANALYST, unchangedSince: null }));
        const pinned = new Map(wanted.policies.map(p => [sameRow(p.policyId, p.policyObligationId, p.statement), p.label]));
        const proposed = new Map(links.map(p => [JSON.stringify([p.obligationId, p.policyLabel]), p]));
        for (const earlier of await confirmedEarlier(c, round)) {
            const label = pinned.get(sameRow(earlier.policy_id, earlier.policy_obligation_id, earlier.statement));
            if (!label || !accepted.has(earlier.obligation_id)) continue;
            const since = Number(earlier.unchanged_since_round ?? earlier.round);
            const again = proposed.get(JSON.stringify([earlier.obligation_id, label]));
            if (again) again.unchangedSince = since;
            else links.push({ obligationId: earlier.obligation_id, obligationVersion: accepted.get(earlier.obligation_id), policyLabel: label,
                quote: earlier.quote, reason: earlier.reason, proposedBy: earlier.proposed_by, unchangedSince: since });
        }
        return links;
    }

    function saveInput(input) {
        served(input, ['commit', 'model', 'note', 'policies', 'proposals', 'suggestions']);
        const commit = matching(input.commit, 'commit', SHA);
        const model = matching(input.model, 'model', MODEL_NAME, { optional: true });
        const note = string(input.note, 'note', 500, { optional: true });
        const policies = list(input.policies, 'policies', MAX_PINNED, (p, name) => {
            fields(p, ['label', 'policyId', 'policyTitle', 'policyObligationId', 'statement', 'file', 'blobSha', 'commitSha', 'verifier', 'check', 'severity']);
            // Absent: not recorded (NULL). Empty: the policy names none.
            const named = (key, max) => (p[key] === undefined ? null : string(p[key], `${name}.${key}`, max, { min: 0 }));
            return { label: string(p.label, `${name}.label`, 6), policyId: string(p.policyId, `${name}.policyId`, 100), policyTitle: string(p.policyTitle, `${name}.policyTitle`, 500),
                policyObligationId: string(p.policyObligationId, `${name}.policyObligationId`, 100), statement: string(p.statement, `${name}.statement`, 4000),
                file: string(p.file, `${name}.file`, 500), blobSha: matching(p.blobSha, `${name}.blobSha`, SHA), commitSha: matching(p.commitSha, `${name}.commitSha`, SHA),
                verifier: named('verifier', 100), check: named('check', 200), severity: named('severity', 50) };
        });
        const proposals = list(input.proposals, 'proposals', MAX_PINNED * MAX_LINKS, (p, name) => {
            fields(p, ['obligationId', 'obligationVersion', 'policyLabel', 'quote', 'reason']);
            if (!Number.isSafeInteger(p.obligationVersion) || p.obligationVersion < 1) throw invalid('INVALID_FIELD', `${name}.obligationVersion: a whole number from 1.`);
            return { obligationId: ids([p.obligationId], `${name}.obligationId`, 1)[0], obligationVersion: p.obligationVersion, policyLabel: string(p.policyLabel, `${name}.policyLabel`, 6),
                quote: string(p.quote, `${name}.quote`, 1000), reason: string(p.reason, `${name}.reason`, 1000) };
        });
        const suggestions = list(input.suggestions, 'suggestions', MAX_PINNED, (s, name) => {
            fields(s, ['obligationId', 'label', 'title', 'rule', 'shownSeverity', 'reasons', 'yamlText']);
            return { obligationId: ids([s.obligationId], `${name}.obligationId`, 1)[0], label: string(s.label, `${name}.label`, 14), title: string(s.title, `${name}.title`, 300),
                rule: string(s.rule, `${name}.rule`, 2000), severity: oneOf(s.shownSeverity, `${name}.shownSeverity`, SEVERITIES),
                reasons: list(s.reasons, `${name}.reasons`, 5, (r, n) => {
                    fields(r, ['text', 'factIds']);
                    return { text: string(r.text, `${n}.text`, 500), factIds: ids(r.factIds, `${n}.factIds`, 10) };
                }, { min: 1 }),
                yamlText: string(s.yamlText, `${name}.yamlText`, 8000) };
        });
        // The pinned list as the reader numbered it: P1, P2, … in order, every commit the round's, no reserved or repeated id.
        const seen = new Set();
        for (const [i, p] of policies.entries()) {
            if (p.label !== `P${i + 1}`) throw invalid('INVALID_FIELD', `policies[${i}].label: the pinned list is numbered P1, P2, … in order.`);
            if (p.commitSha !== commit) throw new InputError('COMMIT_MISMATCH', `policies[${i}] was read at another commit than the save names.`, 409);
            if (p.policyId.startsWith('SUGGESTED-') || p.policyObligationId.startsWith('SUGGESTED-'))
                throw invalid('POLICY_ID_RESERVED', `policies[${i}]: an id that starts with SUGGESTED- is a suggestion's placeholder, never a policy.`);
            const key = JSON.stringify([p.policyId, p.policyObligationId]);
            if (seen.has(key)) throw invalid('POLICY_OBLIGATION_DUPLICATED', `policies[${i}]: the same policy obligation is pinned twice.`);
            seen.add(key);
        }
        // Each proposal names a pinned row and quotes its statement exactly (case, Unicode and inner spaces all count); once per row.
        const pinned = new Map(policies.map(p => [p.label, p])), linked = new Set();
        for (const [i, p] of proposals.entries()) {
            const row = pinned.get(p.policyLabel);
            if (!row) throw invalid('POLICY_LABEL_UNKNOWN', `proposals[${i}].policyLabel is not in the round's pinned list.`);
            if (!row.statement.includes(p.quote)) throw invalid('QUOTE_NOT_EXACT', `proposals[${i}].quote is not copied exactly from ${p.policyLabel}'s statement.`);
            const key = `${p.obligationId} ${p.policyLabel}`;
            if (linked.has(key)) throw invalid('PROPOSAL_DUPLICATED', `proposals[${i}] repeats a link.`);
            linked.add(key);
        }
        // Suggestions numbered SUGGESTED-1, SUGGESTED-2, … across the round; one per obligation, and only for one with no links.
        const suggested = new Set();
        for (const [i, s] of suggestions.entries()) {
            if (s.label !== `SUGGESTED-${i + 1}`) throw invalid('INVALID_FIELD', `suggestions[${i}].label: suggestions are numbered SUGGESTED-1, SUGGESTED-2, … in order.`);
            if (suggested.has(s.obligationId)) throw invalid('SUGGESTION_DUPLICATED', `suggestions[${i}]: an obligation has at most one suggested policy.`);
            if (proposals.some(p => p.obligationId === s.obligationId)) throw invalid('SUGGESTION_WITH_LINKS', `suggestions[${i}]: an obligation with proposed links has no suggestion.`);
            suggested.add(s.obligationId);
        }
        // Without a model nothing was proposed: the round says why, and the Author links by hand.
        if (model === null && (proposals.length || suggestions.length)) throw invalid('INVALID_FIELD', 'Proposals and suggestions come from a model; with none, there are none.');
        if (model === null && note === null) throw invalid('INVALID_FIELD', 'note: with no model, a sentence saying why nothing was proposed.');
        return { commit, model, note, policies, proposals, suggestions };
    }

    function failInput(input) {
        served(input, ['code', 'message', 'files', 'commit']);
        const code = matching(input.code, 'code', CODE);
        if (SERVER_CODES.includes(code)) throw invalid('INVALID_FIELD', `code: ${code} is written by the server only.`);
        const commit = matching(input.commit, 'commit', SHA, { optional: true });
        if (code !== 'POLICY_FILES_UNREADABLE') {
            if (input.files !== undefined) throw invalid('INVALID_FIELD', 'files: only for POLICY_FILES_UNREADABLE.');
            return { code, commit, message: string(input.message, 'message', 500) };
        }
        if (input.message !== undefined) throw invalid('INVALID_FIELD', 'message: for POLICY_FILES_UNREADABLE the server writes it from the files.');
        const files = list(input.files, 'files', MAX_PINNED, (f, name) => {
            fields(f, ['file', 'reason']);
            return { file: string(f.file, `${name}.file`, 500), reason: string(f.reason, `${name}.reason`, 300) };
        }, { min: 1 });
        return { code, commit, message: unreadableMessage(files) };
    }

    return {
        async save(roundId, input) {
            const id = identifier(roundId, 'Round');
            const wanted = saveInput(input);
            return onRunningRound(id, async (c, round) => {
                // The model is the one the Author confirmed for this round, or none.
                if (wanted.model !== null && (round.ai_consent_id === null || wanted.model !== round.consent_model))
                    throw new InputError('MODEL_NOT_CONFIRMED', 'The Author did not confirm sending this round to that model.', 409);
                const accepted = new Map((await c.query(`SELECT i.obligation_id, i.obligation_version FROM frozen_set_items i WHERE i.set_id = $1 AND i.decision = 'ACCEPTED'`,
                    [round.frozen_set_id])).rows.map(r => [r.obligation_id, Number(r.obligation_version)]));
                for (const [i, p] of [...wanted.proposals, ...wanted.suggestions].entries()) {
                    const where = i < wanted.proposals.length ? `proposals[${i}]` : `suggestions[${i - wanted.proposals.length}]`;
                    if (!accepted.has(p.obligationId)) throw invalid('OBLIGATION_UNKNOWN', `${where} is not for an accepted obligation of this frozen set.`);
                    if (p.obligationVersion !== undefined && p.obligationVersion !== accepted.get(p.obligationId))
                        throw new InputError('OBLIGATION_VERSION_MISMATCH', `${where} is for another version of the obligation than the frozen set holds.`, 409);
                }
                const perObligation = new Map();
                for (const p of wanted.proposals) perObligation.set(p.obligationId, (perObligation.get(p.obligationId) ?? 0) + 1);
                if ([...perObligation.values()].some(n => n > MAX_LINKS)) throw invalid('INVALID_FIELD', `An obligation has at most ${MAX_LINKS} proposed links.`);
                // A suggestion's reasons cite the facts behind its own obligation (linked at publish; the freeze reads them the same way).
                const factsOf = new Map();
                for (const r of (await c.query('SELECT obligation_id, fact_id FROM obligation_facts WHERE obligation_id = ANY($1)', [[...accepted.keys()]])).rows)
                    factsOf.set(r.obligation_id, (factsOf.get(r.obligation_id) ?? new Set()).add(r.fact_id));
                for (const [i, s] of wanted.suggestions.entries())
                    if (s.reasons.some(r => r.factIds.some(f => !factsOf.get(s.obligationId)?.has(f))))
                        throw invalid('FACT_UNKNOWN', `suggestions[${i}] cites a fact that is not behind its obligation.`);

                const at = iso(), stamp = i => new Date(Date.parse(at) + i).toISOString();
                await settleCommit(c, round, wanted.commit);
                for (const p of wanted.policies)
                    await c.query(`INSERT INTO policy_mapping_policies (round_id, label, policy_id, policy_title, policy_obligation_id, statement, file, blob_sha, commit_sha,
                        verifier, check_name, severity) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
                    [id, p.label, p.policyId, p.policyTitle, p.policyObligationId, p.statement, p.file, p.blobSha, p.commitSha, p.verifier, p.check, p.severity]);
                const links = await withEarlier(c, round, wanted, accepted);
                for (const [i, p] of links.entries())
                    await c.query(`INSERT INTO policy_mapping_proposals (id, round_id, obligation_id, obligation_version, policy_label, quote, reason, proposed_by,
                        unchanged_since_round, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                    [randomUUID(), id, p.obligationId, p.obligationVersion, p.policyLabel, p.quote, p.reason, p.proposedBy, p.unchangedSince, stamp(i)]);
                for (const s of wanted.suggestions)
                    await c.query(`INSERT INTO suggested_policies (id, round_id, obligation_id, label, title, rule, shown_severity, reasons, yaml_text, created_at)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [randomUUID(), id, s.obligationId, s.label, s.title, s.rule, s.severity, JSON.stringify(s.reasons), s.yamlText, at]);
                await c.query("UPDATE policy_mapping_rounds SET status = 'AWAITING_AUTHOR', model = $2, note = $3 WHERE id = $1", [id, wanted.model, wanted.note]);
                await tellStarter(c, round, 'VERIFICATION_LINKS_READY', verificationReadyMessage({ round: Number(round.round), pull: Number(round.pull_number),
                    links: links.length, unchanged: links.filter(l => l.unchangedSince !== null).length, model: wanted.model,
                    // A suggestion whose obligation has a link carried back is not reported as a missing policy.
                    suggestions: wanted.suggestions.filter(s => !links.some(l => l.obligationId === s.obligationId)).length }), at);
                return { status: 'AWAITING_AUTHOR', policies: wanted.policies.length, proposals: links.length, suggestions: wanted.suggestions.length };
            });
        },

        async fail(roundId, input) {
            const id = identifier(roundId, 'Round');
            const wanted = failInput(input);
            return onRunningRound(id, async (c, round) => {
                if (wanted.commit !== null) await settleCommit(c, round, wanted.commit);
                await failRound(c, round, wanted.code, wanted.message, iso());
                return { status: 'FAILED', failureCode: wanted.code };
            });
        },
    };
}

/**
 * The sentence for POLICY_FILES_UNREADABLE: the first files and why, then how many more, within the column's 500 characters
 * (each name and reason is cut first, so the first file always fits).
 */
export function unreadableMessage(files) {
    const one = files.length === 1;
    const lead = one ? 'A policy file could not be read, so the round stopped: ' : `${files.length} policy files could not be read, so the round stopped: `;
    const tail = ` Fix ${one ? 'it' : 'them'} in the policies repository, then use Check again.`;
    const entry = f => `${clipped(f.file, 120)} (${clipped(f.reason, 80)})`;
    const sentence = named => `${lead}${named.join('; ')}${files.length > named.length ? `; and ${files.length - named.length} more` : ''}.${tail}`;
    let named = [entry(files[0])];
    for (const f of files.slice(1, MAX_FILES_NAMED)) {
        if (sentence([...named, entry(f)]).length > 500) break;
        named = [...named, entry(f)];
    }
    return sentence(named);
}
const clipped = (value, max) => {
    const flat = String(value).replace(/\s+/g, ' ').trim(), chars = Array.from(flat);
    return chars.length <= max ? flat : `${chars.slice(0, max - 1).join('')}…`;
};
