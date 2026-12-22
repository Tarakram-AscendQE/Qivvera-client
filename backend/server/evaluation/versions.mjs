/**
 * Versions of obligations (docs/obligation-versions.md): an evaluation is one version of the obligations for a change at one
 * commit. The Author may generate again while nothing was sent for review, keep every version, and choose which one is active. Only
 * the active version takes review actions, new obligations, speculation decisions or a freeze; the others are kept and read-only.
 */
import { InputError, fields, identifier, actorEmail } from '../workflow-input.mjs';
import { refuseArchivedChange } from '../change-archive.mjs';

export function requireActive(evaluation) {
    if (evaluation.is_active === false)
        throw new InputError('VERSION_NOT_ACTIVE', 'This is not the active version of obligations for this change. Make it the active one first.', 409);
}

const FINAL = ['FROZEN', 'CANCELLED', 'SUPERSEDED'];

export function createVersions({ db, access, canRead, iso, event }) {
    /** The change's evaluations at its newest commit, oldest first, each with its place (the version number) and how many obligations it holds. */
    async function versionsOf(c, changeId) {
        const rows = (await c.query(`SELECT e.id, e.head_sha, e.status, e.is_active, e.requested_by, e.created_at,
            (SELECT count(*) FROM obligation_details d WHERE d.evaluation_id = e.id) AS obligations,
            (SELECT count(*) FROM obligation_details d JOIN obligation_workflow w ON w.obligation_id = d.obligation_id
              WHERE d.evaluation_id = e.id AND w.review_state <> 'DRAFT') AS sent
            FROM evaluations e WHERE e.change_id = $1 ORDER BY e.created_at, e.id`, [changeId])).rows;
        const head = rows.at(-1)?.head_sha ?? null;
        const here = rows.filter(r => r.head_sha === head);
        return { headSha: head, versions: here.map((r, i) => ({ id: r.id, number: i + 1, status: r.status, isActive: r.is_active === true && !FINAL.includes(r.status),
            requestedBy: r.requested_by, createdAt: r.created_at, obligations: Number(r.obligations), sent: Number(r.sent) })) };
    }
    /** The model a new version would be sent to: the application's own setting now (that is what the consent is recorded for), or null. */
    async function currentModel(c, applicationId) {
        const row = (await c.query("SELECT config FROM application_integrations WHERE application_id = $1 AND kind = 'OPENROUTER'", [applicationId])).rows[0];
        try { const model = row ? JSON.parse(row.config).defaultModel : null; return typeof model === 'string' && model ? model : null; } catch { return null; }
    }
    const view = async (c, applicationId, changeId) => {
        const { headSha, versions } = await versionsOf(c, changeId);
        return { changeId, headSha, llmModel: await currentModel(c, applicationId), versions, locked: versions.some(g => g.isActive && g.status === 'IN_REVIEW') };
    };

    return {
        /** Every version of the change at its newest commit. Any role on the application. */
        async list(changeId, session) {
            const email = actorEmail(session).trim().toLowerCase(), cid = identifier(changeId, 'Change');
            return db.transaction(async c => {
                const change = (await c.query('SELECT application_id FROM changes WHERE id = $1', [cid])).rows[0];
                if (!change) throw new InputError('CHANGE_NOT_FOUND', 'Change not found.', 404);
                await canRead(c, change.application_id, email);
                return view(c, change.application_id, cid);
            }, true);
        },

        /**
         * Makes one version the active one. Author on the application. `expectedActiveId` is the version the page showed as active
         * (null when it showed none): if another person changed it meanwhile the answer is 409. Refused once the active version was sent
         * for review, and for a version that is not waiting for review.
         */
        async activate(evaluationId, input, session) {
            const email = actorEmail(session).trim().toLowerCase(), eid = identifier(evaluationId, 'Evaluation');
            fields(input ?? {}, ['expectedActiveId']);
            const expected = input?.expectedActiveId ?? null;
            if (expected !== null && typeof expected !== 'string') throw new InputError('INVALID_FIELD', 'expectedActiveId: the version the page showed as active, or null.');
            return db.transaction(async c => {
                const target = (await c.query('SELECT id, application_id, change_id, head_sha, status FROM evaluations WHERE id = $1', [eid])).rows[0];
                if (!target) throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
                await access(c, target.application_id, email, 'AUTHOR', 'choose the active obligations');
                // Holds off a start, a send and another switch for this change until this one is written.
                await c.query('SELECT id FROM changes WHERE id = $1 FOR UPDATE', [target.change_id]);
                await refuseArchivedChange(c, target.change_id);
                const open = (await c.query('SELECT id, status, is_active FROM evaluations WHERE change_id = $1 AND head_sha = $2 AND status <> ALL($3) ORDER BY created_at, id FOR UPDATE',
                    [target.change_id, target.head_sha, FINAL])).rows;
                const current = open.find(e => e.is_active);
                if ((current?.id ?? null) !== expected)
                    throw new InputError('ACTIVE_CHANGED', 'The active version changed since you loaded this page. Reload to see it.', 409);
                const row = open.find(e => e.id === eid);
                if (!row) throw new InputError('VERSION_NOT_AVAILABLE', 'This version is finished and cannot be made active.', 409);
                // A frozen set for this commit already exists: choosing another version would start a second review of the same commit.
                if ((await c.query("SELECT 1 FROM evaluations WHERE change_id = $1 AND head_sha = $2 AND status = 'FROZEN'", [target.change_id, target.head_sha])).rows.length)
                    throw new InputError('VERSION_LOCKED', 'The obligations for this commit are already frozen.', 409);
                if (current?.status === 'IN_REVIEW')
                    throw new InputError('VERSION_LOCKED', 'The active version was sent for review, so another cannot take its place.', 409);
                if (row.status !== 'AWAITING_REVIEW')
                    throw new InputError('VERSION_NOT_READY', `This version is ${row.status.toLowerCase().replace('_', ' ')}; it can be made active once its obligations are ready.`, 409);
                if (current && current.id !== eid) {
                    await c.query('UPDATE evaluations SET is_active = FALSE, updated_at = $1 WHERE id = $2', [iso(), current.id]);
                    await event(c, current.id, 'VERSION_SET_ASIDE', `Set aside by ${email}: another version is now the active one.`);
                    await c.query('UPDATE evaluations SET is_active = TRUE, updated_at = $1 WHERE id = $2', [iso(), eid]);
                    await event(c, eid, 'VERSION_ACTIVE', `Made the active version by ${email}.`);
                } else if (!current) {
                    await c.query('UPDATE evaluations SET is_active = TRUE, updated_at = $1 WHERE id = $2', [iso(), eid]);
                    await event(c, eid, 'VERSION_ACTIVE', `Made the active version by ${email}.`);
                }
                return view(c, target.application_id, target.change_id);
            });
        },
    };
}
