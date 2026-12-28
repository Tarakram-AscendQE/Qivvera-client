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
import { InputError, fields, identifier, actorEmail, text } from '../workflow-input.mjs';
import { migrateEvaluation, requireEvaluation } from './migration.mjs';
import { loadIntegrationSealer, integrationKeyMissing } from './credentials.mjs';
import { integrationsInput, checkIntegrations, publicDetails, withSavedSecrets, KINDS, SECTIONS } from './integrations.mjs';
import { jiraReader, snapshotDigest, ISSUE_KEY, LIMITS } from './jira.mjs';
import { createEvaluationRuns } from './runs.mjs';
import { createIndexing } from './indexing.mjs';
import { createPublishing } from './publish.mjs';
import { createAgentsStore } from './agents-store.mjs';
import { createReview } from './review.mjs';
import { createSpeculation } from './speculation.mjs';
import { createVersions } from './versions.mjs';
import { createFreezing } from './freeze.mjs';
import { createPolicyMapping } from './policy-mapping.mjs';
import { createPolicyMappingResults } from './policy-mapping-results.mjs';
import { createCoverage } from './coverage.mjs';
import { createVerificationPlans } from './verification-plan.mjs';
import { createRunRecord } from './run-record.mjs';
import { createRunQueue } from './run-queue.mjs';
import { createVerificationRuns } from './verification-runs.mjs';
import { createApplicationStartSteps } from './application-start-steps.mjs';
import { createStartStepsProposals } from './start-steps-proposals.mjs';
import { createVerificationResults } from './verification-results.mjs';
import { createTestConflicts } from './test-conflicts.mjs';
import { createPullTeller } from './pull-status.mjs';
import { agentsClient, loadAgentsConfig } from './agents-client.mjs';

const LABEL = Object.freeze(Object.fromEntries(Object.values(SECTIONS).map(s => [s.kind, s.label])));
const ARCHIVE_ACTIONS = ['APPLICATION_ARCHIVED', 'APPLICATION_RESTORED'];
const WINDOW_MS = 10 * 60 * 1000;
const MAX_CHECKS = 20;
const forbidden = message => new InputError('FORBIDDEN', message, 403);

export function loadEvaluationConfig(env = process.env) {
    const enabled = env.QIVVERA_OBLIGATION_WORKFLOW_ENABLED === 'true';
    const embeddingModel = env.QIVVERA_EMBEDDING_MODEL ?? 'text-embedding-3-small';
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(embeddingModel)) throw new Error('INVALID_EMBEDDING_MODEL');
    // Who receives the text that is embedded, recorded on each new EMBEDDING consent. Must match the agents service's
    // QIVVERA_EMBEDDINGS_PROVIDER; both default to openai.
    const embeddingProvider = env.QIVVERA_EMBEDDINGS_PROVIDER ?? 'openai';
    if (!['openai', 'openrouter'].includes(embeddingProvider)) throw new Error('INVALID_EMBEDDINGS_PROVIDER');
    // Telling pull requests the verification result (pull-status.mjs). Off unless exactly 'true', as PR assurance's own setting.
    return Object.freeze({ enabled, embeddingProvider, embeddingModel, githubWrite: env.QIVVERA_VERIFICATION_GITHUB_WRITE === 'true' });
}

