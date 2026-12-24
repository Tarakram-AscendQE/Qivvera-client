/**
 * Verification of a frozen set, step 1: policy mapping (spec/verification-workflow/SPEC-policy-mapping.md).
 *
 * - Start verification (an Author on the application) creates round 1, bound to the exact frozen set: the digest the page
 *   showed must match, and the stored body must still verify. It runs at most once per request key; the same key returns
 *   the same round. One round at a time per set, and Start makes only round 1 (later rounds are Check again).
 * - Round 1 reads the policies at the commit the frozen set recorded (indexVersions.POLICY_GRAPH). With none recorded, the
 *   round is created and ends FAILED with POLICY_COMMIT_UNKNOWN, and nothing is sent anywhere.
 * - AI is confirmed for each round (the user's decision 1a): with aiConfirmed the Author's confirmation is recorded as an
 *   AGENTS consent for the frozen set's model, and only then is the model's key sent. Without it, the agents service only
 *   reads the policies; the Author links by hand.
 * - The agents service is asked once (no automatic retry: an unanswered request has an uncertain outcome). If it cannot
 *   be reached or refuses, the round ends FAILED with the reason, and the Author can Check again.
 * - Check order, as elsewhere: set (404) → role (403) → archived (409) → input → state → agents configured (503) →
 *   decrypt → one request. Nobody without access causes a decryption or a request. The tenant and the person come from
 *   the server-side session only: a body that names anything else is refused (UNKNOWN_FIELD).
 * - Reading (any role on the application) returns every round with what it holds, in round order. A round RUNNING for more
 *   than 60 minutes is shown as timed out (the user's decision 4a); reading never writes, so the next write records it.
 */
import { randomUUID } from 'node:crypto';
import { fields, identifier, actorEmail, InputError } from '../workflow-input.mjs';
import { digestOf } from './freeze.mjs';
import { tenantSlug } from './indexing.mjs';

const REQUEST_KEY = /^[A-Za-z0-9_-]{8,80}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SHA = /^[0-9a-f]{40}$/;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const OPEN = ['RUNNING', 'AWAITING_AUTHOR'];

/** A round with no answer for this long has timed out (the user's decision 4a, 2026-12-24; as an index run older than an hour counts as crashed). */
export const ROUND_TIMEOUT_MS = 60 * 60 * 1000;
export const roundTimedOut = (round, now = Date.now()) => round.status === 'RUNNING' && Date.parse(round.started_at) + ROUND_TIMEOUT_MS < now;
export const TIMED_OUT_MESSAGE = 'The agents service gave no answer for 60 minutes, so the round ended. Use Check again to start a new round.';

