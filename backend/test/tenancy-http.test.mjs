/**
 * Mandatory: the web server serves the tenant named by QIVVERA_TENANT. Each test starts the real entry point
 * (backend/server/start.mjs) in its own process, against a database with two tenants.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { scryptSync, createHmac, randomUUID } from 'node:crypto';
import { emptyTestDatabase } from './postgres-test-database.mjs';
import { openDatabase } from '../server/workflow-store.mjs';
import { provisionTenant } from '../server/tenancy/provision.mjs';
import { openTenantRegistry } from '../server/tenancy/registry.mjs';
import { openAccountRepository } from '../server/accounts/repository.mjs';
import { openWorkflowRepository } from '../server/workflow-repository.mjs';

const password = 'synthetic-http-password-1', author = { email: 'author@example.test', roles: ['AUTHOR'] };
const freePort = () => new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

/** Starts start.mjs with only these settings. Resolves once it listens, or with its exit code if it stops. */
async function startServer(t, database, env = {}) {
    const port = await freePort(), origin = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, ['server/start.mjs'], { stdio: ['ignore', 'pipe', 'pipe'], env: {
        PATH: process.env.PATH, NODE_ENV: 'development', HOST: '127.0.0.1', PORT: String(port), PUBLIC_ORIGIN: origin,
        DATABASE_URL: database.connectionString, DATABASE_SSL_MODE: 'disable', QIVVERA_MIGRATE_LOCAL: 'false', ...env } });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const exited = new Promise(resolve => child.on('exit', code => resolve(code)));
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await exited; } });
    let poll, limit;
    const listening = new Promise(resolve => { poll = setInterval(() => { if (output.includes(' started.')) resolve(null); }, 25); });
    const stuck = new Promise((_, reject) => { limit = setTimeout(() => reject(new Error('SERVER_NEITHER_STARTED_NOR_EXITED: ' + output.slice(-400))), 20000); });
    let exitCode;
    try { exitCode = await Promise.race([exited, listening, stuck]); }
    finally { clearInterval(poll); clearTimeout(limit); }
    const call = (session, path, method = 'GET', body) => fetch(origin + path, { method, headers: { Origin: origin, 'Content-Type': 'application/json',
        ...(session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrfToken } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const login = async email => {
        const res = await call(null, '/api/session', 'POST', { email, password });
        assert.equal(res.status, 200, await res.clone().text());
        return { cookie: res.headers.get('set-cookie').split(';')[0], ...await res.json() };
    };
    const raw = (path, init) => fetch(origin + path, init);
    return { exitCode, output: () => output, call, login, raw };
}

/** Tenants acme and beta at schema 9, each with one application and one account. */
async function twoTenants(t) {
    const database = await emptyTestDatabase();
    for (const slug of ['acme', 'beta']) {
        await provisionTenant(database, { slug, displayName: slug, createdBy: 'operator:test' });
        const options = { ...database, schema: 'tenant_' + slug };
        const accounts = await openAccountRepository(options), workflow = await openWorkflowRepository(options);
        try {
            await accounts.create({ email: author.email, roles: author.roles, password }, 'operator:test');
            await workflow.createApplication({ name: 'Only in ' + slug }, author);
        } finally { await accounts.close(); await workflow.close(); }
    }
    const platform = await openDatabase({ ...database, schema: 'platform' });
    t.after(() => platform.close());
    const sql = (text, params = []) => platform.transaction(async c => (await c.query(text, params)).rows);
    return { database, sql };
}

test('tenancy HTTP / the server serves only QIVVERA_TENANT: its data, its accounts, never the other tenant', async (t) => {
    const { database } = await twoTenants(t);
    const server = await startServer(t, database, { QIVVERA_TENANT: 'acme' });
    assert.equal(server.exitCode, null, server.output());
    assert.equal((await server.call(null, '/healthz')).status, 200);
    const session = await server.login(author.email);
    const names = (await (await server.call(session, '/api/applications')).json()).map(a => a.name);
    assert.deepEqual(names, ['Only in acme']);
    assert.equal((await server.call(session, '/api/applications', 'POST', { name: 'Written through acme' })).status, 201);
    const beta = await openWorkflowRepository({ ...database, schema: 'tenant_beta' });
    t.after(() => beta.close());
    assert.deepEqual((await beta.listApplications()).map(a => a.name), ['Only in beta']);
});

test('tenancy HTTP / a change of another tenant cannot be deleted or restored', async (t) => {
    const { database } = await twoTenants(t);
    const beta = await openWorkflowRepository({ ...database, schema: 'tenant_beta' });
    t.after(() => beta.close());
    const [application] = await beta.listApplications();
    const change = await beta.createChange({ applicationId: application.id, title: 'Belongs to beta', intent: 'Stays.', sourceRevision: 'a'.repeat(40) }, author);
    const server = await startServer(t, database, { QIVVERA_TENANT: 'acme' });
    assert.equal(server.exitCode, null, server.output());
    const session = await server.login(author.email);
    for (const action of ['archive', 'restore']) {
        const res = await server.call(session, `/api/changes/${change.id}/${action}`, 'POST', { reason: 'not yours' });
        assert.equal(res.status, 404, action);
        assert.equal((await res.json()).error, 'CHANGE_NOT_FOUND');
    }
    assert.equal((await beta.getChange(change.id)).archived, false);
    assert.deepEqual((await beta.listActivity()).filter(a => a.action.startsWith('CHANGE_ARCHIV') || a.action === 'CHANGE_RESTORED'), []);
});

test('tenancy HTTP / an out-of-date tenant gets 503 on every request and works again after migrate, without a restart', async (t) => {
    const { database, sql } = await twoTenants(t);
    await sql("INSERT INTO tenant_acme.qivvera_migrations (version, checksum, applied_at) VALUES (10, 'future', 'now')");
    const server = await startServer(t, database, { QIVVERA_TENANT: 'acme' });
    assert.equal(server.exitCode, null, server.output());
    assert.match(server.output(), /TENANT_SCHEMA_OUT_OF_DATE: tenant acme \(tenant_acme\)/);
    for (const [path, method] of [['/', 'GET'], ['/api/session', 'POST'], ['/api/applications', 'GET']]) {
        const res = await server.call(null, path, method, method === 'POST' ? { email: author.email, password } : undefined);
        assert.equal(res.status, 503, path);
        assert.equal((await res.json()).error, 'TENANT_SCHEMA_OUT_OF_DATE');
    }
    assert.equal((await server.call(null, '/healthz')).status, 200, 'the process itself is alive');
    await sql('DELETE FROM tenant_acme.qivvera_migrations WHERE version = 10');
    const session = await server.login(author.email);
    assert.equal((await server.call(session, '/api/applications')).status, 200);
});

test('tenancy HTTP / startup stops for a missing, unknown, suspended or unprovisioned tenant', async (t) => {
    const { database, sql } = await twoTenants(t);
    const registry = await openTenantRegistry(database);
    t.after(() => registry.close());
    await registry.create({ slug: 'gamma', displayName: 'gamma', createdBy: 'operator:test' });
    await sql("UPDATE platform.tenants SET status = 'SUSPENDED' WHERE slug = 'beta'");
    for (const [tenant, code] of [[undefined, 'TENANT_REQUIRED'], ['delta', 'TENANT_NOT_FOUND'], ['beta', 'TENANT_SUSPENDED'],
        ['gamma', 'TENANT_NOT_READY'], ['Bad', 'TENANT_SLUG_INVALID']]) {
        const server = await startServer(t, database, tenant ? { QIVVERA_TENANT: tenant } : {});
        assert.equal(server.exitCode, 1, `${tenant}: ${server.output()}`);
        assert.match(server.output(), new RegExp(code), String(tenant));
    }
});

test('tenancy HTTP / startup stops for an unadopted database or a missing platform schema', async (t) => {
    const unadopted = await emptyTestDatabase();
    const db = await openDatabase({ ...unadopted, schema: 'platform' });
    t.after(() => db.close());
    await db.transaction(c => c.exec('CREATE TABLE public.qivvera_migrations (version INTEGER PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)'));
    const first = await startServer(t, unadopted, { QIVVERA_TENANT: 'acme' });
    assert.equal(first.exitCode, 1); assert.match(first.output(), /ADOPTION_REQUIRED/);
    const second = await startServer(t, await emptyTestDatabase(), { QIVVERA_TENANT: 'acme' });
    assert.equal(second.exitCode, 1); assert.match(second.output(), /PLATFORM_MIGRATION_REQUIRED/);
});

test('tenancy HTTP / local review mode creates and serves tenant local when none is named', async (t) => {
    const database = await emptyTestDatabase();
    // Test-only stable salt, in the configured-account format scrypt:<32 hex salt>:<128 hex key>.
    const salt = 'a'.repeat(32), passwordHash = `scrypt:${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
    const accounts = JSON.stringify([{ email: author.email, roles: author.roles, passwordHash }]);
    const server = await startServer(t, database, { QIVVERA_MIGRATE_LOCAL: 'true', QIVVERA_ACCOUNTS_JSON: accounts });
    assert.equal(server.exitCode, null, server.output());
    const session = await server.login(author.email);
    assert.equal((await server.call(session, '/api/applications', 'POST', { name: 'Local' })).status, 201);
    const registry = await openTenantRegistry(database);
    t.after(() => registry.close());
    assert.deepEqual(await registry.findBySlug('local').then(x => [x.schemaName, x.provisioning]), ['tenant_local', 'READY']);
});

const webhookSecret = 'tenancy-webhook-secret-' + 'z'.repeat(32);
const webhooks = { QIVVERA_GITHUB_INTAKE_ENABLED: 'true', QIVVERA_GITHUB_WEBHOOK_SECRET: webhookSecret,
    QIVVERA_GITHUB_REPOSITORIES_JSON: JSON.stringify([{ id: 'configured-repo', owner: 'example', repo: 'testrepo', repositoryId: 12345,
        applicationId: randomUUID(), tokenEnv: 'SOURCE_TOKEN' }]) };
/** Delivers like GitHub: no session or Origin, only the signed raw body. */
const deliver = (server, id) => {
    const body = JSON.stringify({ zen: 'Keep it logically awesome.', hook_id: 1 });
    return server.raw('/api/github/webhook', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-github-event': 'ping',
        'x-github-delivery': id, 'x-hub-signature-256': 'sha256=' + createHmac('sha256', webhookSecret).update(body).digest('hex') } });
};

test('tenancy HTTP / webhook deliveries land only in QIVVERA_WEBHOOK_TENANT, and a redelivery is still a duplicate', async (t) => {
    const { database, sql } = await twoTenants(t);
    const server = await startServer(t, database, { QIVVERA_TENANT: 'acme', QIVVERA_WEBHOOK_TENANT: 'beta', ...webhooks });
    assert.equal(server.exitCode, null, server.output());
    const id = randomUUID();
    const first = await deliver(server, id), again = await deliver(server, id);
    assert.deepEqual([first.status, again.status], [200, 200]);
    assert.equal((await first.json()).received, true);
    assert.deepEqual(await sql(`SELECT (SELECT count(*)::int FROM tenant_beta.github_webhook_deliveries WHERE delivery_id = $1) AS beta,
        (SELECT count(*)::int FROM tenant_acme.github_webhook_deliveries) AS acme`, [id]), [{ beta: 1, acme: 0 }]);
});

test('tenancy HTTP / enabled webhooks with no webhook tenant, or an unknown one, stop startup', async (t) => {
    const { database } = await twoTenants(t);
    const unnamed = await startServer(t, database, { QIVVERA_TENANT: 'acme', ...webhooks });
    assert.equal(unnamed.exitCode, 1); assert.match(unnamed.output(), /WEBHOOK_TENANT_REQUIRED/);
    const unknown = await startServer(t, database, { QIVVERA_TENANT: 'acme', QIVVERA_WEBHOOK_TENANT: 'gamma', ...webhooks });
    assert.equal(unknown.exitCode, 1); assert.match(unknown.output(), /TENANT_NOT_FOUND/);
});
