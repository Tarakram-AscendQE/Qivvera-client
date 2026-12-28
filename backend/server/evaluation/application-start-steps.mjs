/**
 * An application's start steps, read and approved by people (spec/verification-workflow/SPEC-execution-worker.md).
 *
 * - Every role reads them. An Author approves new ones; that writes the next version, and no version is ever changed.
 * - `after` is the version the page showed, so nobody replaces steps they have not seen.
 * - Nothing here runs a command. The execution worker uses the newest version for the runs that start after it (verification-runs.mjs).
 */
import { createHash, randomUUID } from 'node:crypto';
import { fields, identifier, actorEmail, InputError } from '../workflow-input.mjs';
import { DATABASE_IMAGES, NODE_IMAGES, PLACEHOLDERS, STEPS_FORMAT, refuseTokens, startSteps } from '../execution/start-steps.mjs';
import { canonical } from './freeze.mjs';
import { latestSteps, lockSteps, newestVersion } from './start-steps-store.mjs';

const REQUEST_KEY = /^[A-Za-z0-9_-]{8,80}$/;
/** What steps may choose from: for the page, and for the Execution Agent. */
export const CHOICES = { format: STEPS_FORMAT, nodeVersions: Object.keys(NODE_IMAGES).map(Number), databases: Object.keys(DATABASE_IMAGES), placeholders: PLACEHOLDERS };
const conflict = (code, message) => new InputError(code, message, 409);

export function createApplicationStartSteps({ db, database, access, canRead, iso }) {
    async function shown(c, applicationId, canApprove) {
        let latest = null, problem = null;
        try { latest = await latestSteps(c, applicationId); }
        catch (error) {
            if (!(error instanceof InputError)) throw error;
            problem = { code: error.code, message: error.message };
        }
        return { applicationId, version: await newestVersion(c, applicationId), canApprove, problem, choices: CHOICES,
            latest: latest && { version: latest.version, digest: latest.digest, steps: latest.steps, approvedBy: latest.approvedBy, approvedAt: latest.approvedAt, proposalId: latest.proposalId } };
    }

    return {
        async view(applicationId, session) {
            const email = actorEmail(session), id = identifier(applicationId, 'Application');
            return db.transaction(async c => {
                const app = await canRead(c, id, email);
                return shown(c, id, app.roles.includes('AUTHOR') && !app.archived);
            }, true);
        },

        async approve(applicationId, input, session) {
            const email = actorEmail(session), id = identifier(applicationId, 'Application');
            return db.transaction(async c => {
                await access(c, id, email, 'AUTHOR', 'approve its start steps');
                fields(input ?? {}, ['requestKey', 'after', 'steps', 'proposalId']);
                if (typeof input?.requestKey !== 'string' || !REQUEST_KEY.test(input.requestKey)) throw new InputError('INVALID_FIELD', 'requestKey: 8–80 letters, digits, - or _.');
                if (!Number.isSafeInteger(input.after) || input.after < 0) throw new InputError('INVALID_FIELD', 'after: the version the page showed, 0 when there was none.');
                const proposalId = input.proposalId ?? null;
                if (proposalId !== null && typeof proposalId !== 'string') throw new InputError('INVALID_FIELD', 'proposalId: the proposal the steps came from, or null.');
                const steps = startSteps(input.steps);
                refuseTokens(steps);
                const text = canonical(steps), digest = `sha256:${createHash('sha256').update(text).digest('hex')}`;
                await lockSteps(c, database, id);
                const again = (await c.query('SELECT digest, approved_by FROM application_start_steps WHERE application_id = $1 AND request_key = $2', [id, input.requestKey])).rows[0];
                if (again && (again.approved_by !== email || again.digest !== digest)) throw conflict('REQUEST_KEY_REUSED', 'This request key was already used for something else. Reload the page.');
                if (again) return { replayed: true, ...await shown(c, id, true) };
                const newest = await newestVersion(c, id);
                if (newest !== input.after) throw conflict('START_STEPS_CHANGED', 'The start steps were changed since the page was loaded. Reload the page to see them.');
                // Where the steps came from. What counts is what the Author sent, which may differ from the proposal.
                if (proposalId !== null && !(await c.query("SELECT 1 FROM start_steps_proposals WHERE id = $1 AND application_id = $2 AND status = 'DONE' AND steps IS NOT NULL", [proposalId, id])).rows.length)
                    throw conflict('PROPOSAL_NOT_USABLE', 'This proposal has no steps to approve. Reload the page.');
                await c.query('INSERT INTO application_start_steps (id, application_id, version, steps, digest, request_key, approved_by, approved_at, proposal_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
                    [randomUUID(), id, newest + 1, text, digest, input.requestKey, email, iso(), proposalId]);
                return { replayed: false, ...await shown(c, id, true) };
            });
        },
    };
}
