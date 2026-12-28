/**
 * An application's start steps in the database: how the execution worker installs, builds and starts it
 * (spec/verification-workflow/SPEC-execution-worker.md). A version is written once, when an Author approves it; the newest one is used.
 */
import { createHash } from 'node:crypto';
import { InputError } from '../workflow-input.mjs';
import { startSteps } from '../execution/start-steps.mjs';
import { tenantSlug } from './indexing.mjs';

/** Checked again each time they are used: against their digest, and against the rules of today. */
function read(row) {
    if (`sha256:${createHash('sha256').update(row.steps).digest('hex')}` !== row.digest)
        throw new InputError('START_STEPS_DAMAGED', 'The stored start steps no longer match their digest. Approve them again.', 409);
    return { id: row.id, version: Number(row.version), digest: row.digest, steps: startSteps(JSON.parse(row.steps)), approvedBy: row.approved_by, approvedAt: row.approved_at,
        proposalId: row.proposal_id };
}

export const stepsById = async (c, id) => read((await c.query('SELECT * FROM application_start_steps WHERE id = $1', [id])).rows[0]);

/** The newest version, or null when none was approved yet. */
export async function latestSteps(c, applicationId) {
    const row = (await c.query('SELECT * FROM application_start_steps WHERE application_id = $1 ORDER BY version DESC LIMIT 1', [applicationId])).rows[0];
    return row ? read(row) : null;
}

/** Also of steps that can no longer be used: those are replaced by approving the next version. */
export const newestVersion = async (c, applicationId) => Number((await c.query('SELECT coalesce(max(version), 0) AS n FROM application_start_steps WHERE application_id = $1', [applicationId])).rows[0].n);

/** One writer at a time for an application's steps and proposals: the web login may only insert steps, so there is no row it could lock. */
export const lockSteps = (c, database, applicationId) => c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 18))', [`start-steps:${tenantSlug(database)}:${applicationId}`]);
