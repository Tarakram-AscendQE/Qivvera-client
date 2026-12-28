/**
 * A test and its obligation disagree (D30, spec/verification-workflow/SPEC-disposition.md): an Author answers the question about them.
 *
 * - The analyst finds a disagreement and code checks both texts; nobody can report one. One Author's answer is enough, because without a
 *   checked disagreement nothing can be set aside, and an answer alone never makes a change READY.
 * - An answer can be changed: each is kept, and the newest counts. The Author sends how many answers their page showed, so two people
 *   cannot overwrite each other unseen, and a repeated request is recognised.
 * - What an answer changes in a plan is in plan-rules.mjs, and in a result in result-rules.mjs.
 */
import { fields, identifier, actorEmail, InputError } from '../workflow-input.mjs';
import { oneOf } from './agents-store.mjs';
import { conflictsOf } from './conflict-store.mjs';

const MAX_REASON = 500;
const invalid = message => new InputError('INVALID_FIELD', message, 400);

function answerInput(input) {
    fields(input ?? {}, ['answer', 'checks', 'reason', 'after']);
    const answer = oneOf(input?.answer, 'answer', ['TEST_WRONG', 'OBLIGATION_WRONG', 'NO_CONFLICT']), checks = input.checks ?? null, reason = input.reason ?? '';
    if (checks !== null && (answer !== 'NO_CONFLICT' || !['ALL', 'PART'].includes(checks))) throw invalid('checks: ALL of the obligation or PART of it, and only when they do not disagree.');
    if (typeof reason !== 'string' || reason.trim().length > MAX_REASON) throw invalid(`reason: at most ${MAX_REASON} characters.`);
    if (!Number.isSafeInteger(input.after) || input.after < 0) throw invalid('after: how many answers the page showed.');
    return { answer, checks, reason: reason.trim(), after: input.after };
}

export function createTestConflicts({ db, access, iso, plans }) {
    return {
        async answer(conflictId, input, session) {
            const email = actorEmail(session), id = identifier(conflictId, 'Question');
            return db.transaction(async c => {
                const row = (await c.query('SELECT frozen_set_id FROM test_conflicts WHERE id = $1', [id])).rows[0];
                if (!row) throw new InputError('CONFLICT_NOT_FOUND', 'Question not found.', 404);
                const set = await plans.frozenSet(c, row.frozen_set_id);
                await access(c, set.application_id, email, 'AUTHOR', 'answer a question about a test');
                const wanted = answerInput(input);
                await plans.lock(c, set.id);
                const read = async () => (await conflictsOf(c, set.id)).find(q => q.id === id), question = await read(), last = question.answers.at(-1);
                if (wanted.answer === 'NO_CONFLICT' && !wanted.checks && !question.afterFailure) throw invalid('checks: say whether the test checks ALL of the obligation or PART of it.');
                if (last && last.number === wanted.after + 1 && last.by === email && ['answer', 'checks', 'reason'].every(name => last[name] === wanted[name])) return { replayed: true, conflict: question };
                if (question.answers.length !== wanted.after) throw new InputError('CONFLICT_ANSWERED', 'Somebody answered this question since the page was loaded. Reload the page.', 409);
                await c.query('INSERT INTO test_conflict_answers (conflict_id, number, answer, checks, reason, answered_by, answered_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
                    [id, wanted.after + 1, wanted.answer, wanted.checks, wanted.reason, email, iso()]);
                await plans.follow(c, set, email);
                return { replayed: false, conflict: await read() };
            });
        },
    };
}
