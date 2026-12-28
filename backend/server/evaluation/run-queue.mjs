/**
 * Waiting test runs, for the execution worker only (backend/scripts/execution-worker.mjs). No route leads here: whoever calls this may store
 * evidence. Spec: spec/verification-workflow/SPEC-execution-worker.md.
 *
 * - Every call works inside the current tenant and nowhere else.
 * - A run is claimed once, ever. The claim gives a lease: a secret that only this worker knows and that it renews while it works. Without
 *   a valid lease nothing is stored.
 * - Results that exist are stored, also when somebody cancelled in the meantime: a failure is never hidden.
 */
import { createHash, randomBytes } from 'node:crypto';
import { InputError } from '../workflow-input.mjs';
import { tenantSlug } from './indexing.mjs';
import { clock } from './run-record.mjs';
import { readFacts } from './run-rules.mjs';
import { stepsById } from './start-steps-store.mjs';

const LEASE_MS = 2 * 60_000;
/** Longer than any run may take: a worker that hangs but still renews cannot hold a frozen set for ever. */
const LONGEST_MS = 45 * 60_000;
const WORKER = /^[A-Za-z0-9-]{8,64}$/;
const hashOf = lease => createHash('sha256').update(String(lease)).digest('hex');
const iso = at => new Date(at).toISOString();

export function createRunQueue({ db, database, sealer, keyMissing, plans, record }) {
    /** Everything one run needs, with both tokens. Never stored or printed. */
    async function jobOf(row) {
        if (!sealer) throw keyMissing();
        const { set, repositories, steps } = await db.transaction(async c => {
            const frozen = await plans.frozenSet(c, row.frozen_set_id);
            return { set: frozen, repositories: await plans.repositories(c, frozen.application_id), steps: await stepsById(c, row.start_steps_id) };
        }, true);
        const token = integration => sealer.open(integration.sealed, set.application_id, integration.kind);
        const { development, automation } = repositories;
        return { runId: row.id, tenant: tenantSlug(database), applicationId: set.application_id, headSha: row.head_sha, automationCommit: row.automation_commit,
            tests: JSON.parse(row.asked).map(({ path, line }) => ({ path, line })), steps: steps.steps,
            development: { repository: development.config.repository, token: token(development) },
            automation: { repository: automation.config.repository, repositoryId: automation.config.repositoryId, branch: automation.config.defaultBranch, token: token(automation) } };
    }
    const held = (row, at, lease) => row.lease_hash === hashOf(lease) && at < Date.parse(row.lease_until);
    const cancelled = { status: 'CANCELLED', code: 'RUN_CANCELLED', message: 'It was cancelled before it had results.' };

    /** Ends a run without results. False when the lease was lost: somebody else ended it, or will. */
    const fail = async ({ runId, lease, message, code = 'RUN_FAILED', images, log }) => !!await record.end(runId, (row, at) => (held(row, at, lease)
        ? { ...(row.cancel_requested_by !== null ? cancelled : { status: 'FAILED', code, message: String(message).slice(0, 2000) }), images, log } : null));

    return {
        /**
         * Ends what nobody holds any more, then takes the tenant's oldest waiting run: { lease, job }, or null when there is none.
         * A run that cannot be prepared (for example because a token can no longer be read) is ended with the reason: { ended }.
         */
        async claim(workerId) {
            if (!WORKER.test(workerId ?? '')) throw new Error('INVALID_WORKER_ID');
            await record.endAbandoned();
            const lease = randomBytes(32).toString('hex');
            const row = await db.transaction(async c => {
                const at = await clock(c);
                return (await c.query(`UPDATE verification_runs SET status = 'RUNNING', worker_id = $1, claimed_at = $2, lease_hash = $3, lease_until = $4
                    WHERE id = (SELECT id FROM verification_runs WHERE runner = 'WORKER' AND status = 'WAITING' AND cancel_requested_by IS NULL ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
                    RETURNING *`, [workerId, iso(at), hashOf(lease), iso(at + LEASE_MS)])).rows[0];
            });
            if (!row) return null;
            try { return { lease, job: await jobOf(row) }; }
            catch (error) {
                if (!(error instanceof InputError)) throw error;
                await fail({ runId: row.id, lease, message: error.message });
                return { ended: row.id };
            }
        },

        /** Keeps the lease and records how far the run is: { cancelled }, or null when the lease is lost and the work must stop. */
        async renew({ runId, lease, step, log }) {
            const row = await db.transaction(async c => {
                const at = await clock(c);
                return (await c.query(`UPDATE verification_runs SET lease_until = $3, step = $4, log = $5 WHERE id = $1 AND lease_hash = $2 AND finished_at IS NULL AND lease_until > $6 AND claimed_at > $7
                    RETURNING cancel_requested_by`, [runId, hashOf(lease), iso(at + LEASE_MS), step, log, iso(at), iso(at - LONGEST_MS)])).rows[0];
            });
            return row ? { cancelled: row.cancel_requested_by !== null } : null;
        },

        /** Stores what the tests reported, when it can be accepted: { status }, and what GitHub said if the pull request could not be told. Null when the lease was lost. */
        async finish({ runId, lease, facts: text, images, log }) {
            let status;
            const ended = await record.end(runId, (row, at) => {
                if (!held(row, at, lease)) return null;
                const read = readFacts(text, { runId, appCommit: row.head_sha, automationCommit: row.automation_commit, asked: JSON.parse(row.asked) });
                const end = read.facts ? { status: 'COMPLETED', facts: read } : row.cancel_requested_by !== null ? cancelled : { status: 'FAILED', code: 'RUN_FAILED', message: read.problem };
                status = end.status;
                return { ...end, images, log };
            });
            return ended && { status, notice: ended.notice };
        },
        fail,
    };
}