export function createPolicyMapping({ db, database, sealer, agents, access, canRead, iso, keyMissing }) {
    /** The frozen set with its application, or 404. */
    async function frozenSet(c, id) {
        const row = (await c.query(`SELECT s.*, e.application_id FROM frozen_obligation_sets s JOIN evaluations e ON e.id = s.evaluation_id
            WHERE s.id = $1`, [id])).rows[0];
        if (!row) throw new InputError('FROZEN_SET_NOT_FOUND', 'Frozen set not found.', 404);
        return row;
    }
    const parsed = value => { try { return JSON.parse(value); } catch { return null; } };
    const modelOf = body => (typeof body?.model === 'string' && MODEL_NAME.test(body.model) ? body.model : null);

    async function integration(c, applicationId, kind) {
        const row = (await c.query('SELECT config, secret_ciphertext, key_id FROM application_integrations WHERE application_id = $1 AND kind = $2',
            [applicationId, kind])).rows[0];
        return row ? { config: JSON.parse(row.config), sealed: { ciphertext: row.secret_ciphertext, keyId: row.key_id } } : null;
    }

    /**
     * The accepted obligations as frozen, each with the facts behind it. Membership must agree with the items. Facts are linked
     * when the agents publish (version 1) and review never relinks them, so they are read by obligation, the rule the freeze used.
     */
    async function acceptedObligations(c, row, body) {
        const items = (await c.query("SELECT obligation_id, obligation_version FROM frozen_set_items WHERE set_id = $1 AND decision = 'ACCEPTED' ORDER BY obligation_id",
            [row.id])).rows;
        const frozen = (Array.isArray(body?.obligations) ? body.obligations : []).filter(o => o?.decision === 'ACCEPTED');
        const versions = new Map(items.map(i => [i.obligation_id, Number(i.obligation_version)]));
        if (frozen.length !== items.length || frozen.some(o => versions.get(o.id) !== o.version))
            throw new InputError('SET_INCONSISTENT', 'The frozen set\'s accepted obligations do not match its items, so it cannot be verified.', 409);
        if (!frozen.length) throw new InputError('NOTHING_TO_VERIFY', 'No obligation of this frozen set was accepted, so there is nothing to verify.', 409);
        const facts = (await c.query(`SELECT DISTINCT of.obligation_id, f.id, f.statement, f.step_key FROM obligation_facts of JOIN facts f ON f.id = of.fact_id
            WHERE of.obligation_id = ANY($1) ORDER BY of.obligation_id, f.id`, [items.map(i => i.obligation_id)])).rows;
        const list = value => (Array.isArray(value) ? value.filter(v => typeof v === 'string') : []);
        return [...frozen].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(o => ({
            id: o.id, version: o.version, title: o.title ?? '', statement: o.statement, acceptanceCriteria: list(o.acceptanceCriteria),
            components: list(o.affectedComponents), apis: list(o.affectedApis),
            facts: facts.filter(f => f.obligation_id === o.id).map(f => ({ id: f.id, statement: f.statement, step: f.step_key })) }));
    }

    function roundView(r, rows = {}) {
        const pinned = (rows.policies ?? []).filter(p => p.round_id === r.id);
        const byLabel = new Map(pinned.map(p => [p.label, p]));
        const policy = p => ({ label: p.label, policyId: p.policy_id, policyTitle: p.policy_title, policyObligationId: p.policy_obligation_id,
            statement: p.statement, file: p.file, blobSha: p.blob_sha, commitSha: p.commit_sha });
        return {
            id: r.id, frozenSetId: r.frozen_set_id, round: Number(r.round), status: r.status, policiesRepository: r.policies_repository,
            policiesRef: r.policies_ref, policiesCommit: r.policies_commit, aiConfirmed: r.ai_consent_id !== null, timedOut: roundTimedOut(r), model: r.model, note: r.note,
            failureCode: r.failure_code, failureMessage: r.failure_message, startedBy: r.started_by, startedAt: r.started_at,
            submittedBy: r.submitted_by, submittedAt: r.submitted_at, finishedAt: r.finished_at,
            policies: pinned.map(policy),
            proposals: (rows.proposals ?? []).filter(p => p.round_id === r.id).map(p => ({ id: p.id, obligationId: p.obligation_id,
                obligationVersion: Number(p.obligation_version), policyLabel: p.policy_label, policy: policy(byLabel.get(p.policy_label)), quote: p.quote,
                reason: p.reason, proposedBy: p.proposed_by, unchangedSinceRound: p.unchanged_since_round === null ? null : Number(p.unchanged_since_round),
                createdAt: p.created_at })),
            decisions: (rows.decisions ?? []).filter(d => d.round_id === r.id).map(d => ({ proposalId: d.proposal_id, action: d.action,
                decidedBy: d.decided_by, decidedAt: d.decided_at })),
            items: (rows.items ?? []).filter(i => i.round_id === r.id).map(i => ({ obligationId: i.obligation_id,
                obligationVersion: Number(i.obligation_version), state: i.state })),
            suggestions: (rows.suggestions ?? []).filter(s => s.round_id === r.id).map(s => ({ id: s.id, obligationId: s.obligation_id, label: s.label,
                title: s.title, rule: s.rule, shownSeverity: s.shown_severity, reasons: parsed(s.reasons) ?? [], yamlText: s.yaml_text, createdAt: s.created_at })),
        };
    }

    async function roundsOf(c, setId) {
        const rounds = (await c.query('SELECT * FROM policy_mapping_rounds WHERE frozen_set_id = $1 ORDER BY round', [setId])).rows;
        if (!rounds.length) return [];
        const ids = rounds.map(r => r.id);
        const rows = {
            policies: (await c.query('SELECT * FROM policy_mapping_policies WHERE round_id = ANY($1) ORDER BY round_id, substring(label from 2)::int', [ids])).rows,
            proposals: (await c.query('SELECT * FROM policy_mapping_proposals WHERE round_id = ANY($1) ORDER BY round_id, obligation_id, created_at, id', [ids])).rows,
            decisions: (await c.query('SELECT * FROM policy_mapping_decisions WHERE round_id = ANY($1) ORDER BY round_id, proposal_id', [ids])).rows,
            items: (await c.query('SELECT * FROM policy_mapping_items WHERE round_id = ANY($1) ORDER BY round_id, obligation_id', [ids])).rows,
            suggestions: (await c.query('SELECT * FROM suggested_policies WHERE round_id = ANY($1) ORDER BY round_id, substring(label from 11)::int', [ids])).rows,
        };
        return rounds.map(r => roundView(r, rows));
    }

    async function roundById(id) {
        return db.transaction(async c => roundView((await c.query('SELECT * FROM policy_mapping_rounds WHERE id = $1', [id])).rows[0]), true);
    }

    function startInput(input) {
        fields(input ?? {}, ['requestKey', 'digest', 'aiConfirmed']);
        if (typeof input.requestKey !== 'string' || !REQUEST_KEY.test(input.requestKey))
            throw new InputError('INVALID_FIELD', 'requestKey: 8–80 letters, digits, - or _.');
        if (typeof input.digest !== 'string' || !DIGEST.test(input.digest))
            throw new InputError('INVALID_FIELD', 'digest: the frozen set\'s digest as the page showed it (sha256:…).');
        if (typeof input.aiConfirmed !== 'boolean')
            throw new InputError('INVALID_FIELD', 'aiConfirmed: true to send the obligations and policies to the model, false to link them by hand.');
        return { requestKey: input.requestKey, digest: input.digest, aiConfirmed: input.aiConfirmed };
    }

    /** A round found by its request key is replayed for its own starter only. */
    function mine(round, email) {
        if (round.started_by !== email) throw new InputError('REQUEST_KEY_REUSED', 'This request key was already used by someone else. Reload the page.', 409);
        return round;
    }
    /** The round with this request key (after a lost race, from a fresh read), for its own starter only. */
    async function replayed(c, setId, requestKey, email) {
        const existing = (await c.query('SELECT * FROM policy_mapping_rounds WHERE frozen_set_id = $1 AND request_key = $2', [setId, requestKey])).rows[0];
        return existing ? mine(existing, email) : null;
    }

    async function fail(roundId, code, message) {
        await db.transaction(c => c.query(`UPDATE policy_mapping_rounds SET status = 'FAILED', failure_code = $2, failure_message = $3, finished_at = $4
            WHERE id = $1 AND status = 'RUNNING'`, [roundId, code, String(message).slice(0, 500) || 'The round could not run.', iso()]));
    }

    return {
        async start(setId, input, session) {
            const email = actorEmail(session), id = identifier(setId, 'Frozen set');
            let prepared;
            try {
                prepared = await db.transaction(async c => {
                    const row = await frozenSet(c, id);
                    await access(c, row.application_id, email, 'AUTHOR', 'verify frozen sets');
                    const wanted = startInput(input);
                    // The set's rounds in one statement, so the replay check and the open-round check below see the same rounds
                    // (two statements could each see a different moment of a parallel start with the same key).
                    const rounds = (await c.query('SELECT id, status, request_key, started_by FROM policy_mapping_rounds WHERE frozen_set_id = $1', [id])).rows;
                    const again = rounds.find(r => r.request_key === wanted.requestKey);
                    if (again) return { replay: mine(again, email).id };
                    if (wanted.digest !== row.digest) throw new InputError('SET_DIGEST_MISMATCH', 'This frozen set is not the one the page showed. Reload the page.', 409);
                    const body = parsed(row.body);
                    if (!body || digestOf(body) !== row.digest)
                        throw new InputError('SET_INTEGRITY_FAILED', 'The stored frozen set no longer matches its digest, so it cannot be verified.', 409);
                    if (rounds.some(r => OPEN.includes(r.status))) throw new InputError('ROUND_OPEN', 'A verification round of this set is still open.', 409);
                    if (rounds.length) throw new InputError('VERIFICATION_STARTED', 'Verification of this set has started already. Use Check again for a new round.', 409);
                    const obligations = await acceptedObligations(c, row, body);
                    const policies = await integration(c, row.application_id, 'GITHUB_POLICIES');
                    if (!policies) throw new InputError('POLICIES_NOT_CONFIGURED', 'This application has no policies repository, so there is nothing to verify against.', 409);
                    const openrouter = wanted.aiConfirmed ? await integration(c, row.application_id, 'OPENROUTER') : null;
                    const model = modelOf(body);
                    if (wanted.aiConfirmed && (!openrouter || !model))
                        throw new InputError('OPENROUTER_NOT_CONFIGURED', 'This application has no model to send the obligations to. Start without AI and link them by hand.', 409);
                    if (!agents) throw new InputError('AGENTS_NOT_CONFIGURED', 'Verification is not available: this deployment has no agents service.', 503);
                    if (!sealer) throw keyMissing();
                    const at = iso(), roundId = randomUUID();
                    let consentId = null;
                    if (wanted.aiConfirmed) {
                        consentId = randomUUID();
                        await c.query(`INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at)
                            VALUES ($1, $2, 'AGENTS', 'openrouter', $3, $4, $5)`, [consentId, row.application_id, model, email, at]);
                    }
                    const recorded = parsed(row.index_versions)?.POLICY_GRAPH;
                    const commit = recorded?.status === 'DONE' && typeof recorded.version === 'string' && SHA.test(recorded.version) ? recorded.version : null;
                    await c.query(`INSERT INTO policy_mapping_rounds (id, frozen_set_id, frozen_set_digest, round, policies_repository, policies_ref, policies_commit,
                        status, request_key, ai_consent_id, started_by, started_at) VALUES ($1, $2, $3, 1, $4, 'FROZEN_SET', $5, 'RUNNING', $6, $7, $8, $9)`,
                    [roundId, id, row.digest, policies.config.repository, commit, wanted.requestKey, consentId, email, at]);
                    if (!commit) {
                        await c.query(`UPDATE policy_mapping_rounds SET status = 'FAILED', failure_code = 'POLICY_COMMIT_UNKNOWN', failure_message = $2, finished_at = $3
                            WHERE id = $1`, [roundId, 'The frozen set recorded no policies commit, so round 1 cannot know which policies to read. Use Check again to read the current policies.', at]);
                        return { roundId, request: null };
                    }
                    const secrets = { githubPolicies: sealer.open(policies.sealed, row.application_id, 'GITHUB_POLICIES') };
                    if (openrouter) secrets.openrouterApiKey = sealer.open(openrouter.sealed, row.application_id, 'OPENROUTER');
                    return { roundId, request: { tenant: tenantSlug(database), applicationId: row.application_id, frozenSetId: id, roundId, round: 1,
                        policies: { repository: policies.config.repository, defaultBranch: policies.config.defaultBranch, ref: 'COMMIT', commit },
                        model: openrouter ? model : null, obligations, secrets } };
                });
            } catch (error) {
                // Two starts at once: the database lets one through. The same key is the same round; another key finds it open.
                if (error?.code !== '23505') throw error;
                const again = await db.transaction(c => replayed(c, id, startInput(input).requestKey, email), true);
                if (again) return { replayed: true, round: await roundById(again.id) };
                throw new InputError('ROUND_OPEN', 'A verification round of this set is still open.', 409);
            }
            if (prepared.replay) return { replayed: true, round: await roundById(prepared.replay) };
            if (prepared.request) {
                try { await agents.requestPolicyMapping(prepared.roundId, prepared.request); }
                catch (error) { await fail(prepared.roundId, 'AGENTS_UNAVAILABLE', error instanceof InputError ? error.message : 'The agents service could not be reached.'); }
            }
            return { replayed: false, round: await roundById(prepared.roundId) };
        },

        async view(setId, session) {
            const email = actorEmail(session), id = identifier(setId, 'Frozen set');
            return db.transaction(async c => {
                const row = await frozenSet(c, id);
                const app = await canRead(c, row.application_id, email);
                const rounds = await roundsOf(c, id);
                const kinds = new Set((await c.query("SELECT kind FROM application_integrations WHERE application_id = $1 AND kind IN ('GITHUB_POLICIES', 'OPENROUTER')",
                    [row.application_id])).rows.map(r => r.kind));
                const model = modelOf(parsed(row.body));
                return { frozenSetId: id, digest: row.digest, myRoles: app.roles, agentsConfigured: !!agents, policiesConfigured: kinds.has('GITHUB_POLICIES'),
                    ai: { available: kinds.has('OPENROUTER') && !!model, model }, canStart: app.roles.includes('AUTHOR') && !app.archived && !rounds.length, rounds };
            }, true);
        },
    };
}
