/**
 * The execution worker's one round in one tenant (spec/verification-workflow/SPEC-execution-worker.md): take a waiting run, run its tests in
 * containers, store what they reported. Called inside the tenant's context; which tenant is never read from a run.
 *
 * While it works it renews its lease and records the stage and the log. It stops when an Author cancelled the run, when the lease is lost,
 * when the run takes too long, or when the worker itself is told to stop. A run is never started a second time here.
 */
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { RunProblem, RunStopped } from './commands.mjs';
import { createContainers } from './containers.mjs';
import { createRunLog } from './run-log.mjs';
import { runTests } from './run-tests.mjs';

const MINUTE = 60_000;
/** After this long without an answer from the database, the lease is over: somebody else may already have ended the run. */
const LEASE_MS = 2 * MINUTE;
const WHY = {
    CANCELLED: 'It was cancelled before it had results.',
    TOO_LONG: 'The whole run took longer than 30 minutes, so it was stopped.',
    STOPPING: 'The execution worker was stopped before the tests had ended, so nothing was saved. Run the tests again.',
};
/** The database could not be reached. Anything else it says is an answer. */
const unreachable = error => /^(08|57P|53)/.test(error?.code ?? '') || ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'].includes(error?.code)
    || /connection (terminated|timeout)|timeout exceeded when trying to connect/i.test(error?.message ?? '');

/**
 * Returns { worked: false }, or { worked: true, runId, status }: COMPLETED (or FAILED, when the results were not accepted), NO_RESULTS when the run
 * ended with a reason instead, or LEASE_LOST when nothing could be stored.
 * `folder` is the worker's own. `stopping` aborts when the worker has to stop.
 */
export async function workOnce({ queue, workerId, folder, repositories, stopping, run = runTests, containersFor = createContainers, beatMs = 10_000, limitMs = 30 * MINUTE, report = () => {} }) {
    const claimed = await queue.claim(workerId);
    if (!claimed) return { worked: false };
    if (claimed.ended) return { worked: true, runId: claimed.ended, status: 'NO_RESULTS' };
    const { lease, job } = claimed, { runId } = job, log = createRunLog(), stop = new AbortController(), ended = new AbortController();
    let step = null, why = null, last = Date.now();
    const halt = reason => { why ??= reason; stop.abort(); };
    const onStopping = () => halt('STOPPING');
    if (stopping?.aborted) onStopping(); else stopping?.addEventListener('abort', onStopping, { once: true });
    const limit = setTimeout(halt, limitMs, 'TOO_LONG');

    async function beat() {
        try {
            const held = await queue.renew({ runId, lease, step, log: log.text() });
            last = Date.now();
            if (!held) halt('LEASE_LOST');
            else if (held.cancelled) halt('CANCELLED');
        } catch (error) {
            if (!unreachable(error)) throw error;
            if (Date.now() - last > LEASE_MS) halt('LEASE_LOST');
        }
    }
    /** One at a time, so an older stage never replaces a newer one. */
    let beating = Promise.resolve();
    const nextBeat = () => (beating = beating.then(beat).catch(error => { report('RENEW_FAILED', error); halt('LEASE_LOST'); }));
    const beats = (async () => { while (!ended.signal.aborted) { await sleep(beatMs, undefined, { signal: ended.signal }).catch(() => {}); if (!ended.signal.aborted) await nextBeat(); } })();

    /** Storing is asked again only while the database cannot be reached: without the lease nothing is ever stored twice. */
    async function store(work) {
        for (;;) {
            try { return await work(); }
            catch (error) {
                if (!unreachable(error) || Date.now() - last > LEASE_MS) throw error;
                await sleep(Math.min(beatMs, 5000));
            }
        }
    }
    const fail = message => store(() => queue.fail({ runId, lease, message, log: log.text() })).then(saved => ({ worked: true, runId, status: saved ? 'NO_RESULTS' : 'LEASE_LOST' }));

    try {
        let done;
        try {
            stop.signal.throwIfAborted();
            done = await run(job, { repositories, containers: containersFor({ workerId, runId, signal: stop.signal }), folder: join(folder, 'runs', runId), signal: stop.signal,
                log: text => log.add(text), report: name => { step = name; return nextBeat(); } });
        } catch (error) {
            if (why === 'LEASE_LOST') return { worked: true, runId, status: 'LEASE_LOST' };
            if (why || error instanceof RunStopped) return await fail(WHY[why] ?? WHY.STOPPING);
            if (error instanceof RunProblem) { if (error.log) log.add(`\n${error.log}`); return await fail(error.message); }
            report('RUN_BROKE', error);
            return await fail('Something went wrong in the execution worker, so the tests could not run. Its own log shows what.');
        }
        try {
            const saved = await store(() => queue.finish({ runId, lease, facts: done.facts, images: done.images, log: log.text() }));
            if (saved?.notice) report('PULL_REQUEST_NOT_TOLD', new Error(saved.notice));
            return { worked: true, runId, status: saved?.status ?? 'LEASE_LOST' };
        } catch (error) {
            if (unreachable(error)) throw error;
            report('RESULTS_NOT_STORED', error);
            return await fail('The tests ended, but their results could not be stored.');
        }
    } finally {
        ended.abort();
        clearTimeout(limit);
        stopping?.removeEventListener('abort', onStopping);
        await beats;
    }
}
