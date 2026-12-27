/**
 * Indexing, as the backend sees it (spec §2, T21): ask the agents service for a pass, and show what ran.
 *
 * - The tenant comes from the server side (the served tenant's context, or the database handle's fixed schema),
 *   never from the request.
 * - Check order: application (404) → Author role (403) → archived (409) → input → rate limit → agents configured
 *   (503) → decrypt → one request to the agents service. Nobody without access causes a decryption or a request.
 * - Secrets are decrypted for that one request and travel only in its body, to the fixed agents address.
 * - Embeddings are allowed only while the application's EMBEDDING consent stands (not withdrawn); the agents
 *   service also needs its own switch (Q7).
 */
import { fields, identifier, actorEmail, InputError } from '../workflow-input.mjs';
import { optionalTenant } from '../tenancy/context.mjs';

const TARGETS = ['CODE_GRAPH', 'POLICY_GRAPH', 'API_DOCS', 'JIRA', 'XRAY', 'AUTOMATION_GRAPH'];
const TRIGGERS = ['REGISTRATION', 'MANUAL'];

/** The tenant slug for this request: the served tenant, else the handle's own tenant schema. */
export function tenantSlug(database) {
    const tenant = optionalTenant();
    if (tenant?.slug) return tenant.slug;
    const schema = database?.schema;
    if (typeof schema === 'string' && /^tenant_[a-z][a-z0-9_]{1,40}$/.test(schema)) return schema.slice('tenant_'.length);
    throw new Error('TENANT_CONTEXT_REQUIRED');
}

/** The secret of a tenant-level store binding is sealed for that tenant and kind only. */
export const storeSecretScope = (slug, kind) => [`tenant:${slug}`, `STORE_${kind}`];

/**
 * @param deps { db, database, sealer, agents, access, canRead, consumeCheck, keyMissing }
 *   agents is agentsClient(config) or null when the deployment has none.
 */
