/**
 * What an Author does with the ideas the agents speculated (spec/obligation-workflow/SPEC-speculated-obligations.md): dismiss
 * one with a reason, or submit it to the Policy Authority. An idea is a saved, validated record, never an obligation, until an
 * Author submits it. Application roles are checked here first (as the rest of the review does); the evaluation is locked and
 * then the idea, so two Authors acting at the same moment give one decision and the second gets SPECULATION_NOT_PROPOSED.
 */
import { fields, identifier, actorEmail, text, InputError } from '../workflow-input.mjs';

const REVIEWING = ['AWAITING_REVIEW', 'IN_REVIEW'];

export function createSpeculation({ db, access, iso, event }) {
    /** The reason an Author gives: 10 to 2000 characters once trimmed. */
    function reason(value) {
        const given = text(value, 'Reason', 2000);
        if (given.length < 10) throw new InputError('INVALID_FIELD', 'Reason must contain 10–2000 readable characters.');
        return given;
    }

    /** The evaluation (locked), after the person is shown to be an Author of its application. */
    async function authorOf(c, evaluationId, email, session, what) {
        const evaluation = (await c.query('SELECT * FROM evaluations WHERE id = $1 FOR UPDATE', [identifier(evaluationId, 'Evaluation')])).rows[0];
        if (!evaluation) throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
        await access(c, evaluation.application_id, email, 'AUTHOR', what);
        if (!session.roles?.includes('AUTHOR')) throw new InputError('FORBIDDEN', `Only a workspace Author can ${what}.`, 403);
        return evaluation;
    }

    /** The idea (locked) that belongs to this evaluation and is still waiting for an Author. */
    async function proposedIdea(c, evaluation, speculationId) {
        if (!REVIEWING.includes(evaluation.status))
            throw new InputError('EVALUATION_NOT_IN_REVIEW', `This evaluation is ${evaluation.status.toLowerCase().replace('_', ' ')}, not in review.`, 409);
        const row = (await c.query('SELECT * FROM speculated_obligations WHERE id = $1 AND evaluation_id = $2 FOR UPDATE', [speculationId, evaluation.id])).rows[0];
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
                const why = reason(input.reason);
                const idea = await proposedIdea(c, evaluation, sid);
                await c.query("UPDATE speculated_obligations SET status = 'DISMISSED', decided_by = $1, decided_at = $2, note = $3 WHERE id = $4", [email, iso(), why, idea.id]);
                await event(c, evaluation.id, 'SPECULATION_DISMISSED', `Speculated idea "${idea.title}" dismissed by ${email}.`);
            });
            return { ok: true };
        },
    };
}
