/**
 * Authority review of an evaluation's obligations (spec module authority-review), built on today's obligation review:
 * DRAFT → IN_REVIEW → ACCEPTED / REJECTED / CLARIFICATION_REQUIRED, with an independent reviewer and a reason for
 * every decision. Application roles (P-13) are checked here first; today's workspace roles still apply inside the
 * obligation code (P-25).
 *
 * - Read (any role): each obligation with its details, the facts behind it, each fact's exact quotes and the evidence
 *   they came from, the latest decision, and the evaluation's validation flags and dropped candidates.
 * - Submit / withdraw: Author on the application. Accept (with the authority's criticality), reject, ask for
 *   clarification: Policy Authority on the application, never the proposer or an editor (today's rule).
 * - Add by hand: Author on the application (origin MANUAL), reviewed like any other.
 * - Notifications tell the next person to act: Authors when drafts arrive, Policy Authorities when something is
 *   submitted, a proposer when an authority asks a question.
 */
import { randomUUID } from 'node:crypto';
import { fields, identifier, actorEmail, text, InputError } from '../workflow-input.mjs';
import { decisionMessage, submitMessage } from './notification-text.mjs';

const REVIEWING = ['AWAITING_REVIEW', 'IN_REVIEW'];
const DECISIONS = ['ACCEPT', 'REJECT', 'REQUEST_CLARIFICATION'];
const ACTIONS = ['SUBMIT', 'WITHDRAW', ...DECISIONS];