export function createIndexing({ db, database, sealer, agents, access, canRead, consumeCheck, keyMissing }) {
    async function integrations(c, applicationId) {
        const rows = (await c.query(`SELECT kind, config, secret_ciphertext, key_id FROM application_integrations
            WHERE application_id = $1 AND kind IN ('GITHUB_DEVELOPMENT', 'GITHUB_POLICIES', 'GITHUB_AUTOMATION', 'JIRA', 'XRAY')`, [applicationId])).rows;
        return Object.fromEntries(rows.map(r => [r.kind, { config: JSON.parse(r.config), sealed: { ciphertext: r.secret_ciphertext, keyId: r.key_id } }]));
    }

    async function load(c, id) {
        const stores = (await c.query("SELECT kind, config, secret_ciphertext, key_id FROM store_bindings WHERE scope = 'TENANT'")).rows;
        return {
            rows: await integrations(c, id),
            graph: stores.find(s => s.kind === 'GRAPH') ?? null,
            vector: stores.find(s => s.kind === 'VECTOR') ?? null,
            consent: (await c.query("SELECT 1 FROM ai_processing_consents WHERE application_id = $1 AND purpose = 'EMBEDDING' AND withdrawn_at IS NULL LIMIT 1", [id])).rows.length > 0,
        };
    }

    /** The served tenant, the application's sources and (decrypted for this one request) their secrets and stores. */
    function sourcesBody(id, { rows, graph, vector, consent }) {
        const dev = rows.GITHUB_DEVELOPMENT;
        if (!dev) throw new InputError('GITHUB_DEVELOPMENT_NOT_CONFIGURED', 'This application has no development repository.', 409);
        if (!sealer) throw keyMissing();
        const open = kind => sealer.open(rows[kind].sealed, id, kind);
        const slug = tenantSlug(database);
        const body = {
            tenant: slug, embeddingsAllowed: consent,
            development: { repository: dev.config.repository, defaultBranch: dev.config.defaultBranch, ...(dev.config.apiSpecPath ? { apiSpecPath: dev.config.apiSpecPath } : {}),
                // An uploaded or pasted OpenAPI document travels with the request, like the secrets: only for this run.
                ...(dev.config.apiSpec ? { apiSpec: { source: dev.config.apiSpec.source, name: dev.config.apiSpec.name, text: dev.config.apiSpec.text } } : {}) },
            secrets: { githubDevelopment: open('GITHUB_DEVELOPMENT') },
        };
        if (rows.GITHUB_POLICIES) {
            body.policies = { repository: rows.GITHUB_POLICIES.config.repository, defaultBranch: rows.GITHUB_POLICIES.config.defaultBranch };
            body.secrets.githubPolicies = open('GITHUB_POLICIES');
        }
        if (rows.GITHUB_AUTOMATION) {
            body.automation = { repository: rows.GITHUB_AUTOMATION.config.repository, defaultBranch: rows.GITHUB_AUTOMATION.config.defaultBranch };
            body.secrets.githubAutomation = open('GITHUB_AUTOMATION');
        }
        if (rows.JIRA) {
            const j = rows.JIRA.config;
            body.jira = { site: new URL(j.siteUrl).hostname, email: j.email, projectKeys: j.projectKeys, mapping: j.mapping };
            body.secrets.jiraApiToken = open('JIRA');
        }
        if (rows.XRAY && rows.JIRA) {
            body.xray = { region: rows.XRAY.config.region, clientId: rows.XRAY.config.clientId };
            body.secrets.xrayClientSecret = open('XRAY');
        }
        if (graph) {
            const config = JSON.parse(graph.config);
            body.graphStore = { uri: config.uri, user: config.user, database: config.database ?? 'neo4j',
                password: sealer.open({ ciphertext: graph.secret_ciphertext, keyId: graph.key_id }, ...storeSecretScope(slug, 'GRAPH')) };
        }
        // Agents may query the RAG collections when the tenant has a read-only login. The backend runs those queries
        // itself (P-32): the login's password never leaves it.
        body.queryDb = !!vector?.secret_ciphertext;
        return body;
    }

    return {
        configured: !!agents,
        verifyServiceToken: header => !!agents && agents.verify(header),

        /**
         * Starts an evaluation's run on the agents service, right after Evaluate (best effort: the evaluation is saved
         * either way and its page shows what happened). The model is the one the author confirmed for this evaluation.
         */
        async requestRun(evaluationId, session) {
            const email = actorEmail(session).trim().toLowerCase(), eid = identifier(evaluationId, 'Evaluation');
            if (!agents) throw new InputError('AGENTS_NOT_CONFIGURED', 'This deployment has no agents service.', 503);
            const { evaluation, loaded, change, openrouter } = await db.transaction(async c => {
                const evaluation = (await c.query('SELECT * FROM evaluations WHERE id = $1', [eid])).rows[0];
                if (!evaluation) throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
                await access(c, evaluation.application_id, email, 'AUTHOR', 'evaluate pull requests');
                const change = (await c.query(`SELECT c.title, c.intent, d.acceptance_criteria, d.components FROM changes c
                    LEFT JOIN change_details d ON d.change_id = c.id WHERE c.id = $1`, [evaluation.change_id])).rows[0];
                const openrouter = (await c.query("SELECT secret_ciphertext, key_id FROM application_integrations WHERE application_id = $1 AND kind = 'OPENROUTER'",
                    [evaluation.application_id])).rows[0];
                return { evaluation, loaded: await load(c, evaluation.application_id), change, openrouter };
            }, true);
            if (!openrouter) throw new InputError('OPENROUTER_NOT_CONFIGURED', 'This application has no OpenRouter key.', 409);
            const list = value => { try { const v = JSON.parse(value ?? '[]'); return Array.isArray(v) ? v.map(String).slice(0, 50) : []; } catch { return []; } };
            const sources = sourcesBody(evaluation.application_id, loaded);
            // A run never reads tests (P-36), so the automation repository and its token are not sent.
            delete sources.automation;
            delete sources.secrets.githubAutomation;
            const body = { ...sources, applicationId: evaluation.application_id, pullNumber: Number(evaluation.pull_number),
                headSha: evaluation.head_sha, model: evaluation.llm_model,
                change: { title: change?.title ?? '', intent: change?.intent ?? '', acceptanceCriteria: list(change?.acceptance_criteria), components: list(change?.components) } };
            body.secrets.openrouterApiKey = sealer.open({ ciphertext: openrouter.secret_ciphertext, keyId: openrouter.key_id }, evaluation.application_id, 'OPENROUTER');
            return agents.requestRun(eid, body);
        },

        async request(applicationId, input, session, trigger = 'MANUAL') {
            const email = actorEmail(session).trim().toLowerCase(), id = identifier(applicationId, 'Application');
            if (!TRIGGERS.includes(trigger)) throw new Error('INDEX_TRIGGER_INVALID');
            const loaded = await db.transaction(async c => {
                await access(c, id, email, 'AUTHOR', 'start indexing');
                return load(c, id);
            }, true);
            fields(input ?? {}, ['targets']);
            const targets = input?.targets === undefined ? TARGETS : input.targets;
            if (!Array.isArray(targets) || !targets.length || targets.some(t => !TARGETS.includes(t)) || new Set(targets).size !== targets.length)
                throw new InputError('INVALID_FIELD', `targets: some of ${TARGETS.join(', ')}, each once.`);
            await consumeCheck(email, 'index-request', 10);
            if (!agents) throw new InputError('AGENTS_NOT_CONFIGURED', 'Indexing is not available: this deployment has no agents service.', 503);
            if (!sealer) throw keyMissing();
            const body = { trigger, targets, ...sourcesBody(id, loaded) };
            delete body.queryDb;   // only runs query the collections
            await agents.requestIndex(id, body);
            return { requested: true, targets, embeddingsAllowed: loaded.consent, graphStore: !!loaded.graph };
        },

        /** The latest run of each target, the last 20 runs and the cursors' versions. Any role on the application. */
        async status(applicationId, session) {
            const email = actorEmail(session).trim().toLowerCase(), id = identifier(applicationId, 'Application');
            return db.transaction(async c => {
                const app = await canRead(c, id, email);
                const columns = `id, evaluation_id, trigger, target, status, from_version, to_version, items_added, items_updated, items_removed,
                    failure_code, note, started_at, finished_at`;
                const view = r => ({ id: r.id, evaluationId: r.evaluation_id, trigger: r.trigger, target: r.target, status: r.status, fromVersion: r.from_version,
                    toVersion: r.to_version, added: Number(r.items_added), updated: Number(r.items_updated), removed: Number(r.items_removed),
                    failureCode: r.failure_code, note: r.note, startedAt: r.started_at, finishedAt: r.finished_at });
                const runs = (await c.query(`SELECT ${columns} FROM index_runs WHERE application_id = $1 ORDER BY started_at DESC, id DESC LIMIT 20`, [id])).rows.map(view);
                // Each target's own latest run, however old (not only among the last 20).
                const newest = (await c.query(`SELECT DISTINCT ON (target) ${columns} FROM index_runs WHERE application_id = $1
                    ORDER BY target, started_at DESC, id DESC`, [id])).rows.map(view);
                const latest = TARGETS.map(target => newest.find(r => r.target === target) ?? { target, status: 'NEVER' });
                return { applicationId: id, agentsConfigured: !!agents, myRoles: app.roles, targets: latest, runs };
            }, true);
        },
    };
}
