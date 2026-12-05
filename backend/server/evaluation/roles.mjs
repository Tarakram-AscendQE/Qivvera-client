/**
 * Operator administration of application roles (P-13, P-25). Used by the accounts command line only, never by
 * the web runtime (whose grants allow it to add the registrant's AUTHOR row and nothing else).
 *
 * - Roles: AUTHOR, POLICY_AUTHORITY, VIEWER, each on one application.
 * - The person must have an active named account in this tenant.
 * - A grant or revoke for the operator's own email is refused. This guards against accidents only: the operator
 *   holds the owner login and names themselves (QIVVERA_OPERATOR), so it is not a security boundary.
 * - Any grant or revoke signs that person out, as every other role change does, so an old session never keeps a
 *   role it no longer has.
 * - Every change writes an activity row naming the operator.
 */
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../workflow-store.mjs';
import { InputError, identifier } from '../workflow-input.mjs';
import { requireEvaluation } from './migration.mjs';

export const APPLICATION_ROLES = Object.freeze(['AUTHOR', 'POLICY_AUTHORITY', 'VIEWER']);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function checkInput(applicationId, email, role) {
    const id = identifier(applicationId, 'Application');
    const who = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!EMAIL.test(who) || who.length > 254) throw new InputError('INVALID_EMAIL', 'Give the account\'s email address.');
    if (role !== undefined && !APPLICATION_ROLES.includes(role)) throw new InputError('INVALID_ROLE', `Role must be one of ${APPLICATION_ROLES.join(', ')}.`);
    return { id, who };
}
function refuseSelf(operator, who) {
    const self = String(operator ?? '').trim().toLowerCase();
    if (!self) throw new InputError('OPERATOR_REQUIRED', 'The operator identity is missing.');
    if (self === who || self === `operator:${who}`) throw new InputError('SELF_GRANT_REFUSED', 'Nobody can change their own application roles. Ask another operator.', 403);
}

export async function openApplicationRoles(options) {
    const db = await openDatabase(options);
    try { await requireEvaluation(db); } catch (error) { await db.close(); throw error; }

    async function application(c, id) {
        const row = (await c.query('SELECT id, name FROM applications WHERE id = $1', [id])).rows[0];
        if (!row) throw new InputError('APPLICATION_NOT_FOUND', 'No application has this id in this tenant.', 404);
        return row;
    }
    async function account(c, who) {
        const row = (await c.query('SELECT id, email, status FROM workspace_users WHERE email = $1', [who])).rows[0];
        if (!row) throw new InputError('ACCOUNT_NOT_FOUND', 'No named account has this email in this tenant.', 404);
        return row;
    }
    const audit = (c, operator, action, entityId, detail) => c.query('INSERT INTO activity (id, actor, action, entity_id, detail, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [randomUUID(), operator, action, entityId, detail, new Date().toISOString()]);

    return {
        /** Every role on one application, or on all of them. */
        async list(applicationId) {
            const id = applicationId === undefined ? null : identifier(applicationId, 'Application');
            return db.transaction(async c => (await c.query(`SELECT r.application_id, a.name AS application, u.email, u.status, r.role, r.granted_by, r.granted_at
                FROM application_roles r JOIN applications a ON a.id = r.application_id JOIN workspace_users u ON u.id = r.user_id
                WHERE ($1::text IS NULL OR r.application_id = $1) ORDER BY a.name, u.email, r.role`, [id])).rows, true);
        },

        async grant(applicationId, email, role, operator) {
            const { id, who } = checkInput(applicationId, email, role);
            refuseSelf(operator, who);
            return db.transaction(async c => {
                const app = await application(c, id), user = await account(c, who);
                if (user.status !== 'ACTIVE') throw new InputError('ACCOUNT_DISABLED', 'This account is disabled. Enable it first.', 409);
                const inserted = await c.query(`INSERT INTO application_roles (application_id, user_id, role, granted_by, granted_at)
                    VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [id, user.id, role, operator, new Date().toISOString()]);
                if (!inserted.rowCount) throw new InputError('ROLE_ALREADY_HELD', `${who} already has ${role} on ${app.name}.`, 409);
                await c.query('DELETE FROM workspace_sessions WHERE email = $1', [who]);
                await audit(c, operator, 'APPLICATION_ROLE_GRANTED', id, `${who} ${role} on ${app.name}`);
                return { application: app.name, email: who, role };
            });
        },

        async revoke(applicationId, email, role, operator) {
            const { id, who } = checkInput(applicationId, email, role);
            refuseSelf(operator, who);
            return db.transaction(async c => {
                const app = await application(c, id), user = await account(c, who);
                const removed = await c.query('DELETE FROM application_roles WHERE application_id = $1 AND user_id = $2 AND role = $3', [id, user.id, role]);
                if (!removed.rowCount) throw new InputError('ROLE_NOT_HELD', `${who} does not have ${role} on ${app.name}.`, 404);
                await c.query('DELETE FROM workspace_sessions WHERE email = $1', [who]);
                await audit(c, operator, 'APPLICATION_ROLE_REVOKED', id, `${who} ${role} on ${app.name}`);
                return { application: app.name, email: who, role };
            });
        },

        close: () => db.close(),
    };
}
