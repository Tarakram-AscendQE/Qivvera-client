/**
 * Authority review of an evaluation's obligations (spec module authority-review), built on today's obligation review:
 * DRAFT → IN_REVIEW → ACCEPTED / REJECTED / CLARIFICATION_REQUIRED, with an independent reviewer and a reason for
 * every decision. Application roles (P-13) are checked here first; today's workspace roles still apply inside the
 * obligation code (P-25).
 *
 * - Read (any role): each obligation with its details, the facts behind it, each fact's exact quotes and the evidence
 *   they came from, the latest decision, the evaluation's validation flags and dropped candidates, and the spec gaps.
 * - Submit / withdraw: Author on the application. Accept (with the authority's criticality), reject, ask for
 *   clarification: Policy Authority on the application, never the proposer or an editor (today's rule).
 * - Add by hand: Author on the application (origin MANUAL), reviewed like any other.
 * - Send all: an Author sends every draft of the evaluation, the agents' and the hand-made, in one all-or-nothing transaction
 *   bound to the drafts the page showed, and each Policy Authority is told once.
 * - Notifications tell the next person to act: Authors when drafts arrive, Policy Authorities when something is
 *   submitted, a proposer when an authority asks a question.
 */
import { randomUUID } from 'node:crypto';
import { fields, identifier, actorEmail, text, InputError } from '../workflow-input.mjs';
import { clip, decisionMessage, submitAllMessage, submitMessage } from './notification-text.mjs';
import { loadQuality, specGaps, speculationState } from './quality-load.mjs';
import { requireActive } from './versions.mjs';

const REVIEWING = ['AWAITING_REVIEW', 'IN_REVIEW'];
const DECISIONS = ['ACCEPT', 'REJECT', 'REQUEST_CLARIFICATION'];
const ACTIONS = ['SUBMIT', 'WITHDRAW', ...DECISIONS];

