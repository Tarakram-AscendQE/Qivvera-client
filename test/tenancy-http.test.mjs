/**
 * Mandatory: the web server serves the tenant named by QIVVERA_TENANT. Each test starts the real entry point
 * (backend/server/start.mjs) in its own process, against a database with two tenants.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { scryptSync } from 'node:crypto';
import { emptyTestDatabase } from './postgres-test-database.mjs';
import { openDatabase } from '../backend/server/workflow-store.mjs';
import { provisionTenant } from '../backend/server/tenancy/provision.mjs';
import { openTenantRegistry } from '../backend/server/tenancy/registry.mjs';
import { openAccountRepository } from '../backend/server/accounts/repository.mjs';
import { openWorkflowRepository } from '../backend/server/workflow-repository.mjs';

const password = 'synthetic-http-password-1', author = { email: 'author@example.test', roles: ['AUTHOR'] };
const freePort = () => new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

/** Starts start.mjs with only these settings. Resolves once it listens, or with its exit code if it stops. */
async function startServer(t, database, env = {}) {
    const port = await freePort(), origin = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, ['backend/server/start.mjs'], { stdio: ['ignore', 'pipe', 'pipe'], env: {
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
    return { exitCode, output: () => output, call, login };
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
