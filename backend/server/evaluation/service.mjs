/**
 * Application registration for the obligation workflow (spec/obligation-workflow, module app-registration).
 *
 *   check     run every integration check, save nothing                      workspace AUTHOR
 *   register  re-check, then save the application, its encrypted integrations,
 *             the registrant's AUTHOR role and the optional embedding consent,
 *             all in one transaction                                           workspace AUTHOR
 *   get       integration status and non-secret details                       any role on the application
 *   update    re-check and replace some integrations                          AUTHOR on the application
 *
 * Rules kept here (security):
 * - Nothing is saved unless every submitted integration passed its check, and a failure inside the save
 *   (for example a missing account row) rolls everything back, the application included.
 * - Secrets are encrypted per application and kind, and never returned, logged or written to activity.
 * - Checks call outside services, so they are rate-limited per user (20 per 10 minutes, shared by check,
 *   register and update), using the same table as sign-in limits.
 * - Roles on an application come only from application_roles (P-13, P-25). The registrant becomes AUTHOR;
 *   every other grant is made with the operator command line.
 */
import { createHash, randomUUID } from 'node:crypto';
import { openDatabase } from '../workflow-store.mjs';
import { InputError, fields, identifier, actorEmail } from '../workflow-input.mjs';
import { migrateEvaluation, requireEvaluation } from './migration.mjs';
import { loadIntegrationSealer, integrationKeyMissing } from './credentials.mjs';
import { integrationsInput, checkIntegrations, publicDetails, KINDS, SECTIONS } from './integrations.mjs';

const LABEL = Object.freeze(Object.fromEntries(Object.values(SECTIONS).map(s => [s.kind, s.label])));
const ARCHIVE_ACTIONS = ['APPLICATION_ARCHIVED', 'APPLICATION_RESTORED'];
const WINDOW_MS = 10 * 60 * 1000;
const MAX_CHECKS = 20;
const forbidden = message => new InputError('FORBIDDEN', message, 403);

export function loadEvaluationConfig(env = process.env) {
    const enabled = env.QIVVERA_OBLIGATION_WORKFLOW_ENABLED === 'true';
    const embeddingModel = env.QIVVERA_EMBEDDING_MODEL ?? 'text-embedding-3-small';
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(embeddingModel)) throw new Error('INVALID_EMBEDDING_MODEL');
    return Object.freeze({ enabled, embeddingProvider: 'openai', embeddingModel });
}

