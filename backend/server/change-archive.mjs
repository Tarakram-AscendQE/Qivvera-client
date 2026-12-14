/**
 * "Delete change" archives, it never deletes: a change is archived while its latest CHANGE_ARCHIVED /
 * CHANGE_RESTORED activity is CHANGE_ARCHIVED (the way applications are archived, so no schema change). Every
 * record stays. Archived changes leave the lists and counts, and every write to one is refused until it is restored.
 * Each caller locks the change row first, so a write cannot slip in while the change is being archived.
 */
import { InputError } from './workflow-input.mjs';

export const CHANGE_ARCHIVE_ACTIONS = Object.freeze(['CHANGE_ARCHIVED', 'CHANGE_RESTORED']);

/** Every change that was ever archived or restored: its latest such activity, by change id. */
export async function changeArchiveStates(c) {
    const rows = (await c.query('SELECT DISTINCT ON (entity_id) entity_id, action, actor, created_at FROM activity WHERE action = ANY($1) ORDER BY entity_id, created_at DESC, id DESC',
        [CHANGE_ARCHIVE_ACTIONS])).rows;
    return new Map(rows.map(row => [row.entity_id, row]));
}

export async function changeArchiveState(c, changeId) {
    return (await c.query('SELECT action, actor, created_at FROM activity WHERE entity_id = $1 AND action = ANY($2) ORDER BY created_at DESC, id DESC LIMIT 1',
        [changeId, CHANGE_ARCHIVE_ACTIONS])).rows[0];
}

export const isChangeArchived = async (c, changeId) => (await changeArchiveState(c, changeId))?.action === 'CHANGE_ARCHIVED';

export async function refuseArchivedChange(c, changeId) {
    if (await isChangeArchived(c, changeId))
        throw new InputError('CHANGE_ARCHIVED', 'This change was deleted. Restore it before working on it.', 409);
}

/** A change cannot be deleted while something is still working on it. Both tables exist only with their features. */
export async function refuseRunningWork(c, changeId) {
    const exists = async table => (await c.query('SELECT to_regclass($1) IS NOT NULL AS found', [table])).rows[0].found;
    const running = async (table, statuses) => await exists(table)
        && (await c.query(`SELECT 1 FROM ${table} WHERE change_id = $1 AND status = ANY($2) LIMIT 1`, [changeId, statuses])).rows.length > 0;
    if (await running('evaluations', ['QUEUED', 'INDEXING', 'ANALYSING']))
        throw new InputError('CHANGE_BUSY', 'An evaluation of this change is still running. Wait for it to finish, or cancel it, then delete the change.', 409);
    if (await running('assurance_runs', ['QUEUED', 'RUNNING']))
        throw new InputError('CHANGE_BUSY', 'A check of this change is still queued or running. Wait for it to finish, or cancel it, then delete the change.', 409);
}
