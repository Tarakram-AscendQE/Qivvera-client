/**
 * A test and its obligation disagree (D30, spec/verification-workflow/SPEC-disposition.md): an Author answers the question about them, and
 * after a test failed at its check can have it compared with its obligation.
 *
 * - The analyst finds a disagreement and code checks both texts; nobody can report one. One Author's answer is enough, because without a
 *   checked disagreement nothing can be set aside, and an answer alone never makes a change READY.
 * - An answer can be changed: each is kept, and the newest counts. The Author sends how many answers their page showed, so two people
 *   cannot overwrite each other unseen, and a repeated request is recognised.
 * - What an answer changes in a plan is in plan-rules.mjs, and in a result in result-rules.mjs. Both are written with the answer, or none is.
 * - A comparison is asked for one open failure of the newest result, with the AI confirmation. The agents service gets the obligation, the
 *   words of its policies and where the test is at the commit it ran at; it is not told that the test failed. A finished comparison is final
 *   for that obligation, test and commit: otherwise somebody could ask until the wished answer comes.
 * - Save and fail are what the agents service posts back (P-32), once. A comparison RUNNING for more than 15 minutes has timed out.
 */
import { randomUUID } from 'node:crypto';
import { fields, identifier, actorEmail, InputError } from '../workflow-input.mjs';
import { oneOf, string, matching } from './agents-store.mjs';
import { tenantSlug } from './indexing.mjs';
import { integrationOf, intactBody, modelOf, obligationsToCheck } from './coverage.mjs';
import { checksOf, checkTimedOut, conflictsOf, keepConflicts, linkedPolicies } from './conflict-store.mjs';
import { conflictFoundMessage } from './notification-text.mjs';

const MAX_REASON = 500;
const REQUEST_KEY = /^[A-Za-z0-9_-]{8,80}$/;
const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
/** Codes the server writes itself; the agents service may not claim them. */
const SERVER_CODES = ['AGENTS_UNAVAILABLE', 'CHECK_TIMED_OUT'];
const TIMED_OUT = 'The agents service gave no answer for 15 minutes, so the comparison ended. Ask again.';
const invalid = message => new InputError('INVALID_FIELD', message, 400);
const conflict = (code, message) => new InputError(code, message, 409);

function answerInput(input) {
    fields(input ?? {}, ['answer', 'checks', 'reason', 'after']);
    const answer = oneOf(input?.answer, 'answer', ['TEST_WRONG', 'OBLIGATION_WRONG', 'NO_CONFLICT']), checks = input.checks ?? null, reason = input.reason ?? '';
    if (checks !== null && (answer !== 'NO_CONFLICT' || !['ALL', 'PART'].includes(checks))) throw invalid('checks: ALL of the obligation or PART of it, and only when they do not disagree.');
    if (typeof reason !== 'string' || reason.trim().length > MAX_REASON) throw invalid(`reason: at most ${MAX_REASON} characters.`);
    if (!Number.isSafeInteger(input.after) || input.after < 0) throw invalid('after: how many answers the page showed.');
    return { answer, checks, reason: reason.trim(), after: input.after };
}

function askInput(input) {
    fields(input ?? {}, ['requestKey', 'obligationId', 'runId', 'path', 'line', 'aiConfirmed']);
    if (typeof input?.requestKey !== 'string' || !REQUEST_KEY.test(input.requestKey)) throw invalid('requestKey: 8–80 letters, digits, - or _.');
    for (const name of ['obligationId', 'runId', 'path']) if (typeof input[name] !== 'string' || !input[name] || input[name].length > 500) throw invalid(`${name}: of the failure the page showed.`);
    if (!Number.isSafeInteger(input.line) || input.line < 1) throw invalid('line: where the test starts.');
    if (input.aiConfirmed !== true) throw invalid('aiConfirmed: true. The comparison is made by the AI model, so an Author confirms sending it the obligation and the test.');
    return input;
}

/** What a comparison needs, or why none can be asked for. `repository`: the one the tests ran in. */
export async function askable(c, { set, repository, agents }) {
    const automation = await integrationOf(c, set.application_id, 'GITHUB_AUTOMATION'), openrouter = await integrationOf(c, set.application_id, 'OPENROUTER');
    let model = null;
    try { model = modelOf(JSON.parse(set.body)); } catch { /* a damaged set has no model to name */ }
    const problem = !openrouter || !model ? conflict('OPENROUTER_NOT_CONFIGURED', 'This application has no AI model to compare the test with.')
        : !agents ? new InputError('AGENTS_NOT_CONFIGURED', 'This deployment has no agents service, so the test cannot be compared.', 503)
        : automation?.config.repository !== repository ? conflict('AUTOMATION_CHANGED', 'The application has another automation repository now than the one this test ran in, so the test cannot be read.') : null;
    return { problem, model, automation, openrouter };
}