export function createReview({ db, access, canRead, iso, event }) {
    async function deliver(c, applicationId, users, kind, ref, message) {
        for (const user of users)
            await c.query('INSERT INTO notifications (id, user_id, application_id, kind, ref, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
                [randomUUID(), user.id, applicationId, kind, ref, message.slice(0, 500), iso()]);
    }

    const peopleWithRole = async (c, applicationId, ...roles) => (await c.query(`SELECT DISTINCT u.id, u.email FROM application_roles r JOIN workspace_users u ON u.id = r.user_id
        WHERE r.application_id = $1 AND r.role = ANY ($2) AND u.status = 'ACTIVE'`, [applicationId, roles])).rows;

    /** One notification per person holding `role` (or any of `roles`) on the application, or for the account `email`; never for the actor. */
    async function notify(c, applicationId, { role, roles = role ? [role] : null, email }, kind, ref, message, actor) {
        const users = roles
            ? await peopleWithRole(c, applicationId, ...roles)
            : (await c.query("SELECT id, email FROM workspace_users WHERE email = $1 AND status = 'ACTIVE'", [email])).rows;
        await deliver(c, applicationId, users.filter(u => u.email !== actor), kind, ref, message);
    }

    const ACTION_KIND = { ACCEPT: 'OBLIGATION_ACCEPTED', REJECT: 'OBLIGATION_REJECTED', WITHDRAW: 'OBLIGATION_WITHDRAWN' };

    /**
     * The notice for a decision (to the proposing Author) or a withdrawal (to the other Policy Authorities), written on the
     * transaction that saves it. Unlike the older kinds, the proposer is told only while they still hold a role on the
     * application, because this text names the obligation and quotes the authority's reason.
     */
    async function notifyAction(c, evaluation, { action, id, rationale, criticality, proposedBy, actor }) {
        const detail = (await c.query('SELECT title, origin FROM obligation_details WHERE obligation_id = $1', [id])).rows[0];
        const message = decisionMessage({ action, title: detail.title, origin: detail.origin, pull: Number(evaluation.pull_number), criticality, reason: rationale, actor });
        const users = action === 'WITHDRAW'
            ? await peopleWithRole(c, evaluation.application_id, 'POLICY_AUTHORITY')
            : (await c.query(`SELECT DISTINCT u.id, u.email FROM workspace_users u JOIN application_roles r ON r.user_id = u.id
                WHERE u.email = $1 AND u.status = 'ACTIVE' AND r.application_id = $2`, [proposedBy, evaluation.application_id])).rows;
        await deliver(c, evaluation.application_id, users.filter(u => u.email !== actor), ACTION_KIND[action], evaluation.id, message);
    }

    async function evaluationRow(c, evaluationId, lock = false) {
        const row = (await c.query(`SELECT * FROM evaluations WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [identifier(evaluationId, 'Evaluation')])).rows[0];
        if (!row) throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
        return row;
    }

    /** Every saved idea, in the order saved: kept (PROPOSED), handled (SUBMITTED, DISMISSED) and dropped (with who dropped it and why). Read only. */
    async function speculations(c, evaluationId) {
        const rows = (await c.query('SELECT * FROM speculated_obligations WHERE evaluation_id = $1 ORDER BY created_at, id', [evaluationId])).rows;
        const wanted = [...new Set(rows.flatMap(r => r.basis_fact_ids))];
        const facts = wanted.length ? new Map((await c.query('SELECT id, statement, kind FROM facts WHERE evaluation_id = $1 AND id = ANY($2)', [evaluationId, wanted])).rows.map(f => [f.id, f])) : new Map();
        return rows.map(r => ({ id: r.id, status: r.status, title: r.title, statement: r.statement, category: r.category, suggestedSeverity: r.suggested_severity,
            verificationIntent: r.verification_intent, acceptanceCriteria: r.acceptance_criteria, affectedComponents: r.affected_components, affectedApis: r.affected_apis,
            proposerReasoning: r.proposer_reasoning, toConfirm: r.to_confirm,
            basisFacts: r.basis_fact_ids.filter(id => facts.has(id)).map(id => ({ id, statement: facts.get(id).statement, kind: facts.get(id).kind })),
            criticReason: r.critic_reason, criticConcern: r.critic_concern, criticChecked: r.critic_checked, droppedBy: r.dropped_by, dropReason: r.drop_reason,
            decidedBy: r.decided_by, decidedAt: r.decided_at, note: r.note, obligationId: r.obligation_id, createdAt: r.created_at }));
    }

    async function view(c, evaluation, roles, viewer) {
        const obligations = (await c.query(`SELECT o.id, o.version, o.statement, o.criticality, o.source_reference, w.source_version, w.revision_id, w.review_state,
            w.proposed_by, w.last_edited_by, d.title, d.category, d.suggested_severity, d.verification_intent, d.acceptance_criteria, d.affected_components,
            d.affected_apis, d.origin, d.covers, oc.confidence AS model_confidence, sp.id AS sp_id, sp.proposer_reasoning AS sp_reasoning, sp.critic_reason AS sp_reason, sp.critic_concern AS sp_concern,
            sp.critic_checked AS sp_checked, sp.to_confirm AS sp_confirm, sp.note AS sp_note, sp.decided_by AS sp_by, sp.decided_at AS sp_at
            FROM obligation_details d JOIN obligations o ON o.id = d.obligation_id JOIN obligation_workflow w ON w.obligation_id = o.id
            LEFT JOIN speculated_obligations sp ON sp.obligation_id = o.id LEFT JOIN obligation_candidates oc ON oc.id = d.candidate_id
            WHERE d.evaluation_id = $1 ORDER BY d.created_at, o.id`, [evaluation.id])).rows;
        const ids = obligations.map(o => o.id);
        const facts = ids.length ? (await c.query(`SELECT DISTINCT ON (of.obligation_id, f.id, ci.quote, e.id) of.obligation_id, f.id AS fact_id, f.statement, f.kind,
            f.step_key, ci.quote, e.label, e.kind AS evidence_kind, e.title, e.external_ref, e.source_version, e.url FROM obligation_facts of
            JOIN facts f ON f.id = of.fact_id LEFT JOIN fact_citations ci ON ci.fact_id = f.id LEFT JOIN evidence_items e ON e.id = ci.evidence_item_id
            WHERE of.obligation_id = ANY($1) ORDER BY of.obligation_id, f.id, ci.quote, e.id`, [ids])).rows : [];
        const decisions = ids.length ? (await c.query(`SELECT DISTINCT ON (obligation_id) obligation_id, action, actor, rationale, created_at FROM obligation_history
            WHERE obligation_id = ANY($1) ORDER BY obligation_id, version DESC`, [ids])).rows : [];
        const flags = (await c.query(`SELECT f.kind, f.detail, f.raised_by, oc.title AS candidate FROM validation_flags f LEFT JOIN obligation_candidates oc ON oc.id = f.candidate_id
            WHERE f.evaluation_id = $1 ORDER BY f.created_at, f.id`, [evaluation.id])).rows;
        const dropped = (await c.query("SELECT title, drop_reason FROM obligation_candidates WHERE evaluation_id = $1 AND status = 'DROPPED' ORDER BY created_at, id",
            [evaluation.id])).rows;
        const change = (await c.query('SELECT title FROM changes WHERE id = $1', [evaluation.change_id])).rows[0];
        const items = obligations.map(o => {
            const mine = facts.filter(f => f.obligation_id === o.id);
            const byFact = [...new Set(mine.map(f => f.fact_id))].map(id => {
                const rows = mine.filter(f => f.fact_id === id);
                return { id, statement: rows[0].statement, kind: rows[0].kind, step: rows[0].step_key,
                    citations: rows.filter(r => r.quote).map(r => ({ label: r.label, evidenceKind: r.evidence_kind, title: r.title, quote: r.quote,
                        externalRef: r.external_ref, sourceVersion: r.source_version, url: r.url })) };
            });
            const last = decisions.find(d => d.obligation_id === o.id);
            return { id: o.id, version: Number(o.version), revisionId: o.revision_id, statement: o.statement, criticality: o.criticality, reviewState: o.review_state,
                proposedBy: o.proposed_by, lastEditedBy: o.last_edited_by, sourceReference: o.source_reference, sourceVersion: o.source_version,
                title: o.title, category: o.category, suggestedSeverity: o.suggested_severity, verificationIntent: o.verification_intent,
                acceptanceCriteria: o.acceptance_criteria, affectedComponents: o.affected_components, affectedApis: o.affected_apis, origin: o.origin,
                // Names the checked changed items it points at, and the model's own estimate: shown beside the obligation, counted nowhere, never evidence.
                covers: o.covers, modelConfidence: o.model_confidence === null ? null : Number(o.model_confidence),
                facts: byFact, lastAction: last ? { action: last.action, actor: last.actor, rationale: last.rationale, at: last.created_at } : null,
                // What the Author submitted and why, read from the immutable speculation row, never from the obligation's own text.
                speculation: o.sp_id ? { id: o.sp_id, proposerReasoning: o.sp_reasoning, criticReason: o.sp_reason, criticConcern: o.sp_concern, criticChecked: o.sp_checked,
                    toConfirm: o.sp_confirm, note: o.sp_note, submittedBy: o.sp_by, submittedAt: o.sp_at } : null };
        });
        const decided = items.every(i => ['ACCEPTED', 'REJECTED'].includes(i.reviewState));
        const speculation = await speculationState(c, evaluation.id);
        const ideas = speculation.state === 'DONE' ? await speculations(c, evaluation.id) : [];
        // The quality card and each obligation's strength: counted from the same rows as the list above, by code (quality.mjs), never by a model.
        const { quality, strengths } = await loadQuality(c, evaluation.id, items, speculation, ideas, iso());
        for (const item of items) item.strength = strengths[item.id];
        // Who else could decide: counted with the same query the notices use, without the signed-in person (a notice never goes to the person who acted).
        const reviewers = { policyAuthorities: (await peopleWithRole(c, evaluation.application_id, 'POLICY_AUTHORITY')).filter(u => u.email !== viewer).length };
        return {
            evaluation: { id: evaluation.id, applicationId: evaluation.application_id, changeId: evaluation.change_id, changeTitle: change?.title ?? '',
                pullNumber: Number(evaluation.pull_number), headSha: evaluation.head_sha, status: evaluation.status, prUrl: evaluation.pr_url, isActive: evaluation.is_active !== false },
            myRoles: roles, obligations: items, flags: flags.map(f => ({ kind: f.kind, detail: f.detail, raisedBy: f.raised_by, candidate: f.candidate })),
            dropped: dropped.map(d => ({ title: d.title, reason: d.drop_reason })),
            speculation, speculations: ideas, quality, reviewers, specGaps: await specGaps(c, evaluation.id),
            counts: Object.fromEntries(['DRAFT', 'IN_REVIEW', 'CLARIFICATION_REQUIRED', 'ACCEPTED', 'REJECTED'].map(s => [s, items.filter(i => i.reviewState === s).length])),
            canFreeze: REVIEWING.includes(evaluation.status) && evaluation.is_active !== false && items.length > 0 && decided && roles.includes('POLICY_AUTHORITY'),
        };
    }

    return {
        notify,

        /**
         * The evaluation an obligation belongs to, or null. Today's obligation routes refuse these obligations: their
         * review needs the application roles, and a frozen one must never change (see the endpoints).
         */
        async owningEvaluation(obligationId) {
            const id = identifier(obligationId, 'Obligation');
            return (await db.transaction(c => c.query('SELECT evaluation_id FROM obligation_details WHERE obligation_id = $1', [id]), true)).rows[0]?.evaluation_id ?? null;
        },

        async get(evaluationId, session) {
            const email = actorEmail(session).trim().toLowerCase();
            return db.transaction(async c => {
                const evaluation = await evaluationRow(c, evaluationId);
                const { roles } = await canRead(c, evaluation.application_id, email);
                return view(c, evaluation, roles, email);
            }, true);
        },

        /** One review action on one of the evaluation's obligations. `transition` is the workflow repository's. */
        async act(evaluationId, obligationId, input, session, transition) {
            const email = actorEmail(session).trim().toLowerCase(), oid = identifier(obligationId, 'Obligation');
            const evaluation = await db.transaction(c => evaluationRow(c, evaluationId), true);
            const action = input?.action;
            await db.transaction(async c => {
                const decision = DECISIONS.includes(action);
                await access(c, evaluation.application_id, email, decision ? 'POLICY_AUTHORITY' : 'AUTHOR', decision ? 'decide on obligations' : 'submit obligations for review');
                const owned = (await c.query('SELECT 1 FROM obligation_details WHERE obligation_id = $1 AND evaluation_id = $2', [oid, evaluation.id])).rows.length;
                if (!owned) throw new InputError('OBLIGATION_NOT_FOUND', 'This obligation is not part of this evaluation.', 404);
            }, true);
            fields(input ?? {}, ['action', 'version', 'rationale', 'criticality']);
            if (!ACTIONS.includes(action)) throw new InputError('INVALID_ACTION', 'Choose submit, withdraw, accept, reject or ask for clarification.');
            if (!REVIEWING.includes(evaluation.status)) throw new InputError('EVALUATION_NOT_IN_REVIEW', `This evaluation is ${evaluation.status.toLowerCase().replace('_', ' ')}, not in review.`, 409);
            requireActive(evaluation);
            const before = (await db.transaction(c => c.query('SELECT review_state, proposed_by FROM obligation_workflow WHERE obligation_id = $1', [oid]), true)).rows[0];
            // A decision or a withdrawal and its notice are saved together: the notice is written inside the same transaction.
            // Read again inside the transition's own transaction: a switch that landed after the check above is refused here. Not locked, so it
            // cannot wait on the send-all, which locks the evaluation before its obligations.
            const within = async (c, done) => {
                requireActive(await evaluationRow(c, evaluation.id));
                if (ACTION_KIND[action]) await notifyAction(c, evaluation, done);
            };
            const result = await transition(oid, { action, version: input.version, revisionId: evaluation.revision_id, rationale: input.rationale ?? '',
                ...(input.criticality !== undefined ? { criticality: input.criticality } : {}) }, session, { within });
            await db.transaction(async c => {
                const current = await evaluationRow(c, evaluation.id, true);
                if (action === 'SUBMIT' && current.status === 'AWAITING_REVIEW')
                    await c.query("UPDATE evaluations SET status = 'IN_REVIEW', updated_at = $1 WHERE id = $2", [iso(), current.id]);
                const { title, origin } = (await c.query('SELECT title, origin FROM obligation_details WHERE obligation_id = $1', [oid])).rows[0];
                const words = { SUBMIT: 'submitted for review', WITHDRAW: 'withdrawn from review', ACCEPT: 'accepted', REJECT: 'rejected', REQUEST_CLARIFICATION: 'sent back with a question' }[action];
                await event(c, current.id, `OBLIGATION_${action}`, `"${title}" ${words} by ${email}.`);
                if (action === 'SUBMIT')
                    await notify(c, current.application_id, { role: 'POLICY_AUTHORITY' }, before.review_state === 'CLARIFICATION_REQUIRED' ? 'CLARIFICATION_ANSWERED' : 'REVIEW_WAITING',
                        current.id, submitMessage({ title, origin, actor: email }), email);
                if (action === 'REQUEST_CLARIFICATION')
                    await notify(c, current.application_id, { email: before.proposed_by }, 'CLARIFICATION_ASKED', current.id, `A Policy Authority asked about "${title}".`, email);
            });
            return result;
        },

        /**
         * Every draft of the evaluation goes to review in one transaction, whoever or whatever wrote it. `expected` is the drafts and
         * versions the page showed and must match the current drafts exactly: that is also what makes a repeated request (a lost
         * response, a double click) harmless, because the first one left nothing in draft. Each goes through the ordinary submit
         * (`transitionIn`), so every rule that applies to one applies to all, and one that fails stops the whole send with its
         * own code. An obligation the authority sent back with a question is not a draft and is not sent: only the Author's own
         * answer, one at a time, answers it. Ideas the agents only proposed are not obligations until an Author submits them.
         * The Policy Authorities get one notice for the batch, not one per obligation.
         */
        async submitAll(evaluationId, input, session, transitionIn) {
            const email = actorEmail(session).trim().toLowerCase(), eid = identifier(evaluationId, 'Evaluation');
            return db.transaction(async c => {
                // The same order every transition takes its locks in (the change, then the evaluation, then the obligations), so none can wait on another.
                await c.query('SELECT c.id FROM changes c JOIN evaluations e ON e.change_id = c.id WHERE e.id = $1 FOR UPDATE OF c', [eid]);
                const evaluation = (await c.query('SELECT * FROM evaluations WHERE id = $1 FOR UPDATE', [eid])).rows[0];
                if (!evaluation) throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
                await access(c, evaluation.application_id, email, 'AUTHOR', 'submit obligations for review');
                if (!session.roles?.includes('AUTHOR')) throw new InputError('FORBIDDEN', 'Only a workspace Author can submit obligations for review.', 403);
                fields(input ?? {}, ['expected']);
                const expected = input?.expected;
                if (!Array.isArray(expected) || expected.some(e => !e || typeof e !== 'object' || typeof e.id !== 'string' || !Number.isSafeInteger(e.version)))
                    throw new InputError('INVALID_FIELD', 'expected: the obligations and versions the page showed.');
                if (!REVIEWING.includes(evaluation.status)) throw new InputError('EVALUATION_NOT_IN_REVIEW', `This evaluation is ${evaluation.status.toLowerCase().replace('_', ' ')}, not in review.`, 409);
            requireActive(evaluation);
                const drafts = (await c.query(`SELECT o.id, o.version, d.title, d.origin FROM obligation_details d JOIN obligations o ON o.id = d.obligation_id
                    JOIN obligation_workflow w ON w.obligation_id = o.id WHERE d.evaluation_id = $1 AND w.review_state = 'DRAFT' ORDER BY d.created_at, o.id FOR UPDATE OF o`, [eid])).rows;
                if (!drafts.length) throw new InputError('NOTHING_TO_SUBMIT', 'There are no drafts to send for review.', 409);
                const shown = new Map(expected.map(e => [e.id, e.version]));
                if (shown.size !== expected.length || shown.size !== drafts.length || drafts.some(d => shown.get(d.id) !== Number(d.version)))
                    throw new InputError('OBLIGATIONS_CHANGED', 'The drafts changed since this page loaded. Reload and check them again.', 409);
                for (const draft of drafts) {
                    try {
                        await transitionIn(c, draft.id, { action: 'SUBMIT', version: Number(draft.version), revisionId: evaluation.revision_id }, session);
                    } catch (error) {
                        // The reason and status are the ordinary submit's; only the name of the obligation is added, so the Author knows which one to fix.
                        throw error instanceof InputError ? new InputError(error.code, `"${clip(draft.title, 120)}": ${error.message}`, error.status) : error;
                    }
                    await event(c, evaluation.id, 'OBLIGATION_SUBMIT', `"${draft.title}" submitted for review by ${email}.`);
                }
                const status = evaluation.status === 'AWAITING_REVIEW' ? 'IN_REVIEW' : evaluation.status;
                if (status !== evaluation.status) await c.query('UPDATE evaluations SET status = $1, updated_at = $2 WHERE id = $3', [status, iso(), evaluation.id]);
                await event(c, evaluation.id, 'OBLIGATIONS_SUBMITTED', `${drafts.length} obligation${drafts.length === 1 ? '' : 's'} sent for review together by ${email}.`);
                const origins = {};
                for (const draft of drafts) origins[draft.origin] = (origins[draft.origin] ?? 0) + 1;
                await notify(c, evaluation.application_id, { role: 'POLICY_AUTHORITY' }, 'REVIEW_WAITING', evaluation.id,
                    submitAllMessage({ count: drafts.length, origins, pull: Number(evaluation.pull_number), actor: email }), email);
                return { submitted: drafts.length, evaluationStatus: status };
            });
        },

        /** An obligation added by hand to the evaluation (Author on the application), reviewed like the others. */
        async addManual(evaluationId, input, session, addGeneratedObligations) {
            const email = actorEmail(session).trim().toLowerCase();
            const evaluation = await db.transaction(async c => {
                const row = await evaluationRow(c, evaluationId);
                await access(c, row.application_id, email, 'AUTHOR', 'add obligations');
                return row;
            }, true);
            if (!session.roles?.includes('AUTHOR')) throw new InputError('FORBIDDEN', 'Only a workspace Author can add obligations.', 403);
            fields(input ?? {}, ['title', 'statement', 'category', 'verificationIntent', 'acceptanceCriteria']);
            const title = text(input.title, 'Title', 300), statement = text(input.statement, 'Statement', 4000), category = text(input.category, 'Category', 100);
            const intent = text(input.verificationIntent, 'How it could be verified', 2000);
            const criteria = Array.isArray(input.acceptanceCriteria) ? input.acceptanceCriteria.map(v => text(v, 'Acceptance criterion', 1000)) : [];
            if (!criteria.length || criteria.length > 20) throw new InputError('INVALID_FIELD', 'acceptanceCriteria: 1-20 criteria.');
            if (!REVIEWING.includes(evaluation.status)) throw new InputError('EVALUATION_NOT_IN_REVIEW', 'Obligations can be added while the evaluation is in review.', 409);
            requireActive(evaluation);
            const [created] = await addGeneratedObligations(evaluation.change_id, evaluation.revision_id, [{ statement, sourceReference: `qivvera-evaluation:${evaluation.id}`,
                sourceVersion: evaluation.head_sha, generator: `added by ${email}`, manual: true }], email, { within: async (c, [obligation]) => {
                const current = await evaluationRow(c, evaluation.id, true);
                if (!REVIEWING.includes(current.status)) throw new InputError('EVALUATION_NOT_IN_REVIEW', 'Obligations can be added while the evaluation is in review.', 409);
                requireActive(current);
                await c.query(`INSERT INTO obligation_details (obligation_id, evaluation_id, title, category, suggested_severity, verification_intent, acceptance_criteria,
                    origin, candidate_id, created_at) VALUES ($1, $2, $3, $4, NULL, $5, $6, 'MANUAL', NULL, $7)`, [obligation.id, current.id, title, category, intent, criteria, iso()]);
                await event(c, current.id, 'OBLIGATION_ADDED', `"${title}" added by hand by ${email}.`);
            } });
            return created;
        },

        /** The signed-in person's notifications, newest first, and how many are unread. */
        async notifications(session) {
            const email = actorEmail(session).trim().toLowerCase();
            return db.transaction(async c => {
                const rows = (await c.query(`SELECT n.id, n.application_id, n.kind, n.ref, n.message, n.created_at, n.read_at FROM notifications n
                    JOIN workspace_users u ON u.id = n.user_id WHERE u.email = $1 ORDER BY n.created_at DESC, n.id DESC LIMIT 50`, [email])).rows;
                return { unread: rows.filter(r => !r.read_at).length, notifications: rows.map(r => ({ id: r.id, applicationId: r.application_id, kind: r.kind,
                    ref: r.ref, message: r.message, createdAt: r.created_at, readAt: r.read_at })) };
            }, true);
        },

        async markRead(notificationId, session) {
            const email = actorEmail(session).trim().toLowerCase(), id = identifier(notificationId, 'Notification');
            return db.transaction(async c => {
                const updated = (await c.query(`UPDATE notifications n SET read_at = COALESCE(n.read_at, $1) FROM workspace_users u
                    WHERE n.id = $2 AND u.id = n.user_id AND u.email = $3 RETURNING n.id`, [iso(), id, email])).rows;
                if (!updated.length) throw new InputError('NOTIFICATION_NOT_FOUND', 'Notification not found.', 404);
                return { id, read: true };
            });
        },
    };
}