export function createReview({ db, access, canRead, iso, event }) {
    async function deliver(c, applicationId, users, kind, ref, message) {
        for (const user of users)
            await c.query('INSERT INTO notifications (id, user_id, application_id, kind, ref, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
                [randomUUID(), user.id, applicationId, kind, ref, message.slice(0, 500), iso()]);
    }

    const peopleWithRole = async (c, applicationId, role) => (await c.query(`SELECT u.id, u.email FROM application_roles r JOIN workspace_users u ON u.id = r.user_id
        WHERE r.application_id = $1 AND r.role = $2 AND u.status = 'ACTIVE'`, [applicationId, role])).rows;

    /** One notification per person holding `role` on the application (or the account `email`), except the actor. */
    async function notify(c, applicationId, { role, email }, kind, ref, message, actor) {
        const users = role
            ? await peopleWithRole(c, applicationId, role)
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

    const SPECULATION_STEPS = ['agent.speculator', 'agent.speculation_critic'];

    /**
     * Whether the agents' speculation was validated, from records only (spec/obligation-workflow/SPEC-speculated-obligations.md):
     *   DONE                    the save was recorded (the SPECULATION_SAVED event, written with the ideas in one transaction)
     *   OFF                     every speculation step was skipped (switched off, or nothing to speculate on); `reason` is its code
     *   FAILED                  a speculation step ran but nothing was saved: failed, or its save did; `reason` is the step's code (NOT_SAVED if none)
     *   NOT_IN_THIS_EVALUATION  no speculation step at all: an evaluation from before this module, or a run that never reached them
     * Anything but DONE shows no idea: an idea nobody validated must never reach a person as if it had been.
     */
    async function speculationState(c, evaluationId) {
        if ((await c.query("SELECT 1 FROM evaluation_events WHERE evaluation_id = $1 AND kind = 'SPECULATION_SAVED' LIMIT 1", [evaluationId])).rows.length)
            return { state: 'DONE', reason: null };
        const steps = (await c.query(`SELECT DISTINCT ON (step_key) step_key, status, failure_code FROM evaluation_steps WHERE evaluation_id = $1 AND step_key = ANY($2)
            ORDER BY step_key, attempt DESC`, [evaluationId, SPECULATION_STEPS])).rows;
        if (!steps.length) return { state: 'NOT_IN_THIS_EVALUATION', reason: null };
        if (steps.every(s => s.status === 'SKIPPED')) return { state: 'OFF', reason: steps[0].failure_code ?? null };
        return { state: 'FAILED', reason: steps.find(s => !['DONE', 'SKIPPED'].includes(s.status))?.failure_code ?? 'NOT_SAVED' };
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

    async function view(c, evaluation, roles) {
        const obligations = (await c.query(`SELECT o.id, o.version, o.statement, o.criticality, o.source_reference, w.source_version, w.revision_id, w.review_state,
            w.proposed_by, w.last_edited_by, d.title, d.category, d.suggested_severity, d.verification_intent, d.acceptance_criteria, d.affected_components,
            d.affected_apis, d.origin, sp.id AS sp_id, sp.proposer_reasoning AS sp_reasoning, sp.critic_reason AS sp_reason, sp.critic_concern AS sp_concern,
            sp.critic_checked AS sp_checked, sp.to_confirm AS sp_confirm, sp.note AS sp_note, sp.decided_by AS sp_by, sp.decided_at AS sp_at
            FROM obligation_details d JOIN obligations o ON o.id = d.obligation_id JOIN obligation_workflow w ON w.obligation_id = o.id
            LEFT JOIN speculated_obligations sp ON sp.obligation_id = o.id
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
                facts: byFact, lastAction: last ? { action: last.action, actor: last.actor, rationale: last.rationale, at: last.created_at } : null,
                // What the Author submitted and why, read from the immutable speculation row, never from the obligation's own text.
                speculation: o.sp_id ? { id: o.sp_id, proposerReasoning: o.sp_reasoning, criticReason: o.sp_reason, criticConcern: o.sp_concern, criticChecked: o.sp_checked,
                    toConfirm: o.sp_confirm, note: o.sp_note, submittedBy: o.sp_by, submittedAt: o.sp_at } : null };
        });
        const decided = items.every(i => ['ACCEPTED', 'REJECTED'].includes(i.reviewState));
        const speculation = await speculationState(c, evaluation.id);
        return {
            evaluation: { id: evaluation.id, applicationId: evaluation.application_id, changeId: evaluation.change_id, changeTitle: change?.title ?? '',
                pullNumber: Number(evaluation.pull_number), headSha: evaluation.head_sha, status: evaluation.status, prUrl: evaluation.pr_url },
            myRoles: roles, obligations: items, flags: flags.map(f => ({ kind: f.kind, detail: f.detail, raisedBy: f.raised_by, candidate: f.candidate })),
            dropped: dropped.map(d => ({ title: d.title, reason: d.drop_reason })),
            speculation, speculations: speculation.state === 'DONE' ? await speculations(c, evaluation.id) : [],
            counts: Object.fromEntries(['DRAFT', 'IN_REVIEW', 'CLARIFICATION_REQUIRED', 'ACCEPTED', 'REJECTED'].map(s => [s, items.filter(i => i.reviewState === s).length])),
            canFreeze: REVIEWING.includes(evaluation.status) && items.length > 0 && decided && roles.includes('POLICY_AUTHORITY'),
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
                return view(c, evaluation, roles);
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
            const before = (await db.transaction(c => c.query('SELECT review_state, proposed_by FROM obligation_workflow WHERE obligation_id = $1', [oid]), true)).rows[0];
            // A decision or a withdrawal and its notice are saved together: the notice is written inside the same transaction.
            const within = ACTION_KIND[action] ? (c, done) => notifyAction(c, evaluation, done) : undefined;
            const result = await transition(oid, { action, version: input.version, revisionId: evaluation.revision_id, rationale: input.rationale ?? '',
                ...(input.criticality !== undefined ? { criticality: input.criticality } : {}) }, session, within ? { within } : undefined);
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
            const [created] = await addGeneratedObligations(evaluation.change_id, evaluation.revision_id, [{ statement, sourceReference: `qivvera-evaluation:${evaluation.id}`,
                sourceVersion: evaluation.head_sha, generator: `added by ${email}`, manual: true }], email, { within: async (c, [obligation]) => {
                const current = await evaluationRow(c, evaluation.id, true);
                if (!REVIEWING.includes(current.status)) throw new InputError('EVALUATION_NOT_IN_REVIEW', 'Obligations can be added while the evaluation is in review.', 409);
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
