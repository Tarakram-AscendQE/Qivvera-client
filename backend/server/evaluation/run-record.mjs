/**
 * The record of a verification run, for everyone who may end one: a person's request (verification-runs.mjs) and the execution worker
 * (run-queue.mjs). Spec: spec/verification-workflow/SPEC-execution-worker.md.
 *
 * - A run ends once. Its evidence goes in with the end or not at all, and so does the result, which verification-results.mjs makes in the
 *   same transaction. A result that cannot be made never costs the evidence.
 * - A run that nobody holds any more is ended by whoever looks at it next. It would block its frozen set
 *   otherwise. It is never started again by itself.
 */
import { InputError } from '../workflow-input.mjs';
import { resultsOf } from './run-rules.mjs';
import { runEndedMessage } from './notification-text.mjs';

/** How long a run waits for a worker. */
const UNCLAIMED_MS = 30 * 60_000;

/** The database's clock: a lease is given on one computer and may be judged on another. */
export const clock = async c => new Date((await c.query('SELECT clock_timestamp() AS at')).rows[0].at).getTime();

/** How a run ends when nobody holds it any more; null while a worker does or may still take it. Nobody holds a run that GitHub Actions was to do. */
export function abandoned(row, at) {
    if (row.runner !== 'WORKER') return { status: 'FAILED', code: 'RUNNER_GONE', message: 'GitHub Actions no longer runs the tests. Run them again: Qivvera now runs them itself.' };
    if (at < (row.worker_id === null ? Date.parse(row.created_at) + UNCLAIMED_MS : Date.parse(row.lease_until))) return null;
    if (row.cancel_requested_by !== null) return { status: 'CANCELLED', code: 'RUN_CANCELLED', message: 'It was cancelled before it had results.' };
    return row.worker_id === null
        ? { status: 'TIMED_OUT', code: 'NO_WORKER', message: 'No execution worker took it within 30 minutes. Ask whoever runs Qivvera to start the worker, then run the tests again.' }
        : { status: 'FAILED', code: 'WORKER_STOPPED', message: 'The execution worker stopped before the tests had ended, so nothing was saved. Run the tests again.' };
}

/** The planned tests only: the environment check and suggested tests are not evidence for an obligation. */
export function countsOf(results) {
    const planned = results.tests.filter(t => t.planned), n = outcome => planned.filter(t => t.outcome === outcome).length;
    return { tests: planned.length, passed: n('PASSED'), failed: n('FAILED_AT_CHECK'), notReached: n('DID_NOT_REACH'), skipped: n('SKIPPED'), missing: n('MISSING') };
}

export function createRunRecord({ db, iso, notify, plans, results: verification, tellPull }) {
    async function runRow(c, id) {
        const row = (await c.query('SELECT * FROM verification_runs WHERE id = $1', [id])).rows[0];
        if (!row) throw new InputError('RUN_NOT_FOUND', 'Test run not found.', 404);
        return row;
    }

    /** The result of the run that just ended, or null. Whatever goes wrong here is undone alone: the run keeps its end and its evidence. */
    async function resultFor(c, set, row, email) {
        if (row.trial) return null;
        await c.query('SAVEPOINT verification_result');
        try {
            const id = await verification.make(c, { set, runId: row.id, email });
            await c.query('RELEASE SAVEPOINT verification_result');
            return id;
        } catch (error) {
            await c.query('ROLLBACK TO SAVEPOINT verification_result');
            console.error('VERIFICATION_RESULT_NOT_MADE', `run=${row.id}`, error?.code ?? error?.message ?? 'ERROR');
            return null;
        }
    }

    /**
     * Ends a run in the caller's transaction. `how` is given the locked row and the time, and answers how it ends:
     * { status, code, message, facts: { evidence, sha256, facts }, images, log }, or null to leave it as it is. The set's lock comes before
     * the run's row, as when a run starts. `email` is who is not told: they are looking at it.
     * Returns null when the run was not ended here; otherwise { tell }, what the pull request still has to be told, or null.
     */
    async function endIn(c, runId, how, email = null) {
        const { frozen_set_id: setId } = await runRow(c, runId);
        await plans.lock(c, setId);
        const row = (await c.query('SELECT * FROM verification_runs WHERE id = $1 FOR UPDATE', [runId])).rows[0];
        const end = row.finished_at === null ? how(row, await clock(c)) : null;
        if (!end) return null;
        const { status, code = null, message = null, facts = null, images, log } = end, at = iso();
        if (facts) await c.query('INSERT INTO verification_evidence (run_id, body, sha256, accepted_at) VALUES ($1, $2, $3, $4)', [runId, facts.evidence, facts.sha256, at]);
        // Only the worker's login may write these two.
        if (images !== undefined || log !== undefined) await c.query('UPDATE verification_runs SET images = $2, log = $3 WHERE id = $1', [runId, images ? JSON.stringify(images) : null, log ?? null]);
        // A run without results keeps the stage it had reached.
        await c.query(`UPDATE verification_runs SET status = $2, step = CASE WHEN $2::text = 'COMPLETED' THEN NULL ELSE step END, failure_code = $3, failure_message = $4,
            finished_at = $5 WHERE id = $1`, [runId, status, code, message, at]);
        const set = await plans.frozenSet(c, setId), results = facts ? resultsOf(facts.facts, JSON.parse(row.asked)) : null;
        const resultId = status === 'COMPLETED' ? await resultFor(c, set, row, email) : null;
        // The notice of a result takes the place of the notice that the run ended.
        if (resultId) return { tell: { setId, resultId } };
        await notify(c, set.application_id, { role: 'AUTHOR' }, 'RUN_ENDED', set.id, runEndedMessage({ pull: Number(set.pull_number), number: Number(row.number), trial: row.trial,
            ...(results?.counts ? countsOf(results) : {}), problem: message ?? results?.problem ?? null }), email);
        return { tell: status === 'COMPLETED' && !row.trial ? { setId, resultId: null } : null };
    }

    /** Ends a run in its own transaction, then tells the pull request. Only the one that ended the run tells it. */
    async function end(runId, how, email = null) {
        const ended = await db.transaction(c => endIn(c, runId, typeof how === 'function' ? how : () => how, email));
        return ended && { notice: ended.tell ? await tellPull(ended.tell) : null };
    }

    return {
        runRow, endIn, end,
        /** Ends the runs that nobody holds any more: of one frozen set, or of the whole tenant. The caller's transaction may not hold another set's lock. */
        async endAbandonedIn(c, setId, email = null) {
            const at = await clock(c);
            const rows = (await c.query("SELECT * FROM verification_runs WHERE finished_at IS NULL AND frozen_set_id = $1", [setId])).rows;
            for (const row of rows) if (abandoned(row, at)) await endIn(c, row.id, abandoned, email);
        },
        async endAbandoned() {
            const rows = await db.transaction(async c => {
                const at = await clock(c);
                return (await c.query("SELECT * FROM verification_runs WHERE finished_at IS NULL ORDER BY created_at, id")).rows.filter(row => abandoned(row, at));
            }, true);
            for (const row of rows) await end(row.id, abandoned);
            return rows.map(row => row.id);
        },
        /** What a completed run's tests did, from its stored text; null for any other run. */
        async resultsFor(c, row) {
            if (row.status !== 'COMPLETED') return null;
            const facts = await verification.facts(c, row.id);
            return facts ? resultsOf(facts, JSON.parse(row.asked)) : { counts: false, problem: 'The stored evidence of this run is damaged or missing, so none of it counts.', tests: [], errors: [] };
        },
    };
}