/** `worker: true` is for the execution worker's own process: only then can the service take waiting runs and store their evidence. */
export async function openEvaluationService({ database, secretEnv = process.env, fetchFn = fetch, migrate = false, deferSchemaCheck = false,
    timeoutMs, embeddingProvider = 'openai', embeddingModel = 'text-embedding-3-small', githubWrite = false, publicOrigin = null, worker = false, now = () => Date.now() } = {}) {
    const sealer = loadIntegrationSealer(secretEnv);
    // The agents service: a fixed, operator-configured address and token (both or neither; a half pair stops the
    // start). Read before the database opens, so a bad value leaves nothing open.
    const agentsConfig = loadAgentsConfig(secretEnv);
    // Searching the index by meaning sends the typed search text to the embedding provider (still needs the agents service with
    // embeddings on, a standing EMBEDDING consent and indexed rows). On unless the operator turns it off: unset or 'true' is on,
    // any other value ('false', a typo, empty) is off, so a mistake never sends text anywhere.
    const semanticSearch = secretEnv.QIVVERA_INDEX_SEARCH_SEMANTIC === undefined || secretEnv.QIVVERA_INDEX_SEARCH_SEMANTIC === 'true';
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
    /** One bucket per user and purpose (by a hash of the email, so the key holds no personal data). */
    async function consumeCheck(email, bucket = 'integration-check', max = MAX_CHECKS) {
        const key = `${bucket}:${createHash('sha256').update(email).digest('hex').slice(0, 32)}`, at = now();
        const allowed = await db.transaction(async c => {
            await c.query('INSERT INTO auth_buckets (bucket_key, attempt_count, reset_at) VALUES ($1, 0, $2) ON CONFLICT (bucket_key) DO NOTHING', [key, at + WINDOW_MS]);
            const row = (await c.query('SELECT attempt_count, reset_at FROM auth_buckets WHERE bucket_key = $1 FOR UPDATE', [key])).rows[0];
            if (Number(row.reset_at) <= at) { await c.query('UPDATE auth_buckets SET attempt_count = 1, reset_at = $1 WHERE bucket_key = $2', [at + WINDOW_MS, key]); return true; }
            if (Number(row.attempt_count) >= max) return false;
            await c.query('UPDATE auth_buckets SET attempt_count = attempt_count + 1 WHERE bucket_key = $1', [key]);
            return true;
        });
        if (!allowed) throw new InputError('RATE_LIMITED', bucket === 'jira-read' ? 'Too many Jira requests. Wait a few minutes, then try again.'
            : bucket === 'index-search' ? 'Too many searches. Wait a few minutes, then try again.' : 'Too many integration checks. Wait a few minutes, then try again.', 429);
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
    /**
     * The order every change-capture request checks in, so an unauthorised request never reaches Jira:
     * application (404) → role (403) → archived (409). Repeated inside every write transaction.
     */
    /** `what` names the action in the refusal, such as 'capture changes' or 'evaluate pull requests'. */
    async function access(c, applicationId, email, role, what = 'capture changes') {
        const app = await application(c, applicationId);
        const roles = await rolesOn(c, applicationId, email);
        if (!roles.length || (role && !roles.includes(role))) throw forbidden(role === 'AUTHOR' ? `Only an Author of this application can ${what}.` : 'You have no role on this application.');
        if (app.archived) throw new InputError('APPLICATION_ARCHIVED', `This application is archived. Restore it before you ${what}.`, 409);
        return app;
    }
    /** Reading needs any role on the application; an archived application can still be read. */
    async function canRead(c, applicationId, email) {
        const app = await application(c, applicationId);
        const roles = await rolesOn(c, applicationId, email);
        if (!roles.length) throw forbidden('You have no role on this application.');
        return { ...app, roles };
    }
    /** The application's Jira, with its secret decrypted for this request only. */
    async function jiraFor(applicationId) {
        if (!sealer) throw integrationKeyMissing();
        const row = (await db.transaction(c => c.query("SELECT config, secret_ciphertext, key_id, status FROM application_integrations WHERE application_id = $1 AND kind = 'JIRA'", [applicationId]), true)).rows[0];
        if (!row) throw new InputError('JIRA_NOT_CONFIGURED', 'This application has no Jira integration. Add it in the application\'s integrations.', 409);
        const config = JSON.parse(row.config);
        const apiToken = sealer.open({ ciphertext: row.secret_ciphertext, keyId: row.key_id }, applicationId, 'JIRA');
        return { config, reader: jiraReader({ config, apiToken, fetchFn, timeoutMs }) };
    }
    const CHANGE_TYPES = ['FEATURE', 'BUG_FIX', 'SECURITY', 'REFACTOR', 'CONFIGURATION', 'OTHER'];
    function list(value, label, maxItems, maxLength, pattern) {
        if (value === undefined) return [];
        if (!Array.isArray(value) || value.length > maxItems) throw new InputError('INVALID_FIELD', `${label}: up to ${maxItems} entries.`);
        const out = value.map(v => (typeof v === 'string' ? v.trim() : ''));
        if (out.some(v => !v || v.length > maxLength || /[\x00-\x1f]/.test(v) || (pattern && !pattern.test(v)))) throw new InputError('INVALID_FIELD', `${label}: each entry 1–${maxLength} readable characters${pattern ? ', such as VP-184' : ''}.`);
        return [...new Set(out)];
    }
    /** A change typed in the form: the same limits as a Jira import. */
    function formInput(input) {
        fields(input, ['title', 'intent', 'changeType', 'components', 'acceptanceCriteria', 'linkedIssueKeys']);
        if (!CHANGE_TYPES.includes(input.changeType)) throw new InputError('INVALID_FIELD', `Change type: one of ${CHANGE_TYPES.join(', ')}.`);
        return {
            title: text(input.title, 'Title', LIMITS.title), intent: text(input.intent, 'Intent', LIMITS.intent, false), changeType: input.changeType,
            components: list(input.components, 'Components', LIMITS.components, LIMITS.component),
            acceptanceCriteria: list(input.acceptanceCriteria, 'Acceptance criteria', LIMITS.criteria, LIMITS.criterion),
            linkedIssueKeys: list(input.linkedIssueKeys, 'Related Jira issues', LIMITS.links, 20, ISSUE_KEY),
        };
    }
    async function writeDetails(c, changeId, d, origin, email, at) {
        await c.query(`INSERT INTO change_details (change_id, change_type, components, acceptance_criteria, linked_issue_keys, origin, created_by, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [changeId, d.changeType, JSON.stringify(d.components), JSON.stringify(d.acceptanceCriteria), JSON.stringify(d.linkedIssueKeys), origin, email, at]);
    }
    const PREVIEW_MS = 10 * 60 * 1000;
    class Replay extends Error {}

    async function runChecks(parsed, email, extra = {}) {
        await consumeCheck(email);
        return checkIntegrations(parsed, { fetchFn, timeoutMs, ...extra });
    }

    const runs = createEvaluationRuns({ db, sealer, fetchFn, timeoutMs, now, iso, access, canRead, consumeCheck, embeddingModel, keyMissing: integrationKeyMissing });
    const agents = agentsConfig && agentsClient(agentsConfig, { fetchFn });
    const indexing = createIndexing({ db, database, sealer, agents, access, canRead, consumeCheck,
        keyMissing: integrationKeyMissing });
    const review = createReview({ db, access, canRead, iso, event: runs.event });
    const versions = createVersions({ db, access, canRead, iso, event: runs.event });
    const speculation = createSpeculation({ db, access, iso, event: runs.event, notify: review.notify });
    const publishing = createPublishing({ db, database, iso, event: runs.event, notify: review.notify });
    const agentsStore = createAgentsStore({ db, database, iso, event: runs.event, sealer, keyMissing: integrationKeyMissing });
    const freezing = createFreezing({ db, access, canRead, iso, event: runs.event, notify: review.notify });
    const policyMapping = createPolicyMapping({ db, database, sealer, agents, access, canRead, iso, keyMissing: integrationKeyMissing });
    const policyMappingResults = createPolicyMappingResults({ db, database, iso });
    const coverage = createCoverage({ db, database, sealer, agents, access, canRead, iso, notify: review.notify, keyMissing: integrationKeyMissing });
    const plans = createVerificationPlans({ db, database, sealer, fetchFn, timeoutMs, access, canRead, iso, notify: review.notify, keyMissing: integrationKeyMissing });
    const results = createVerificationResults({ db, canRead, notify: review.notify, iso, plans: plans.inside, agents });
    const tellPull = createPullTeller({ enabled: githubWrite, publicOrigin, db, sealer, fetchFn, timeoutMs, plans: plans.inside, resultFor: results.inside.resultFor });
    const testConflicts = createTestConflicts({ db, database, sealer, agents, access, iso, notify: review.notify, keyMissing: integrationKeyMissing, plans: plans.inside, results: results.inside, tellPull });
    const runRecord = createRunRecord({ db, iso, notify: review.notify, plans: plans.inside, results: results.inside, tellPull });
    const applicationSteps = createApplicationStartSteps({ db, database, access, canRead, iso });
    const stepsProposals = createStartStepsProposals({ db, database, sealer, agents, access, canRead, iso, keyMissing: integrationKeyMissing, plans: plans.inside });
    const testRuns = createVerificationRuns({ db, iso, access, canRead, plans: plans.inside, record: runRecord });

    /**
     * Words, and (when allowed) meaning, over the application's indexed issues. Words first: with no indexed rows nothing is
     * embedded. Meaning needs the operator switch, the agents service and an EMBEDDING consent that stands; the typed text then
     * goes to the embedding provider only through the agents service, and never into a log.
     */
    async function searchIndex(applicationId, text) {
        const words = await agentsStore.searchIssues(applicationId, { text });
        if (!words.indexed || !semanticSearch || !agents) return { ...words, semantic: false };
        const consented = await db.transaction(async c => (await c.query("SELECT 1 FROM ai_processing_consents WHERE application_id = $1 AND purpose = 'EMBEDDING' AND withdrawn_at IS NULL LIMIT 1", [applicationId])).rows.length > 0, true);
        const embedded = consented ? await agents.embedQuery(text) : null;
        if (!embedded) return { ...words, semantic: false };
        return { ...(await agentsStore.searchIssues(applicationId, { text, vector: embedded.embedding, model: embedded.model })), semantic: true };
    }

    return {
        /** True when secrets can be stored and used (the deployer has set the encryption key). */
        credentialsReady: !!sealer,

        ...(worker ? { runQueue: createRunQueue({ db, database, sealer, keyMissing: integrationKeyMissing, plans: plans.inside, record: runRecord }) } : {}),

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

        /**
         * Replaces some integrations (for example an expired token, or the Edit application form). A section sent with
         * its secret empty keeps the saved secret for the same destination (withSavedSecrets): it is decrypted here only
         * for the check and the save, and only after the caller is known to be an Author of this application.
         * Returns { saved: false, results } on a failed check.
         */
        async update(applicationId, input, session) {
            const email = actorEmail(session).trim().toLowerCase();
            const id = identifier(applicationId, 'Application');
            if (!sealer) throw integrationKeyMissing();
            const rows = await db.transaction(async c => {
                const app = await application(c, id);
                if (!(await rolesOn(c, id, email)).includes('AUTHOR')) throw forbidden('Only an Author of this application can change its integrations.');
                if (app.archived) throw new InputError('APPLICATION_ARCHIVED', 'This application is archived. Restore it before changing its integrations.', 409);
                return (await c.query('SELECT kind, config, secret_ciphertext, key_id FROM application_integrations WHERE application_id = $1', [id])).rows;
            }, true);
            const saved = Object.fromEntries(rows.map(row => [row.kind, { config: JSON.parse(row.config), open: () => {
                try { return sealer.open({ ciphertext: row.secret_ciphertext, keyId: row.key_id }, id, row.kind); }
                catch { throw new InputError('SECRET_UNREADABLE', `${LABEL[row.kind] ?? row.kind}: the saved secret cannot be read. Enter it again.`, 409); }
            } }]));
            const parsed = integrationsInput(withSavedSecrets(input, saved), { partial: true });
            const stored = { jira: saved.JIRA?.config ?? null, xray: rows.find(row => row.kind === 'XRAY') };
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

        /**
         * The Edit application form: a new name and description. Author on the application, not archived; names stay
         * unique without regard to case, as at registration. Recorded in activity; ids, changes and history are untouched.
         */
        async updateApplication(applicationId, input, session) {
            const email = actorEmail(session).trim().toLowerCase();
            const id = identifier(applicationId, 'Application');
            fields(input ?? {}, ['name', 'description']);
            const name = text(input.name, 'Application name', 100), description = text(input.description, 'Description', 1000, false);
            try {
                return await db.transaction(async c => {
                    await c.query('SELECT id FROM applications WHERE id = $1 FOR UPDATE', [id]);
                    const app = await application(c, id);
                    if (!(await rolesOn(c, id, email)).includes('AUTHOR')) throw forbidden('Only an Author of this application can edit it.');
                    if (app.archived) throw new InputError('APPLICATION_ARCHIVED', 'This application is archived. Restore it before editing it.', 409);
                    const row = (await c.query(`UPDATE applications SET name = $2, normalized_name = $3, description = $4 WHERE id = $1
                        RETURNING id, name, description, repository_url, created_at`, [id, name, name.toLocaleLowerCase('en-US'), description])).rows[0];
                    await c.query('INSERT INTO activity (id, actor, action, entity_id, detail, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
                        [randomUUID(), email, 'APPLICATION_UPDATED', id, app.name === name ? `Updated the description of ${name}` : `Renamed ${app.name} to ${name}`, iso()]);
                    return { application: { id: row.id, name: row.name, description: row.description, repositoryUrl: row.repository_url, createdAt: new Date(row.created_at).toISOString() } };
                });
            } catch (error) {
                if (error?.code === '23505') throw new InputError('DUPLICATE_APPLICATION', 'An application with this name already exists.', 409);
                throw error;
            }
        },

        /**
         * The EMBEDDING consent after registration ({ confirm: true }), for an application registered without it: the same
         * record the registration checkbox writes, with the configured provider and model. Without it nothing is indexed.
         * Author on the application, not archived. Only an explicit true counts. A consent that already stands is returned
         * unchanged (created: false), so a repeated request never records a second one.
         */
        async giveEmbeddingConsent(applicationId, input, session) {
            const email = actorEmail(session).trim().toLowerCase();
            const id = identifier(applicationId, 'Application');
            fields(input ?? {}, ['confirm']);
            if (input?.confirm !== true) throw new InputError('INVALID_FIELD', 'Confirm that this text may be sent to the embedding service.');
            const view = row => ({ provider: row.provider, model: row.model, confirmedBy: row.confirmed_by, confirmedAt: row.confirmed_at });
            return db.transaction(async c => {
                await c.query('SELECT id FROM applications WHERE id = $1 FOR UPDATE', [id]);
                const app = await application(c, id);
                if (!(await rolesOn(c, id, email)).includes('AUTHOR')) throw forbidden('Only an Author of this application can give this consent.');
                if (app.archived) throw new InputError('APPLICATION_ARCHIVED', 'This application is archived. Restore it before giving consent.', 409);
                const standing = (await c.query(`SELECT provider, model, confirmed_by, confirmed_at FROM ai_processing_consents
                    WHERE application_id = $1 AND purpose = 'EMBEDDING' AND withdrawn_at IS NULL ORDER BY confirmed_at DESC LIMIT 1`, [id])).rows[0];
                if (standing) return { created: false, embeddingConsent: view(standing) };
                const at = iso();
                await c.query(`INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at)
                    VALUES ($1, $2, 'EMBEDDING', $3, $4, $5, $6)`, [randomUUID(), id, embeddingProvider, embeddingModel, email, at]);
                await c.query('INSERT INTO activity (id, actor, action, entity_id, detail, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
                    [randomUUID(), email, 'EMBEDDING_CONSENT_GIVEN', id, `Consented to sending Jira, Xray and API-documentation text to ${embeddingProvider} (${embeddingModel}) for indexing`, at]);
                return { created: true, embeddingConsent: { provider: embeddingProvider, model: embeddingModel, confirmedBy: email, confirmedAt: at } };
            });
        },

        /**
         * Issues to choose from when capturing a change. Author on the application. The application's index (the RAG
         * tables) answers first: exact key, words in the title or text, and — only while the EMBEDDING consent stands
         * and the agents service has embeddings on — meaning. Live Jira answers when the index has nothing, fails, or
         * the person asks for it (options.source === 'JIRA'). Preview and create always re-read live Jira.
         */
        async searchJira(applicationId, query, session, options = {}) {
            const email = actorEmail(session).trim().toLowerCase(), id = identifier(applicationId, 'Application');
            await db.transaction(c => access(c, id, email, 'AUTHOR'), true);
            if (typeof query !== 'string' || !query.trim() || query.trim().length > LIMITS.query) throw new InputError('INVALID_FIELD', `Search: enter an issue key or 1–${LIMITS.query} characters.`);
            const direct = options.source === 'JIRA';
            let fallback;
            if (!direct) {
                // Every index search counts, with or without meaning, so the route stays rate-limited as it was; only the Jira fallback uses jira-read.
                await consumeCheck(email, 'index-search', 120);
                try {
                    const found = await searchIndex(id, query.trim());
                    if (found.issues.length) return { issues: found.issues, source: 'INDEX', indexedAt: found.indexedAt, semantic: found.semantic };
                    fallback = found.indexed ? 'NO_MATCH' : 'NO_INDEX';
                } catch (error) {
                    // Never the query text: it is what the person typed.
                    console.error('INDEX_SEARCH_FAILED', error?.code ?? error?.name ?? 'ERROR');
                    fallback = 'INDEX_ERROR';
                }
            }
            await consumeCheck(email, 'jira-read', 60);
            const { reader } = await jiraFor(id);
            return { issues: await reader.search(query), source: 'JIRA', ...(fallback ? { fallback } : {}) };
        },

        /** Reads one issue into a preview only this person can confirm, for ten minutes. Author on the application. */
        async previewJira(applicationId, input, session) {
            const email = actorEmail(session).trim().toLowerCase(), id = identifier(applicationId, 'Application');
            await db.transaction(c => access(c, id, email, 'AUTHOR'), true);
            fields(input, ['issueKey']);
            const key = typeof input.issueKey === 'string' ? input.issueKey.trim().toUpperCase() : '';
            if (!ISSUE_KEY.test(key)) throw new InputError('INVALID_FIELD', 'Issue key: use a key such as VP-184.');
            await consumeCheck(email, 'jira-read', 60);
            const { reader } = await jiraFor(id);
            const snapshot = await reader.issue(key);
            const previewId = randomUUID(), at = now(), expiresAt = at + PREVIEW_MS;
            await db.transaction(async c => {
                // This person's expired, unused previews are no longer useful.
                await c.query('DELETE FROM jira_import_previews WHERE actor = $1 AND used_at IS NULL AND expires_at < $2', [email, at]);
                await c.query(`INSERT INTO jira_import_previews (id, application_id, actor, issue_key, issue_updated, snapshot, snapshot_digest, created_at, expires_at)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [previewId, id, email, snapshot.issueKey, snapshot.issueUpdated, JSON.stringify(snapshot), snapshotDigest(snapshot), new Date(at).toISOString(), expiresAt]);
            });
            return { previewId, expiresAt: new Date(expiresAt).toISOString(), preview: snapshot, notice: 'This is a preview. Nothing is saved until you create the change.' };
        },

        /**
         * Creates a change from the form ({ form }) or from a preview ({ previewId }), with its details, in one
         * transaction. A preview is read from Jira again first: an issue edited since the preview is refused (409).
         * Confirming the same preview again returns the change it created (replayed), never a second change.
         */
        async captureChange(applicationId, input, session, createChange) {
            const email = actorEmail(session).trim().toLowerCase(), id = identifier(applicationId, 'Application');
            await db.transaction(c => access(c, id, email, 'AUTHOR'), true);
            fields(input, ['form', 'previewId']);
            if ((input.form === undefined) === (input.previewId === undefined)) throw new InputError('INVALID_INPUT', 'Send either form or previewId.');
            if (input.form !== undefined) {
                const form = formInput(input.form);
                const at = iso();
                const change = await createChange({ applicationId: id, title: form.title, intent: form.intent, producer: 'UNSPECIFIED' }, session, {
                    within: async (c, created) => { await access(c, id, email, 'AUTHOR'); await writeDetails(c, created.id, form, 'FORM', email, at); },
                });
                return { change, details: { ...form, origin: 'FORM' } };
            }
            const previewId = identifier(input.previewId, 'Preview');
            const replay = async () => {
                const row = (await db.transaction(c => c.query('SELECT change_id FROM change_jira_imports WHERE preview_id = $1 AND application_id = $2 AND imported_by = $3', [previewId, id, email]), true)).rows[0];
                if (!row) throw new InputError('PREVIEW_ALREADY_USED', 'This preview was already used. Preview the issue again.', 409);
                return { changeId: row.change_id, replayed: true };
            };
            const saved = (await db.transaction(c => c.query('SELECT * FROM jira_import_previews WHERE id = $1', [previewId]), true)).rows[0];
            if (!saved || saved.actor !== email || saved.application_id !== id) throw new InputError('PREVIEW_NOT_FOUND', 'Preview not found for you and this application. Preview the issue again.', 404);
            if (saved.used_at) return replay();
            if (Number(saved.expires_at) <= now()) throw new InputError('PREVIEW_EXPIRED', 'This preview expired. Preview the issue again.', 409);
            const snapshot = JSON.parse(saved.snapshot);
            if (snapshotDigest(snapshot) !== saved.snapshot_digest) throw new InputError('PREVIEW_INTEGRITY_FAILED', 'The saved preview is not valid. Preview the issue again.', 409);
            // Revalidated: the issue must be exactly as previewed.
            await consumeCheck(email, 'jira-read', 60);
            const { reader } = await jiraFor(id);
            const live = await reader.issue(snapshot.issueKey);
            if (live.issueUpdated !== snapshot.issueUpdated || snapshotDigest(live) !== saved.snapshot_digest)
                throw new InputError('JIRA_ISSUE_CHANGED', `${snapshot.issueKey} changed in Jira after the preview. Preview it again.`, 409);
            const at = iso();
            try {
                const change = await createChange({ applicationId: id, title: snapshot.title, intent: snapshot.intent, producer: 'UNSPECIFIED' }, session, {
                    within: async (c, created) => {
                        const row = (await c.query('SELECT * FROM jira_import_previews WHERE id = $1 FOR UPDATE', [previewId])).rows[0];
                        if (row.used_at) throw new Replay();
                        if (Number(row.expires_at) <= now()) throw new InputError('PREVIEW_EXPIRED', 'This preview expired. Preview the issue again.', 409);
                        await access(c, id, email, 'AUTHOR');
                        await c.query('UPDATE jira_import_previews SET used_at = $1 WHERE id = $2', [at, previewId]);
                        await writeDetails(c, created.id, snapshot, 'JIRA', email, at);
                        await c.query(`INSERT INTO change_jira_imports (change_id, application_id, preview_id, issue_key, issue_updated, snapshot, snapshot_digest, imported_by, imported_at)
                            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [created.id, id, previewId, snapshot.issueKey, snapshot.issueUpdated, saved.snapshot, saved.snapshot_digest, email, at]);
                    },
                });
                return { change, details: { changeType: snapshot.changeType, components: snapshot.components, acceptanceCriteria: snapshot.acceptanceCriteria,
                    linkedIssueKeys: snapshot.linkedIssueKeys, origin: 'JIRA', issueKey: snapshot.issueKey } };
            } catch (error) {
                if (error instanceof Replay) return replay();
                throw error;
            }
        },

        // PR evaluation (runs.mjs): open pull requests, evaluate, read, events, cancel.
        listPulls: (applicationId, session) => runs.listPulls(applicationId, session),
        evaluate: (changeId, input, session, createRevision) => runs.evaluate(changeId, input, session, createRevision),
        getEvaluation: (evaluationId, session) => runs.get(evaluationId, session),
        evaluationEvents: (evaluationId, after, session) => runs.events(evaluationId, after, session),
        cancelEvaluation: (evaluationId, session) => runs.cancel(evaluationId, session),
        // Versions (versions.mjs): the change's versions, and which one is active.
        listVersions: (changeId, session) => versions.list(changeId, session),
        activateVersion: (evaluationId, input, session) => versions.activate(evaluationId, input, session),

        // Indexing (indexing.mjs): ask the agents service for a pass; read what ran.
        agentsConfigured: indexing.configured,
        requestIndex: (applicationId, input, session, trigger) => indexing.request(applicationId, input, session, trigger),
        indexStatus: (applicationId, session) => indexing.status(applicationId, session),
        // The agents workflow: start a run after Evaluate; the agents service publishes back with the service token.
        requestRun: (evaluationId, session) => indexing.requestRun(evaluationId, session).catch(async error => {
            await runs.notStarted(evaluationId).catch(() => {});
            throw error;
        }),
        verifyServiceToken: header => indexing.verifyServiceToken(header),
        publish: (evaluationId, input, addGeneratedObligations) => publishing.publish(evaluationId, input, addGeneratedObligations),
        // The agents service's PostgreSQL reads and writes (agents-store.mjs, P-32), behind the internal routes.
        agentsStore,
        policyMappingResults,
        coverageResults: { save: coverage.save, fail: coverage.fail },
        conflictCheckResults: { save: testConflicts.save, fail: testConflicts.fail },
        startStepsProposalResults: { save: stepsProposals.save, fail: stepsProposals.fail },

        // Authority review (review.mjs) and notifications.
        reviewView: (evaluationId, session) => review.get(evaluationId, session),
        reviewAct: (evaluationId, obligationId, input, session, transition) => review.act(evaluationId, obligationId, input, session, transition),
        reviewSubmitAll: (evaluationId, input, session, transitionIn) => review.submitAll(evaluationId, input, session, transitionIn),
        addManualObligation: (evaluationId, input, session, addGeneratedObligations) => review.addManual(evaluationId, input, session, addGeneratedObligations),
        // The agents' speculated ideas (speculation.mjs): an Author dismisses one or submits it.
        dismissSpeculation: (evaluationId, speculationId, input, session) => speculation.dismiss(evaluationId, speculationId, input, session),
        submitSpeculation: (evaluationId, speculationId, input, session, repository) => speculation.submit(evaluationId, speculationId, input, session, repository),
        notifications: session => review.notifications(session),
        owningEvaluation: obligationId => review.owningEvaluation(obligationId),
        markNotificationRead: (notificationId, session) => review.markRead(notificationId, session),

        // The frozen obligation set (freeze.mjs).
        freeze: (evaluationId, input, session) => freezing.freeze(evaluationId, input, session),
        frozenSet: (setId, session) => freezing.get(setId, session),
        // Verification of a frozen set, step 1: policy mapping (policy-mapping.mjs).
        startVerification: (setId, input, session) => policyMapping.start(setId, input, session),
        verification: (setId, session) => policyMapping.view(setId, session),
        startCoverage: (setId, input, session) => coverage.start(setId, input, session),
        coverage: (setId, session) => coverage.view(setId, session),
        // Verification, step 3: the plan and its approval (verification-plan.mjs).
        verificationPlans: (setId, session) => plans.view(setId, session),
        makeVerificationPlan: (setId, input, session) => plans.make(setId, input, session),
        changeVerificationPlan: (planId, input, session) => plans.change(planId, input, session),
        approveVerificationPlan: (planId, input, session) => plans.approve(planId, input, session),
        // How the execution worker starts an application (application-start-steps.mjs).
        startSteps: (applicationId, session) => applicationSteps.view(applicationId, session),
        approveStartSteps: (applicationId, input, session) => applicationSteps.approve(applicationId, input, session),
        startStepsProposals: (setId, session) => stepsProposals.view(setId, session),
        askForStartSteps: (setId, input, session) => stepsProposals.ask(setId, input, session),
        // Verification, step 5: running an approved plan's tests (verification-runs.mjs); the execution worker takes them.
        verificationRuns: (setId, session) => testRuns.view(setId, session),
        verificationRun: (runId, session) => testRuns.one(runId, session),
        startVerificationRun: (planId, input, session) => testRuns.start(planId, input, session),
        syncVerificationRun: (runId, input, session) => testRuns.sync(runId, input, session),
        cancelVerificationRun: (runId, input, session) => testRuns.cancel(runId, input, session),

        verificationResults: (setId, session) => results.view(setId, session),
        verificationResult: (resultId, session) => results.one(resultId, session),
        verificationResultRecord: (resultId, session) => results.record(resultId, session),
        askAboutTest: (resultId, input, session) => testConflicts.ask(resultId, input, session),
        answerTestConflict: (conflictId, input, session) => testConflicts.answer(conflictId, input, session),
        checkVerificationAgain: (setId, input, session) => policyMapping.checkAgain(setId, input, session),
        submitVerificationRound: (roundId, input, session) => policyMapping.submit(roundId, input, session),

        /**
         * How many active accounts hold POLICY_AUTHORITY on each application that has any, for the Workspace page's
         * counts (P-13). Only counts: who holds the role stays on the operator's role list. A disabled account does not
         * count, as it cannot decide.
         */
        policyAuthorityCounts: () => db.transaction(async c => new Map((await c.query(`SELECT r.application_id, count(*)::int AS n
            FROM application_roles r JOIN workspace_users u ON u.id = r.user_id
            WHERE r.role = 'POLICY_AUTHORITY' AND u.status = 'ACTIVE' GROUP BY r.application_id`)).rows.map(r => [r.application_id, r.n])), true),

        /**
         * The applications whose own source (the development repository) was saved at registration and can still be
         * used, for the Workspace page's cards. The same rule as `get`: a token sealed under another key is not usable.
         * Ids only, never a repository or a token.
         */
        githubSourceApplications: () => db.transaction(async c => new Set((await c.query(`SELECT application_id, key_id
            FROM application_integrations WHERE kind = 'GITHUB_DEVELOPMENT' AND status = 'OK'`)).rows
            .filter(row => !sealer || row.key_id === sealer.keyId).map(row => row.application_id)), true),

        close: async () => { await agentsStore.close(); await db.close(); },
    };
}