export async function openEvaluationService({ database, secretEnv = process.env, fetchFn = fetch, migrate = false, deferSchemaCheck = false,
    timeoutMs, embeddingProvider = 'openai', embeddingModel = 'text-embedding-3-small', now = () => Date.now() } = {}) {
    const sealer = loadIntegrationSealer(secretEnv);
    const db = await openDatabase(database);
    try {
        if (migrate) await migrateEvaluation(db);
        else if (!deferSchemaCheck) await requireEvaluation(db);
    } catch (error) { await db.close(); throw error; }
    const iso = () => new Date(now()).toISOString();

    function requireWorkspaceRole(session, role, what) {
        actorEmail(session);
        if (!session.roles.includes(role)) throw forbidden(`Only a workspace ${role === 'AUTHOR' ? 'Author' : role} can ${what}.`);
        return session.email.trim().toLowerCase();
    }
    /** One bucket per user (by a hash of the email, so the key holds no personal data), shared by every check. */
    async function consumeCheck(email) {
        const key = `integration-check:${createHash('sha256').update(email).digest('hex').slice(0, 32)}`, at = now();
        const allowed = await db.transaction(async c => {
            await c.query('INSERT INTO auth_buckets (bucket_key, attempt_count, reset_at) VALUES ($1, 0, $2) ON CONFLICT (bucket_key) DO NOTHING', [key, at + WINDOW_MS]);
            const row = (await c.query('SELECT attempt_count, reset_at FROM auth_buckets WHERE bucket_key = $1 FOR UPDATE', [key])).rows[0];
            if (Number(row.reset_at) <= at) { await c.query('UPDATE auth_buckets SET attempt_count = 1, reset_at = $1 WHERE bucket_key = $2', [at + WINDOW_MS, key]); return true; }
            if (Number(row.attempt_count) >= MAX_CHECKS) return false;
            await c.query('UPDATE auth_buckets SET attempt_count = attempt_count + 1 WHERE bucket_key = $1', [key]);
            return true;
        });
        if (!allowed) throw new InputError('RATE_LIMITED', 'Too many integration checks. Wait a few minutes, then try again.', 429);
    }
    async function application(c, applicationId) {
        const row = (await c.query('SELECT id, name FROM applications WHERE id = $1', [applicationId])).rows[0];
        if (!row) throw new InputError('APPLICATION_NOT_FOUND', 'Application not found.', 404);
        const state = (await c.query('SELECT action FROM activity WHERE entity_id = $1 AND action = ANY($2) ORDER BY created_at DESC, id DESC LIMIT 1', [applicationId, ARCHIVE_ACTIONS])).rows[0];
        return { ...row, archived: state?.action === 'APPLICATION_ARCHIVED' };
    }
    async function rolesOn(c, applicationId, email) {
        return (await c.query(`SELECT r.role FROM application_roles r JOIN workspace_users u ON u.id = r.user_id
            WHERE r.application_id = $1 AND u.email = $2 AND u.status = 'ACTIVE' ORDER BY r.role`, [applicationId, email])).rows.map(r => r.role);
    }
    async function activeUserId(c, email) {
        const row = (await c.query("SELECT id FROM workspace_users WHERE email = $1 AND status = 'ACTIVE'", [email])).rows[0];
        if (!row) throw new InputError('ACCOUNT_REQUIRED', 'Your account is not a named workspace account, so it cannot hold an application role. Ask the operator to add it.', 403);
        return row.id;
    }
    function checkResult(result) {
        return JSON.stringify({ code: result.code, note: result.note });
    }
    async function writeIntegrations(c, applicationId, checked, results, actor, at) {
        for (const kind of KINDS) {
            if (!checked[kind]) continue;
            const sealed = sealer.seal(checked[kind].secret, applicationId, kind);
            const result = results.find(r => r.kind === kind);
            await c.query(`INSERT INTO application_integrations (application_id, kind, config, secret_ciphertext, key_id, status, check_result, checked_at, updated_by, updated_at)
                VALUES ($1, $2, $3, $4, $5, 'OK', $6, $7, $8, $7)
                ON CONFLICT (application_id, kind) DO UPDATE SET config = EXCLUDED.config, secret_ciphertext = EXCLUDED.secret_ciphertext,
                  key_id = EXCLUDED.key_id, status = 'OK', check_result = EXCLUDED.check_result, checked_at = EXCLUDED.checked_at,
                  updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
                [applicationId, kind, JSON.stringify(checked[kind].config), sealed.ciphertext, sealed.keyId, checkResult(result), at, actor]);
        }
    }
    function activityDetail(verb, checked) {
        // Names integrations and repositories, never a secret.
        const parts = KINDS.filter(k => checked[k]).map(k => {
            const config = checked[k].config;
            return config.repository ? `${LABEL[k]} ${config.repository}` : k === 'JIRA' ? `${LABEL[k]} ${config.siteUrl} (${config.projectKeys.join(', ')})` : LABEL[k];
        });
        return `${verb}: ${parts.join('; ')}`.slice(0, 2000);
    }
    async function runChecks(parsed, email, extra = {}) {
        await consumeCheck(email);
        return checkIntegrations(parsed, { fetchFn, timeoutMs, ...extra });
    }

    return {
        /** True when secrets can be stored and used (the deployer has set the encryption key). */
        credentialsReady: !!sealer,

        async check(input, session) {
            const email = requireWorkspaceRole(session, 'AUTHOR', 'register applications');
            const parsed = integrationsInput(input);
            const { ok, results } = await runChecks(parsed, email);
            return { ok, results };
        },

        /**
         * Registration. `createApplication` is the workflow repository's, so the application is validated and
         * stored exactly as everywhere else, and its `within` hook writes the rest on the same transaction.
         * Returns { saved: false, results } when a check failed (nothing written).
         */
        async register(input, session, createApplication) {
            const email = requireWorkspaceRole(session, 'AUTHOR', 'register applications');
            fields(input, ['application', 'integrations', 'embeddingConsent']);
            if (input.embeddingConsent !== undefined && typeof input.embeddingConsent !== 'boolean')
                throw new InputError('INVALID_FIELD', 'embeddingConsent must be true or false.');
            if (!sealer) throw integrationKeyMissing();
            const parsed = integrationsInput(input.integrations);
            const appInput = input.application && typeof input.application === 'object' && !Array.isArray(input.application)
                ? { ...input.application, repositoryUrl: input.application.repositoryUrl ?? `https://github.com/${parsed.GITHUB_DEVELOPMENT.repository}` }
                : input.application;
            // Before any outside call: an account that cannot hold the role should not spend checks.
            await db.transaction(c => activeUserId(c, email), true);
            const { ok, results, checked } = await runChecks(parsed, email);
            if (!ok) return { saved: false, results };
            const at = iso();
            const created = await createApplication(appInput, session, {
                within: async (c, app) => {
                    const userId = await activeUserId(c, email);
                    await writeIntegrations(c, app.id, checked, results, email, at);
                    await c.query(`INSERT INTO application_roles (application_id, user_id, role, granted_by, granted_at)
                        VALUES ($1, $2, 'AUTHOR', 'registration', $3)`, [app.id, userId, at]);
                    if (input.embeddingConsent === true)
                        await c.query(`INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at)
                            VALUES ($1, $2, 'EMBEDDING', $3, $4, $5, $6)`, [randomUUID(), app.id, embeddingProvider, embeddingModel, email, at]);
                    await c.query('INSERT INTO activity (id, actor, action, entity_id, detail, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
                        [randomUUID(), email, 'APPLICATION_INTEGRATIONS_SAVED', app.id, activityDetail('Integrations checked and saved', checked), at]);
                },
            });
            return { saved: true, application: created, results };
        },

        async get(applicationId, session) {
            const email = actorEmail(session).trim().toLowerCase();
            const id = identifier(applicationId, 'Application');
            return db.transaction(async c => {
                const app = await application(c, id);
                const myRoles = await rolesOn(c, id, email);
                if (!myRoles.length) throw forbidden('You have no role on this application.');
                const rows = (await c.query('SELECT kind, config, key_id, status, check_result, checked_at, updated_by FROM application_integrations WHERE application_id = $1', [id])).rows;
                const consent = (await c.query(`SELECT provider, model, confirmed_by, confirmed_at FROM ai_processing_consents
                    WHERE application_id = $1 AND purpose = 'EMBEDDING' AND withdrawn_at IS NULL ORDER BY confirmed_at DESC LIMIT 1`, [id])).rows[0];
                const integrations = KINDS.map(kind => {
                    const row = rows.find(r => r.kind === kind);
                    if (!row) return { kind, label: LABEL[kind], status: 'NOT_CONFIGURED' };
                    const status = row.status === 'OK' && sealer && row.key_id !== sealer.keyId ? 'KEY_CHANGED' : row.status;
                    const result = JSON.parse(row.check_result);
                    return { kind, label: LABEL[kind], status, note: result.note ?? null, checkedAt: row.checked_at, updatedBy: row.updated_by,
                        details: publicDetails(kind, JSON.parse(row.config)) };
                });
                return { applicationId: id, name: app.name, archived: app.archived, credentialsReady: !!sealer, myRoles, integrations,
                    embeddingConsent: consent ? { provider: consent.provider, model: consent.model, confirmedBy: consent.confirmed_by, confirmedAt: consent.confirmed_at } : null };
            }, true);
        },

        /** Replaces some integrations (for example an expired token). Returns { saved: false, results } on a failed check. */
        async update(applicationId, input, session) {
            const email = actorEmail(session).trim().toLowerCase();
            const id = identifier(applicationId, 'Application');
            if (!sealer) throw integrationKeyMissing();
            const parsed = integrationsInput(input, { partial: true });
            const stored = await db.transaction(async c => {
                const app = await application(c, id);
                if (!(await rolesOn(c, id, email)).includes('AUTHOR')) throw forbidden('Only an Author of this application can change its integrations.');
                if (app.archived) throw new InputError('APPLICATION_ARCHIVED', 'This application is archived. Restore it before changing its integrations.', 409);
                const row = async kind => (await c.query('SELECT config, secret_ciphertext, key_id FROM application_integrations WHERE application_id = $1 AND kind = $2', [id, kind])).rows[0];
                const jira = await row('JIRA'), xray = await row('XRAY');
                return { jira: jira ? JSON.parse(jira.config) : null, xray };
            }, true);
            // New Jira projects change what the stored Xray key must be able to read, so Xray is checked again with
            // its stored secret (decrypted only for this check) and saved again with the new results.
            const projectsChanged = parsed.JIRA && stored.jira && parsed.JIRA.projectKeys.join() !== stored.jira.projectKeys.join();
            if (projectsChanged && !parsed.XRAY && stored.xray) {
                const config = JSON.parse(stored.xray.config);
                let clientSecret;
                try { clientSecret = sealer.open({ ciphertext: stored.xray.secret_ciphertext, keyId: stored.xray.key_id }, id, 'XRAY'); }
                catch { throw new InputError('XRAY_RECHECK_NEEDS_SECRET', 'The Jira projects changed, so Xray must be checked again, but its stored secret cannot be read. Enter the Xray client ID and secret too.', 409); }
                parsed.XRAY = { region: config.region, clientId: config.clientId, clientSecret };
            }
            // An Xray check reads tests in the application's Jira projects: the stored ones when Jira is not being replaced.
            const { ok, results, checked } = await runChecks(parsed, email, { xrayProjectKeys: stored.jira?.projectKeys });
            if (!ok) return { saved: false, results };
            const at = iso();
            await db.transaction(async c => {
                // Re-read inside the write: the role or archive state may have changed while the checks ran.
                const app = await application(c, id);
                if (!(await rolesOn(c, id, email)).includes('AUTHOR')) throw forbidden('Only an Author of this application can change its integrations.');
                if (app.archived) throw new InputError('APPLICATION_ARCHIVED', 'This application is archived. Restore it before changing its integrations.', 409);
                await writeIntegrations(c, id, checked, results, email, at);
                await c.query('INSERT INTO activity (id, actor, action, entity_id, detail, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
                    [randomUUID(), email, 'APPLICATION_INTEGRATIONS_UPDATED', id, activityDetail('Integrations re-checked and replaced', checked), at]);
            });
            return { saved: true, results };
        },

        close: () => db.close(),
    };
}
