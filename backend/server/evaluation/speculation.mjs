/**
 * What an Author does with the ideas the agents speculated (spec/obligation-workflow/SPEC-speculated-obligations.md): dismiss
 * one with a reason, or submit it to the Policy Authority. An idea is a saved, validated record, never an obligation, until an
 * Author submits it. Application roles are checked here first (as the rest of the review does); the evaluation is locked and
 * then the idea, so two Authors acting at the same moment give one decision and the second gets SPECULATION_NOT_PROPOSED.
 */
import { fields, identifier, actorEmail, text, InputError } from '../workflow-input.mjs';
import { submitMessage } from './notification-text.mjs';
import { requireActive } from './generations.mjs';

const REVIEWING = ['AWAITING_REVIEW', 'IN_REVIEW'];

export function createSpeculation({ db, access, iso, event, notify }) {
    /** What an Author writes with a decision (a reason to dismiss, a note to submit): 10 to 2000 characters once trimmed. */
    function explained(value, name) {
        const given = text(value, name, 2000);
        if (given.length < 10) throw new InputError('INVALID_FIELD', `${name} must contain 10–2000 readable characters.`);
        return given;
    }

    /** The evaluation, after the person is shown to be an Author of its application. `lock`: hold it until the transaction ends. */
    async function authorOf(c, evaluationId, email, session, what, lock = true) {
        const evaluation = (await c.query(`SELECT * FROM evaluations WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [identifier(evaluationId, 'Evaluation')])).rows[0];
        if (!evaluation) throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
        await access(c, evaluation.application_id, email, 'AUTHOR', what);
        if (!session.roles?.includes('AUTHOR')) throw new InputError('FORBIDDEN', `Only a workspace Author can ${what}.`, 403);
        return evaluation;
    }

    /** The idea that belongs to this evaluation and is still waiting for an Author, held until the transaction ends when `lock`. */
    async function proposedIdea(c, evaluation, speculationId, lock = true) {
        if (!REVIEWING.includes(evaluation.status))
            throw new InputError('EVALUATION_NOT_IN_REVIEW', `This evaluation is ${evaluation.status.toLowerCase().replace('_', ' ')}, not in review.`, 409);
        requireActive(evaluation);
        const row = (await c.query(`SELECT * FROM speculated_obligations WHERE id = $1 AND evaluation_id = $2${lock ? ' FOR UPDATE' : ''}`, [speculationId, evaluation.id])).rows[0];
        if (!row) throw new InputError('SPECULATION_NOT_FOUND', 'This idea is not part of this evaluation.', 404);
        if (row.status !== 'PROPOSED') throw new InputError('SPECULATION_NOT_PROPOSED', 'This idea was already submitted, dismissed or dropped.', 409);
        return row;
    }

    return {
        /** Dismiss a proposed idea with a reason: records who and why. Creates no obligation and tells nobody. */
        async dismiss(evaluationId, speculationId, input, session) {
            const email = actorEmail(session), sid = identifier(speculationId, 'Idea');
            await db.transaction(async c => {
                const evaluation = await authorOf(c, evaluationId, email, session, 'dismiss ideas');
                fields(input ?? {}, ['reason']);
                const why = explained(input.reason, 'Reason');
                const idea = await proposedIdea(c, evaluation, sid);
                await c.query("UPDATE speculated_obligations SET status = 'DISMISSED', decided_by = $1, decided_at = $2, note = $3 WHERE id = $4", [email, iso(), why, idea.id]);
                await event(c, evaluation.id, 'SPECULATION_DISMISSED', `Speculated idea "${idea.title}" dismissed by ${email}.`);
            });
            return { ok: true };
        },

        /**
         * Submit a proposed idea to the Policy Authority, in one transaction (the repository's, so the obligation and everything
         * else written here are saved together or not at all). The Author is the proposer, so the independent-review rule keeps
         * them from deciding on it. Text, severity and the Critic's words come from the saved idea, never from this request; the
         * criticality is the neutral MEDIUM; no fact, quote or citation is made up for it. `repository` is the workflow repository's
         * addGeneratedObligations and transitionObligationIn.
         */
        async submit(evaluationId, speculationId, input, session, { addGeneratedObligations, transitionObligationIn }) {
            const email = actorEmail(session), sid = identifier(speculationId, 'Idea');
            // Refuse before any work, in the order the routes always do: who, what was sent, the evaluation's state, the idea.
            const { seen, proposed, note } = await db.transaction(async c => {
                const evaluation = await authorOf(c, evaluationId, email, session, 'submit ideas', false);
                fields(input ?? {}, ['note']);
                const written = explained(input.note, 'Note');
                return { seen: evaluation, proposed: await proposedIdea(c, evaluation, sid, false), note: written };
            }, true);
            let outcome;
            await addGeneratedObligations(seen.change_id, seen.revision_id, [{ statement: proposed.statement, sourceReference: `qivvera-speculation:${sid}`,
                sourceVersion: seen.head_sha, generator: `speculated by an agent, submitted by ${email}` }], email, {
                within: async (c, [obligation]) => {
                    // Under the locks, the checks are made again: a second Author, a cancel or a dismissal may have come in since.
                    const evaluation = (await c.query('SELECT * FROM evaluations WHERE id = $1 FOR UPDATE', [seen.id])).rows[0];
                    const idea = await proposedIdea(c, evaluation, sid);
                    await c.query(`INSERT INTO obligation_details (obligation_id, evaluation_id, title, category, suggested_severity, verification_intent, acceptance_criteria,
                        affected_components, affected_apis, origin, candidate_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'SPECULATED', NULL, $10)`,
                        [obligation.id, evaluation.id, idea.title, idea.category, idea.suggested_severity, idea.verification_intent, idea.acceptance_criteria,
                            idea.affected_components, idea.affected_apis, iso()]);
                    await transitionObligationIn(c, obligation.id, { action: 'SUBMIT', version: Number(obligation.version), revisionId: evaluation.revision_id, rationale: note }, session);
                    const status = evaluation.status === 'AWAITING_REVIEW' ? 'IN_REVIEW' : evaluation.status;
                    if (status !== evaluation.status) await c.query('UPDATE evaluations SET status = $1, updated_at = $2 WHERE id = $3', [status, iso(), evaluation.id]);
                    await c.query("UPDATE speculated_obligations SET status = 'SUBMITTED', obligation_id = $1, decided_by = $2, decided_at = $3, note = $4 WHERE id = $5",
                        [obligation.id, email, iso(), note, idea.id]);
                    await event(c, evaluation.id, 'SPECULATION_SUBMITTED', `Speculated idea "${idea.title}" submitted for review by ${email}.`);
                    await notify(c, evaluation.application_id, { role: 'POLICY_AUTHORITY' }, 'REVIEW_WAITING', evaluation.id,
                        submitMessage({ title: idea.title, origin: 'SPECULATED', actor: email }), email);
                    outcome = { obligationId: obligation.id, evaluationStatus: status };
                },
            });
            return outcome;
        },
    };
}