export function createTestConflicts({ db, database, sealer, agents, access, iso, notify, keyMissing, plans, results, tellPull }) {
    const checkRow = async (c, id) => (await c.query('SELECT * FROM test_conflict_checks WHERE id = $1 FOR UPDATE', [id])).rows[0];
    const checkById = (setId, id) => db.transaction(async c => (await checksOf(c, setId)).find(k => k.id === id), true);
    const fail = (c, id, code, message) => c.query("UPDATE test_conflict_checks SET status = 'FAILED', failure_code = $2, failure_message = $3, finished_at = $4 WHERE id = $1 AND status = 'RUNNING'",
        [id, code, message.slice(0, 500), iso()]);
    /** The policy check behind a result: what it calls the obligation's policies. */
    const roundOf = async (c, resultId) => (await c.query(`SELECT p.mapping_round_id FROM verification_results v JOIN verification_runs r ON r.id = v.run_id
        JOIN verification_plans p ON p.id = r.plan_id WHERE v.id = $1`, [resultId])).rows[0].mapping_round_id;

    function served(input, allowed) {
        fields(input ?? {}, ['tenant', ...allowed]);
        if (input?.tenant !== tenantSlug(database)) throw conflict('TENANT_MISMATCH', 'This server does not serve that tenant.');
        return input;
    }
    /** Runs `work` on a RUNNING comparison under its row lock. A timed-out one is ended first, and the late answer refused. */
    async function onRunning(checkId, work) {
        const id = identifier(checkId, 'Comparison');
        const outcome = await db.transaction(async c => {
            const check = await checkRow(c, id);
            if (!check) throw new InputError('CHECK_NOT_FOUND', 'Comparison not found.', 404);
            if (check.status !== 'RUNNING') throw conflict('CHECK_NOT_RUNNING', 'This comparison has ended; its answer was already recorded.');
            if (checkTimedOut(check)) { await fail(c, id, 'CHECK_TIMED_OUT', TIMED_OUT); return { timedOut: true }; }
            return { result: await work(c, check) };
        });
        if (outcome.timedOut) throw conflict('CHECK_TIMED_OUT', 'This comparison had no answer for 15 minutes and has ended; its answer is refused.');
        return outcome.result;
    }

    return {
        async answer(conflictId, input, session) {
            const email = actorEmail(session), id = identifier(conflictId, 'Question');
            const { setId, resultId, ...said } = await db.transaction(async c => {
                const row = (await c.query('SELECT frozen_set_id FROM test_conflicts WHERE id = $1', [id])).rows[0];
                if (!row) throw new InputError('CONFLICT_NOT_FOUND', 'Question not found.', 404);
                const set = await plans.frozenSet(c, row.frozen_set_id);
                await access(c, set.application_id, email, 'AUTHOR', 'answer a question about a test');
                const wanted = answerInput(input);
                await plans.lock(c, set.id);
                const read = async () => (await conflictsOf(c, set.id)).find(q => q.id === id), question = await read(), last = question.answers.at(-1);
                if (wanted.answer === 'NO_CONFLICT' && !wanted.checks && !question.afterFailure) throw invalid('checks: say whether the test checks ALL of the obligation or PART of it.');
                if (last && last.number === wanted.after + 1 && last.by === email && ['answer', 'checks', 'reason'].every(name => last[name] === wanted[name])) return { replayed: true, conflict: question };
                if (question.answers.length !== wanted.after) throw conflict('CONFLICT_ANSWERED', 'Somebody answered this question since the page was loaded. Reload the page.');
                await c.query('INSERT INTO test_conflict_answers (conflict_id, number, answer, checks, reason, answered_by, answered_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
                    [id, wanted.after + 1, wanted.answer, wanted.checks, wanted.reason, email, iso()]);
                await plans.follow(c, set, email);
                return { replayed: false, conflict: await read(), setId: set.id, resultId: await results.follow(c, { set, email }) };
            });
            return { ...said, notice: resultId ? await tellPull({ setId, resultId }) : null };
        },

        /** An Author has one failed test compared with its obligation. Stored first, then the agents service is asked once. */
        async ask(resultId, input, session) {
            const email = actorEmail(session), id = identifier(resultId, 'Verification result');
            const prepared = await db.transaction(async c => {
                const set = await plans.frozenSet(c, (await results.rowOf(c, id)).frozen_set_id);
                await access(c, set.application_id, email, 'AUTHOR', 'ask about a failed test');
                const wanted = askInput(input);
                await plans.lock(c, set.id);
                const again = (await c.query('SELECT id, asked_by FROM test_conflict_checks WHERE frozen_set_id = $1 AND request_key = $2', [set.id, wanted.requestKey])).rows[0];
                if (again && again.asked_by !== email) throw conflict('REQUEST_KEY_REUSED', 'This request key was already used by someone else. Reload the page.');
                if (again) return { setId: set.id, replay: again.id };
                const { id: newest, body } = await results.newest(c, set.id);
                if (newest !== id) throw conflict('RESULT_CHANGED', 'There is a newer result than the page showed. Reload the page.');
                if (!body) throw conflict('RESULT_INTEGRITY_FAILED', 'The stored result no longer matches its digest, so nothing can be asked about it.');
                const failure = body.items.find(i => i.obligationId === wanted.obligationId)?.failures
                    .find(f => f.runId === wanted.runId && f.path === wanted.path && f.line === wanted.line && !f.conflictId);
                if (!failure) throw conflict('NOT_AN_OPEN_FAILURE', 'This result shows no such failure that still counts. Reload the page.');
                const here = k => k.obligationId === wanted.obligationId && k.automationCommit === failure.automationCommit && k.path === failure.path && (k.line ?? k.startLine) === failure.line;
                if ((await conflictsOf(c, set.id)).some(here)) throw conflict('CONFLICT_KNOWN', 'There is already a question about this test and this obligation. Answer that one.');
                const earlier = (await checksOf(c, set.id)).find(k => here(k) && k.status !== 'FAILED');
                if (earlier?.status === 'DONE') throw conflict('CONFLICT_CHECK_DONE', 'This test was already compared with this obligation, and they do not disagree. That answer is final for this commit.');
                if (earlier && !earlier.timedOut) throw conflict('CONFLICT_CHECK_RUNNING', 'This test is already being compared with this obligation.');
                const { problem, model, automation, openrouter } = await askable(c, { set, repository: body.run.automationRepository, agents });
                if (problem) throw problem;
                if (!sealer) throw keyMissing();
                const linked = await linkedPolicies(c, await roundOf(c, id)), obligation = obligationsToCheck(intactBody(set), linked).find(o => o.id === wanted.obligationId);
                if (earlier) await fail(c, earlier.id, 'CHECK_TIMED_OUT', TIMED_OUT);
                const at = iso(), checkId = randomUUID(), consentId = randomUUID();
                await c.query(`INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at)
                    VALUES ($1, $2, 'AGENTS', 'openrouter', $3, $4, $5)`, [consentId, set.application_id, model, email, at]);
                await c.query(`INSERT INTO test_conflict_checks (id, frozen_set_id, obligation_id, result_id, run_id, automation_commit, test_path, test_line, test_title, status,
                    request_key, ai_consent_id, asked_by, asked_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'RUNNING', $10, $11, $12, $13)`,
                [checkId, set.id, obligation.id, id, failure.runId, failure.automationCommit, failure.path, failure.line, failure.title, wanted.requestKey, consentId, email, at]);
                return { setId: set.id, checkId, request: { tenant: tenantSlug(database), applicationId: set.application_id, checkId,
                    automation: { repository: automation.config.repository, commit: failure.automationCommit }, model, obligation,
                    test: { path: failure.path, line: failure.line, title: failure.title },
                    secrets: { githubAutomation: sealer.open(automation.sealed, set.application_id, 'GITHUB_AUTOMATION'), openrouterApiKey: sealer.open(openrouter.sealed, set.application_id, 'OPENROUTER') } } };
            });
            if (prepared.replay) return { replayed: true, check: await checkById(prepared.setId, prepared.replay) };
            try { await agents.requestConflictCheck(prepared.checkId, prepared.request); }
            catch (error) {
                await db.transaction(c => fail(c, prepared.checkId, 'AGENTS_UNAVAILABLE', error instanceof InputError ? error.message : 'The agents service could not be reached.'));
            }
            return { replayed: false, check: await checkById(prepared.setId, prepared.checkId) };
        },

        /** The analyst's answer: a disagreement with both texts, or null when there is none. */
        async save(checkId, input) {
            served(input, ['model', 'conflict']);
            const said = input.conflict;
            if (said !== null) {
                fields(said, ['quote', 'obligationQuote', 'reason']);
                for (const name of ['quote', 'obligationQuote', 'reason']) string(said[name], `conflict.${name}`, 500);
            }
            return onRunning(checkId, async (c, check) => {
                const { model } = (await c.query('SELECT model FROM ai_processing_consents WHERE id = $1', [check.ai_consent_id])).rows[0];
                if (input.model !== model) throw conflict('MODEL_NOT_CONFIRMED', 'The Author did not confirm sending this test to that model.');
                const set = await plans.frozenSet(c, check.frozen_set_id), at = iso();
                const added = said === null ? 0 : await keepConflicts(c, [{ ...said, obligationId: check.obligation_id, path: check.test_path, startLine: Number(check.test_line), title: check.test_title }],
                    { set: set.id, body: intactBody(set), roundId: await roundOf(c, check.result_id), conflictCheckId: check.id, automationCommit: check.automation_commit, model, at });
                await c.query("UPDATE test_conflict_checks SET status = 'DONE', found = $2, finished_at = $3 WHERE id = $1", [check.id, said !== null, at]);
                if (added) await notify(c, set.application_id, { role: 'AUTHOR' }, 'CONFLICT_FOUND', set.id, conflictFoundMessage({ pull: Number(set.pull_number), conflicts: added }), null);
                return { status: 'DONE', found: said !== null };
            });
        },

        async fail(checkId, input) {
            served(input, ['code', 'message']);
            const code = matching(input.code, 'code', CODE), message = string(input.message, 'message', 500);
            if (SERVER_CODES.includes(code)) throw invalid(`code: ${code} is written by the server only.`);
            return onRunning(checkId, async (c, check) => { await fail(c, check.id, code, message); return { status: 'FAILED', failureCode: code }; });
        },
    };
}
