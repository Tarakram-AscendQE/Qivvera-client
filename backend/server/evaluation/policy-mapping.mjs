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
 * - Submit (an Author) takes a decision on every proposed link and any links the Author adds from the round's pinned list, all
 *   or nothing, bound to the proposals the page showed (their digest). Each accepted obligation is then LINKED or NO_POLICY:
 *   the round is PASSED, or STOPPED with a notice to every Author and Policy Authority. The same request key from the same
 *   person returns the same result.
 * - Check again (an Author), only after the latest round ended STOPPED or FAILED (a timed-out one is ended FAILED first): the
 *   next round, which reads the policies repository's current head, with AI confirmed anew. The links confirmed earlier are
 *   added back when its results are saved (policy-mapping-results.mjs); earlier rounds are never changed.
 * - Reading (any role on the application) returns every round with what it holds, in round order. A round RUNNING for more
 *   than 60 minutes is shown as timed out (the user's decision 4a); reading never writes, so the next write records it.
 */
import { randomUUID } from 'node:crypto';
import { fields, identifier, actorEmail, InputError } from '../workflow-input.mjs';
import { digestOf } from './freeze.mjs';
import { tenantSlug } from './indexing.mjs';
import { verificationStoppedMessage, verificationFailedMessage } from './notification-text.mjs';

const REQUEST_KEY = /^[A-Za-z0-9_-]{8,80}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SHA = /^[0-9a-f]{40}$/;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const OPEN = ['RUNNING', 'AWAITING_AUTHOR'];
const SUBMITTED = ['PASSED', 'STOPPED'];
const MAX_ADDED = 2500;              // links added by hand in one submit
const MAX_DECIDED = 10000;           // every proposed link: at most 5 per obligation from the agents, plus those carried from earlier rounds

/** The proposals as a page showed them: a submit names this, so a decision is never applied to links its author did not see. */
const proposalsDigestOf = rows => digestOf([...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(p => [p.id, p.obligation_id, Number(p.obligation_version), p.policy_label, p.quote, p.reason, p.proposed_by]));

/** A round with no answer for this long has timed out (the user's decision 4a, 2026-12-24; as an index run older than an hour counts as crashed). */
export const ROUND_TIMEOUT_MS = 60 * 60 * 1000;
export const roundTimedOut = (round, now = Date.now()) => round.status === 'RUNNING' && Date.parse(round.started_at) + ROUND_TIMEOUT_MS < now;
export const TIMED_OUT_MESSAGE = 'The agents service gave no answer for 60 minutes, so the round ended. Use Check again to start a new round.';

/**
 * A notice to the Author who started the round, while they still hold a role on the application. `round` is its row with
 * the application and pull request.
 */
export async function tellStarter(c, round, kind, message, at) {
    const starter = (await c.query(`SELECT DISTINCT u.id FROM workspace_users u JOIN application_roles r ON r.user_id = u.id
        WHERE u.email = $1 AND u.status = 'ACTIVE' AND r.application_id = $2`, [round.started_by, round.application_id])).rows[0];
    if (starter)
        await c.query('INSERT INTO notifications (id, user_id, application_id, kind, ref, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
            [randomUUID(), starter.id, round.application_id, kind, round.frozen_set_id, message, at]);
}

/** Ends a RUNNING round FAILED and tells its starter (the user's decision 3a). Under the round's row lock. */
export async function failRound(c, round, code, message, at) {
    await c.query("UPDATE policy_mapping_rounds SET status = 'FAILED', failure_code = $2, failure_message = $3, finished_at = $4 WHERE id = $1",
        [round.id, code, message, at]);
    await tellStarter(c, round, 'VERIFICATION_FAILED', verificationFailedMessage({ round: Number(round.round), pull: Number(round.pull_number), reason: message }), at);
}

export function createPolicyMapping({ db, database, sealer, agents, access, canRead, iso, keyMissing }) {
    /** The frozen set with its application, or 404. */
    async function frozenSet(c, id) {
        const row = (await c.query(`SELECT s.*, e.application_id, e.pull_number FROM frozen_obligation_sets s
            JOIN evaluations e ON e.id = s.evaluation_id WHERE s.id = $1`, [id])).rows[0];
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
            proposalsDigest: rows.proposals ? proposalsDigestOf(rows.proposals.filter(p => p.round_id === r.id)) : null,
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

    const requestKeyIn = input => {
        if (typeof input.requestKey !== 'string' || !REQUEST_KEY.test(input.requestKey))
            throw new InputError('INVALID_FIELD', 'requestKey: 8–80 letters, digits, - or _.');
        return input.requestKey;
    };
    const aiConfirmedIn = input => {
        if (typeof input.aiConfirmed !== 'boolean')
            throw new InputError('INVALID_FIELD', 'aiConfirmed: true to send the obligations and policies to the model, false to link them by hand.');
        return input.aiConfirmed;
    };

    function startInput(input) {
        fields(input ?? {}, ['requestKey', 'digest', 'aiConfirmed']);
        const requestKey = requestKeyIn(input);
        if (typeof input.digest !== 'string' || !DIGEST.test(input.digest))
            throw new InputError('INVALID_FIELD', 'digest: the frozen set\'s digest as the page showed it (sha256:…).');
        return { requestKey, digest: input.digest, aiConfirmed: aiConfirmedIn(input) };
    }

    function checkAgainInput(input) {
        fields(input ?? {}, ['requestKey', 'aiConfirmed']);
        return { requestKey: requestKeyIn(input), aiConfirmed: aiConfirmedIn(input) };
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

    /** The frozen set's stored body, or a refusal when it no longer matches its digest. */
    function verifiedBody(row) {
        const body = parsed(row.body);
        if (!body || digestOf(body) !== row.digest)
            throw new InputError('SET_INTEGRITY_FAILED', 'The stored frozen set no longer matches its digest, so it cannot be verified.', 409);
        return body;
    }

    /** Everything a new round needs, with every refusal made before anything is written. */
    async function ready(c, row, body, aiConfirmed) {
        const obligations = await acceptedObligations(c, row, body);
        const policies = await integration(c, row.application_id, 'GITHUB_POLICIES');
        if (!policies) throw new InputError('POLICIES_NOT_CONFIGURED', 'This application has no policies repository, so there is nothing to verify against.', 409);
        const openrouter = aiConfirmed ? await integration(c, row.application_id, 'OPENROUTER') : null;
        const model = modelOf(body);
        if (aiConfirmed && (!openrouter || !model))
            throw new InputError('OPENROUTER_NOT_CONFIGURED', 'This application has no model to send the obligations to. Start without AI and link them by hand.', 409);
        if (!agents) throw new InputError('AGENTS_NOT_CONFIGURED', 'Verification is not available: this deployment has no agents service.', 503);
        if (!sealer) throw keyMissing();
        return { obligations, policies, openrouter, model };
    }

    /**
     * Writes the round (and the Author's AI confirmation, when given) and builds what the agents service is asked. Round 1
     * reads the frozen set's commit, and ends FAILED here when there is none; a later round reads the head (commit null).
     */
    async function createRound(c, row, { obligations, policies, openrouter, model }, { number, commit, requestKey, email }) {
        const at = iso(), roundId = randomUUID(), first = number === 1;
        let consentId = null;
        if (openrouter) {
            consentId = randomUUID();
            await c.query(`INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at)
                VALUES ($1, $2, 'AGENTS', 'openrouter', $3, $4, $5)`, [consentId, row.application_id, model, email, at]);
        }
        await c.query(`INSERT INTO policy_mapping_rounds (id, frozen_set_id, frozen_set_digest, round, policies_repository, policies_ref, policies_commit,
            status, request_key, ai_consent_id, started_by, started_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 'RUNNING', $8, $9, $10, $11)`,
        [roundId, row.id, row.digest, number, policies.config.repository, first ? 'FROZEN_SET' : 'HEAD', commit, requestKey, consentId, email, at]);
        if (first && !commit) {
            await c.query(`UPDATE policy_mapping_rounds SET status = 'FAILED', failure_code = 'POLICY_COMMIT_UNKNOWN', failure_message = $2, finished_at = $3
                WHERE id = $1`, [roundId, 'The frozen set recorded no policies commit, so round 1 cannot know which policies to read. Use Check again to read the current policies.', at]);
            return { roundId, request: null };
        }
        const secrets = { githubPolicies: sealer.open(policies.sealed, row.application_id, 'GITHUB_POLICIES') };
        if (openrouter) secrets.openrouterApiKey = sealer.open(openrouter.sealed, row.application_id, 'OPENROUTER');
        return { roundId, request: { tenant: tenantSlug(database), applicationId: row.application_id, frozenSetId: row.id, roundId, round: number,
            policies: { repository: policies.config.repository, defaultBranch: policies.config.defaultBranch, ref: first ? 'COMMIT' : 'HEAD', commit },
            model: openrouter ? model : null, obligations, secrets } };
    }

    /**
     * Runs `work`, which creates a round (`{ roundId, request }`) or finds one already made for the request key (`{ replay }`),
     * then asks the agents service once.
     */
    async function newRound(setId, requestKeyOf, email, work) {
        let prepared;
        try {
            prepared = await db.transaction(work);
        } catch (error) {
            // Two requests at once: the database lets one through. The same key is the same round; another key finds it open.
            if (error?.code !== '23505') throw error;
            const again = await db.transaction(c => replayed(c, setId, requestKeyOf(), email), true);
            if (again) return { replayed: true, round: await roundById(again.id) };
            throw new InputError('ROUND_OPEN', 'A verification round of this set is still open.', 409);
        }
        if (prepared.replay) return { replayed: true, round: await roundById(prepared.replay) };
        if (prepared.request) {
            try { await agents.requestPolicyMapping(prepared.roundId, prepared.request); }
            catch (error) { await fail(prepared.roundId, 'AGENTS_UNAVAILABLE', error instanceof InputError ? error.message : 'The agents service could not be reached.'); }
        }
        return { replayed: false, round: await roundById(prepared.roundId) };
    }

    function submitInput(input) {
        fields(input ?? {}, ['requestKey', 'proposalsDigest', 'decisions', 'added']);
        const requestKey = requestKeyIn(input);
        if (typeof input.proposalsDigest !== 'string' || !DIGEST.test(input.proposalsDigest))
            throw new InputError('INVALID_FIELD', 'proposalsDigest: the digest of the proposed links as the page showed them (sha256:…).');
        const items = (value, name, most, keys, valid) => {
            if (!Array.isArray(value) || value.length > most) throw new InputError('INVALID_FIELD', `${name}: a list of at most ${most}.`);
            return value.map((item, i) => {
                fields(item, keys);
                if (!valid(item)) throw new InputError('INVALID_FIELD', `${name}[${i}] is not valid.`);
                return item;
            });
        };
        const text = v => typeof v === 'string' && v.length <= 100;
        return { requestKey, proposalsDigest: input.proposalsDigest,
            decisions: items(input.decisions, 'decisions', MAX_DECIDED, ['proposalId', 'action'], d => text(d.proposalId) && ['CONFIRM', 'REMOVE'].includes(d.action)),
            added: items(input.added, 'added', MAX_ADDED, ['obligationId', 'policyLabel'], a => text(a.obligationId) && text(a.policyLabel)) };
    }

    /** One decision for every proposed link, and none for anything else. */
    function decisionsFor(proposals, decisions) {
        const known = new Set(proposals.map(p => p.id)), decided = new Map();
        for (const d of decisions) {
            if (!known.has(d.proposalId)) throw new InputError('PROPOSAL_UNKNOWN', 'A decision names a link this round did not propose.');
            if (decided.has(d.proposalId)) throw new InputError('DECISION_DUPLICATED', 'A link was decided twice.');
            decided.set(d.proposalId, d.action);
        }
        if (decided.size !== known.size) throw new InputError('DECISION_MISSING', 'Confirm or remove every proposed link before submitting.');
        return decided;
    }

    /** The links the Author adds by hand: each a pinned policy obligation for an accepted obligation, not already proposed. */
    function addedFor(added, accepted, labels, proposals) {
        const versions = new Map(accepted.map(o => [o.id, o.version]));
        const proposed = new Set(proposals.map(p => `${p.obligation_id} ${p.policy_label}`)), seen = new Set();
        return added.map(a => {
            if (!versions.has(a.obligationId)) throw new InputError('OBLIGATION_UNKNOWN', 'An added link names an obligation that is not accepted in this frozen set.');
            if (!labels.has(a.policyLabel)) throw new InputError('POLICY_LABEL_UNKNOWN', 'An added link names a policy that is not in the round\'s list.');
            const link = `${a.obligationId} ${a.policyLabel}`;
            if (proposed.has(link)) throw new InputError('LINK_ALREADY_PROPOSED', 'An added link is already proposed: confirm it instead.');
            if (seen.has(link)) throw new InputError('LINK_DUPLICATED', 'A link was added twice.');
            seen.add(link);
            return { id: randomUUID(), obligationId: a.obligationId, version: versions.get(a.obligationId), label: a.policyLabel };
        });
    }

    /** Every Author and Policy Authority on the application, once each (the person submitting included: they are one of them). */
    async function tellStopped(c, round, message, at) {
        const users = (await c.query(`SELECT DISTINCT u.id FROM application_roles r JOIN workspace_users u ON u.id = r.user_id
            WHERE r.application_id = $1 AND r.role IN ('AUTHOR', 'POLICY_AUTHORITY') AND u.status = 'ACTIVE'`, [round.application_id])).rows;
        for (const user of users)
            await c.query(`INSERT INTO notifications (id, user_id, application_id, kind, ref, message, created_at) VALUES ($1, $2, $3, 'VERIFICATION_STOPPED', $4, $5, $6)`,
                [randomUUID(), user.id, round.application_id, round.frozen_set_id, message, at]);
    }

    /** One submit, under the round's row lock: a second one waits, then finds the round submitted. */
    async function submitRound(c, id, input, email) {
        const round = (await c.query(`SELECT r.*, e.application_id, e.pull_number FROM policy_mapping_rounds r
            JOIN frozen_obligation_sets s ON s.id = r.frozen_set_id JOIN evaluations e ON e.id = s.evaluation_id WHERE r.id = $1 FOR UPDATE OF r`, [id])).rows[0];
        if (!round) throw new InputError('ROUND_NOT_FOUND', 'Verification round not found.', 404);
        await access(c, round.application_id, email, 'AUTHOR', 'submit verification rounds');
        const wanted = submitInput(input);
        if (round.status !== 'AWAITING_AUTHOR') {
            if (SUBMITTED.includes(round.status) && round.submit_request_key === wanted.requestKey && round.submitted_by === email)
                return { replayed: true, setId: round.frozen_set_id };
            throw new InputError('ROUND_NOT_AWAITING_AUTHOR', 'This round is not waiting to be submitted. Reload the page.', 409);
        }
        const row = await frozenSet(c, round.frozen_set_id), body = parsed(row.body);
        if (!body || digestOf(body) !== row.digest || round.frozen_set_digest !== row.digest)
            throw new InputError('SET_INTEGRITY_FAILED', 'The stored frozen set no longer matches its digest, so it cannot be verified.', 409);
        const accepted = await acceptedObligations(c, row, body);
        const labels = new Set((await c.query('SELECT label FROM policy_mapping_policies WHERE round_id = $1', [id])).rows.map(r => r.label));
        const proposals = (await c.query('SELECT * FROM policy_mapping_proposals WHERE round_id = $1', [id])).rows;
        if (wanted.proposalsDigest !== proposalsDigestOf(proposals))
            throw new InputError('ROUND_CHANGED', 'The proposed links are not the ones the page showed. Reload the page.', 409);
        const decided = decisionsFor(proposals, wanted.decisions);
        const mine = addedFor(wanted.added, accepted, labels, proposals);
        const at = iso();
        for (const link of mine) {
            await c.query(`INSERT INTO policy_mapping_proposals (id, round_id, obligation_id, obligation_version, policy_label, proposed_by, created_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7)`, [link.id, id, link.obligationId, link.version, link.label, email, at]);
            decided.set(link.id, 'CONFIRM');
        }
        for (const [proposalId, action] of decided)
            await c.query('INSERT INTO policy_mapping_decisions (proposal_id, round_id, action, decided_by, decided_at) VALUES ($1, $2, $3, $4, $5)',
                [proposalId, id, action, email, at]);
        const linked = new Set([...proposals.filter(p => decided.get(p.id) === 'CONFIRM').map(p => p.obligation_id), ...mine.map(l => l.obligationId)]);
        for (const o of accepted)
            await c.query('INSERT INTO policy_mapping_items (round_id, obligation_id, obligation_version, state) VALUES ($1, $2, $3, $4)',
                [id, o.id, o.version, linked.has(o.id) ? 'LINKED' : 'NO_POLICY']);
        const missing = accepted.filter(o => !linked.has(o.id)).length;
        // The status moves last: the round takes rows only while it waits for its Author.
        await c.query(`UPDATE policy_mapping_rounds SET status = $2, submitted_by = $3, submitted_at = $4, submit_request_key = $5, finished_at = $4
            WHERE id = $1`, [id, missing ? 'STOPPED' : 'PASSED', email, at, wanted.requestKey]);
        if (missing)
            await tellStopped(c, round, verificationStoppedMessage({ round: Number(round.round), pull: Number(round.pull_number), missing, total: accepted.length }), at);
        return { replayed: false, setId: round.frozen_set_id };
    }

    return {
        async submit(roundId, input, session) {
            const email = actorEmail(session), id = identifier(roundId, 'Verification round');
            const done = await db.transaction(c => submitRound(c, id, input, email));
            const rounds = await db.transaction(c => roundsOf(c, done.setId), true);
            return { replayed: done.replayed, round: rounds.find(r => r.id === id) };
        },

        async start(setId, input, session) {
            const email = actorEmail(session), id = identifier(setId, 'Frozen set');
            return newRound(id, () => startInput(input).requestKey, email, async c => {
                const row = await frozenSet(c, id);
                await access(c, row.application_id, email, 'AUTHOR', 'verify frozen sets');
                const wanted = startInput(input);
                // The set's rounds in one statement, so the replay check and the open-round check below see the same rounds
                // (two statements could each see a different moment of a parallel start with the same key).
                const rounds = (await c.query('SELECT id, status, request_key, started_by FROM policy_mapping_rounds WHERE frozen_set_id = $1', [id])).rows;
                const again = rounds.find(r => r.request_key === wanted.requestKey);
                if (again) return { replay: mine(again, email).id };
                if (wanted.digest !== row.digest) throw new InputError('SET_DIGEST_MISMATCH', 'This frozen set is not the one the page showed. Reload the page.', 409);
                const body = verifiedBody(row);
                if (rounds.some(r => OPEN.includes(r.status))) throw new InputError('ROUND_OPEN', 'A verification round of this set is still open.', 409);
                if (rounds.length) throw new InputError('VERIFICATION_STARTED', 'Verification of this set has started already. Use Check again for a new round.', 409);
                const prepared = await ready(c, row, body, wanted.aiConfirmed);
                const recorded = parsed(row.index_versions)?.POLICY_GRAPH;
                const commit = recorded?.status === 'DONE' && typeof recorded.version === 'string' && SHA.test(recorded.version) ? recorded.version : null;
                return createRound(c, row, prepared, { number: 1, commit, requestKey: wanted.requestKey, email });
            });
        },

        async checkAgain(setId, input, session) {
            const email = actorEmail(session), id = identifier(setId, 'Frozen set');
            return newRound(id, () => checkAgainInput(input).requestKey, email, async c => {
                const row = await frozenSet(c, id);
                await access(c, row.application_id, email, 'AUTHOR', 'verify frozen sets');
                const wanted = checkAgainInput(input);
                // Locked, so a late answer from the agents service and this request cannot both end a running round.
                const rounds = (await c.query('SELECT * FROM policy_mapping_rounds WHERE frozen_set_id = $1 ORDER BY round FOR UPDATE', [id])).rows;
                const again = rounds.find(r => r.request_key === wanted.requestKey);
                if (again) return { replay: mine(again, email).id };
                const last = rounds.at(-1);
                if (!last) throw new InputError('VERIFICATION_NOT_STARTED', 'Verification of this set has not started. Use Start verification.', 409);
                if (last.status === 'PASSED') throw new InputError('VERIFICATION_PASSED', 'Verification of this set has passed, so there is nothing to check again.', 409);
                const timedOut = roundTimedOut(last);
                if (OPEN.includes(last.status) && !timedOut) throw new InputError('ROUND_OPEN', 'A verification round of this set is still open.', 409);
                const prepared = await ready(c, row, verifiedBody(row), wanted.aiConfirmed);
                // Only once nothing can refuse the new round: a refusal leaves the old one as it was.
                if (timedOut) await failRound(c, { ...last, application_id: row.application_id, pull_number: row.pull_number }, 'ROUND_TIMED_OUT', TIMED_OUT_MESSAGE, iso());
                return createRound(c, row, prepared, { number: Number(last.round) + 1, commit: null, requestKey: wanted.requestKey, email });
            });
        },

        async view(setId, session) {
            const email = actorEmail(session), id = identifier(setId, 'Frozen set');
            return db.transaction(async c => {
                const row = await frozenSet(c, id);
                const app = await canRead(c, row.application_id, email);
                const rounds = await roundsOf(c, id);
                const kinds = new Set((await c.query("SELECT kind FROM application_integrations WHERE application_id = $1 AND kind IN ('GITHUB_POLICIES', 'OPENROUTER')",
                    [row.application_id])).rows.map(r => r.kind));
                const model = modelOf(parsed(row.body)), author = app.roles.includes('AUTHOR') && !app.archived, last = rounds.at(-1);
                return { frozenSetId: id, digest: row.digest, myRoles: app.roles, agentsConfigured: !!agents, policiesConfigured: kinds.has('GITHUB_POLICIES'),
                    ai: { available: kinds.has('OPENROUTER') && !!model, model }, canStart: author && !rounds.length,
                    canSubmit: author && last?.status === 'AWAITING_AUTHOR',
                    canCheckAgain: author && !!last && (['STOPPED', 'FAILED'].includes(last.status) || last.timedOut), rounds };
            }, true);
        },
    };
}
