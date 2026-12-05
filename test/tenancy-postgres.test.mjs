/** Mandatory: the tenant schema switch on real PostgreSQL. Every test gets its own disposable database. */
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { withTenant } from '../backend/server/tenancy/context.mjs';
import { migratePlatform, requirePlatform } from '../backend/server/tenancy/migration.mjs';
import { openTenantRegistry } from '../backend/server/tenancy/registry.mjs';
import { provisionTenant } from '../backend/server/tenancy/provision.mjs';
import { requireTenantSchema } from '../backend/server/tenancy/tenant-schema.mjs';
import { openDatabase, migrateDatabase, requireSchema } from '../backend/server/workflow-store.mjs';
import { emptyTestDatabase, testDatabase } from './postgres-test-database.mjs';
import { tablesInPublic, prepareTenantDatabase } from './postgres-fixture-database.mjs';
import { setup as setupAssurance } from './assurance-helpers.mjs';
import { openWorkflowRepository } from '../backend/server/workflow-repository.mjs';
import { openAccountRepository } from '../backend/server/accounts/repository.mjs';
import { createTenantGate } from '../backend/server/tenancy/gate.mjs';
import { openAssuranceRepository } from '../backend/server/assurance/repository.mjs';
import { openResolutionRepository } from '../backend/server/resolution/repository.mjs';
import { openIntakeRepository } from '../backend/server/intake/repository.mjs';
import { openPrAssuranceService } from '../backend/server/pr-assurance/service.mjs';
import { openPrAssuranceRepository } from '../backend/server/pr-assurance/repository.mjs';
import { loadBundledSnapshots } from '../backend/server/pr-assurance/rules.mjs';

const alpha = { id: 'a1', slug: 'alpha', schemaName: 'tenant_alpha' };
const beta = { id: 'b1', slug: 'beta', schemaName: 'tenant_beta' };

/**
 * A fresh database with the given schemas, an inspection handle and a way to open more handles. The inspection
 * handle is fixed to the platform schema: it needs no tenant, so every query through it names its schema.
 */
async function setup(t, schemas = []) {
    const options = await emptyTestDatabase();
    const handles = [];
    const open = async (extra = {}) => { const db = await openDatabase({ ...options, ...extra }); handles.push(db); return db; };
    const registry = async (extra = {}) => { const r = await openTenantRegistry({ ...options, ...extra }); handles.push(r); return r; };
    t.after(async () => { for (const db of handles) await db.close(); });
    const plain = await open({ schema: 'platform' });
    for (const schema of schemas) await plain.transaction(c => c.exec(`CREATE SCHEMA ${schema}`));
    return { plain, open, registry, options };
}
const rows = (db, sql, readOnly = false) => db.transaction(async c => (await c.query(sql)).rows, readOnly);

test('tenancy postgres / data written in one tenant schema cannot be read from another', async (t) => {
    const { plain, open } = await setup(t, ['tenant_alpha', 'tenant_beta']);
    const alphaDb = await open({ schema: 'tenant_alpha' }), betaDb = await open({ schema: 'tenant_beta' });
    await alphaDb.transaction(async c => { await c.exec('CREATE TABLE notes (body TEXT NOT NULL)'); await c.query('INSERT INTO notes VALUES ($1)', ['alpha secret']); });
    await betaDb.transaction(c => c.exec('CREATE TABLE notes (body TEXT NOT NULL)'));
    assert.deepEqual(await rows(betaDb, 'SELECT body FROM notes'), []);
    assert.deepEqual(await rows(alphaDb, 'SELECT body FROM notes'), [{ body: 'alpha secret' }]);
    assert.deepEqual(await rows(plain, 'SELECT body FROM tenant_alpha.notes'), [{ body: 'alpha secret' }]);
    assert.deepEqual(await rows(plain, "SELECT to_regclass('public.notes') AS t"), [{ t: null }]);
});

test('tenancy postgres / withTenant on a shared handle sees only that schema, never public', async (t) => {
    const { plain, open } = await setup(t, ['tenant_alpha']);
    const shared = await open();
    await plain.transaction(c => c.exec('CREATE TABLE public.only_public (x INTEGER)'));
    for (const readOnly of [false, true]) {
        const path = await withTenant(alpha, () => rows(shared, "SELECT array_to_string(current_schemas(false), ',') AS s", readOnly));
        assert.deepEqual(path, [{ s: 'tenant_alpha' }]);
        await assert.rejects(withTenant(alpha, () => rows(shared, 'SELECT x FROM only_public', readOnly)), { code: '42P01' });
    }
});

test('tenancy postgres / every transaction on a pooled connection sets its own tenant, committed or rolled back, and none runs without one', async (t) => {
    const { open } = await setup(t, ['tenant_alpha', 'tenant_beta']);
    const shared = await open();
    const probe = "SELECT pg_backend_pid() AS pid, current_setting('search_path') AS path";
    const inAlpha = (await withTenant(alpha, () => rows(shared, probe)))[0];
    await assert.rejects(withTenant(alpha, () => shared.transaction(async c => { await c.query('SELECT 1'); throw new Error('ABORT'); })), { message: 'ABORT' });
    const inBeta = (await withTenant(beta, () => rows(shared, probe)))[0];
    assert.equal(inBeta.pid, inAlpha.pid, 'the pool reused one connection');
    assert.deepEqual([inAlpha.path, inBeta.path], ['tenant_alpha', 'tenant_beta']);
    await assert.rejects(rows(shared, probe), { message: 'TENANT_CONTEXT_REQUIRED' });
});

test('tenancy postgres / a fixed schema and the same current tenant work together', async (t) => {
    const { open } = await setup(t, ['tenant_alpha']);
    const alphaDb = await open({ schema: 'tenant_alpha' });
    assert.deepEqual(await withTenant(alpha, () => rows(alphaDb, "SELECT current_setting('search_path') AS p")), [{ p: 'tenant_alpha' }]);
    await assert.rejects(withTenant(beta, () => rows(alphaDb, 'SELECT 1')), { message: 'TENANT_CONTEXT_CONFLICT' });
});

test('tenancy postgres / a tenant schema that does not exist fails closed and writes nothing to public', async (t) => {
    const { plain, open } = await setup(t);
    const missing = await open({ schema: 'tenant_missing' });
    await assert.rejects(missing.transaction(c => c.exec('CREATE TABLE stray (x INTEGER)')), { code: '3F000' });
    await assert.rejects(rows(missing, 'SELECT * FROM qivvera_migrations'), { code: '42P01' });
    assert.deepEqual(await rows(plain, "SELECT to_regclass('public.stray') AS t"), [{ t: null }]);
});

test('tenancy postgres / the existing migrations run unchanged inside a tenant schema', async (t) => {
    const { plain, open } = await setup(t, ['tenant_alpha']);
    const alphaDb = await open({ schema: 'tenant_alpha' });
    await migrateDatabase(alphaDb);
    await requireSchema(alphaDb);
    const tables = schema => rows(plain, `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = '${schema}'`);
    assert.ok((await tables('tenant_alpha'))[0].n > 0);
    assert.deepEqual(await tables('public'), [{ n: 0 }]);
});

const operator = 'operator@example.test';
const tables = (db, schema) => rows(db, `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = '${schema}' ORDER BY 1`);

test('tenancy postgres / the platform migration creates its two tables once and leaves public empty', async (t) => {
    const { plain, open } = await setup(t);
    const platformDb = await open({ schema: 'platform' });
    await assert.rejects(requirePlatform(platformDb), { message: 'PLATFORM_MIGRATION_REQUIRED' });
    await migratePlatform(platformDb);
    const ledger = await rows(plain, 'SELECT * FROM platform.platform_migrations');
    await migratePlatform(platformDb);
    await requirePlatform(platformDb);
    assert.deepEqual(await tables(plain, 'platform'), [{ t: 'platform_migrations' }, { t: 'tenants' }]);
    assert.equal(ledger.length, 1);
    assert.deepEqual(await rows(plain, 'SELECT * FROM platform.platform_migrations'), ledger, 'a second run changes nothing');
    assert.deepEqual(await tables(plain, 'public'), []);
});

test('tenancy postgres / a changed or newer platform ledger is refused', async (t) => {
    const { plain, open } = await setup(t);
    const platformDb = await open({ schema: 'platform' });
    await migratePlatform(platformDb);
    await plain.transaction(c => c.query("UPDATE platform.platform_migrations SET checksum = 'changed' WHERE version = 1"));
    await assert.rejects(migratePlatform(platformDb), { message: 'PLATFORM_MIGRATION_CHECKSUM_MISMATCH' });
    await assert.rejects(requirePlatform(platformDb), { message: 'PLATFORM_MIGRATION_REQUIRED' });
    await plain.transaction(c => c.query("DELETE FROM platform.platform_migrations; INSERT INTO platform.platform_migrations VALUES (99, 'future', 'now')"));
    await assert.rejects(migratePlatform(platformDb), { message: 'PLATFORM_SCHEMA_NEWER_THAN_APPLICATION' });
    await assert.rejects(requirePlatform(platformDb), { message: 'PLATFORM_MIGRATION_REQUIRED' });
});

test('tenancy postgres / a registry opened without migrate refuses a missing platform schema', async (t) => {
    const { registry } = await setup(t);
    await assert.rejects(registry(), { message: 'PLATFORM_MIGRATION_REQUIRED' });
});

test('tenancy postgres / a new tenant is ACTIVE and PENDING, and its lookup names tenant_<slug>', async (t) => {
    const { registry } = await setup(t);
    const r = await registry({ migrate: true });
    const created = await r.create({ slug: 'alpha', displayName: 'Alpha Ltd', createdBy: operator });
    assert.match(created.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual({ ...created, id: undefined, createdAt: undefined }, { id: undefined, createdAt: undefined, slug: 'alpha', schemaName: 'tenant_alpha',
        displayName: 'Alpha Ltd', status: 'ACTIVE', provisioning: 'PENDING', provisioningError: null, createdBy: operator });
    assert.deepEqual(await r.findBySlug('alpha'), created);
    assert.ok(Object.isFrozen(created));
    assert.equal(await r.findBySlug('gamma'), null);
    assert.deepEqual(await r.list(), [created]);
});

test('tenancy postgres / bad, reserved and duplicate slugs and incomplete tenants are refused', async (t) => {
    const { plain, registry } = await setup(t);
    const r = await registry({ migrate: true });
    for (const slug of [undefined, '', 'a', 'Alpha', '1abc', 'al-pha', 'al pha', 'alpha;', 'a'.repeat(42), 'tenant_x'.toUpperCase()])
        await assert.rejects(r.create({ slug, displayName: 'X', createdBy: operator }), { message: 'TENANT_SLUG_INVALID' }, String(slug));
    for (const slug of ['public', 'platform'])
        await assert.rejects(r.create({ slug, displayName: 'X', createdBy: operator }), { message: 'TENANT_SLUG_RESERVED' });
    for (const displayName of [undefined, '', ' ', ' Alpha', 'Alpha ', 'A\nB', 'x'.repeat(201)])
        await assert.rejects(r.create({ slug: 'alpha', displayName, createdBy: operator }), { message: 'TENANT_NAME_INVALID' }, JSON.stringify(displayName));
    for (const createdBy of [undefined, '', 'x'.repeat(201)])
        await assert.rejects(r.create({ slug: 'alpha', displayName: 'Alpha', createdBy }), { message: 'TENANT_CREATOR_REQUIRED' });
    await r.create({ slug: 'alpha', displayName: 'Alpha', createdBy: operator });
    await assert.rejects(r.create({ slug: 'alpha', displayName: 'Other', createdBy: operator }), { message: 'TENANT_SLUG_TAKEN' });
    await assert.rejects(r.findBySlug('Alpha'), { message: 'TENANT_SLUG_INVALID' });
    assert.deepEqual(await rows(plain, 'SELECT slug, display_name FROM platform.tenants'), [{ slug: 'alpha', display_name: 'Alpha' }]);
});

test('tenancy postgres / the database itself refuses a schema name that does not match the slug', async (t) => {
    const { plain, registry } = await setup(t);
    const r = await registry({ migrate: true });
    await r.create({ slug: 'alpha', displayName: 'Alpha', createdBy: operator });
    for (const schema of ['public', 'tenant_beta', 'platform'])
        await assert.rejects(plain.transaction(c => c.query('UPDATE platform.tenants SET schema_name = $1', [schema])), { code: '23514' });
    await assert.rejects(plain.transaction(c => c.query("UPDATE platform.tenants SET slug = 'public', schema_name = 'tenant_public'")), { code: '23514' });
});

test('tenancy postgres / provisioning moves forward only, and only ACTIVE READY tenants are listed as ready', async (t) => {
    const { plain, registry } = await setup(t);
    const r = await registry({ migrate: true });
    for (const slug of ['alpha', 'beta', 'gamma']) await r.create({ slug, displayName: slug, createdBy: operator });
    await assert.rejects(r.setProvisioning('alpha', 'READY'), { message: 'TENANT_PROVISIONING_INVALID' }, 'PENDING cannot skip SCHEMA_READY');
    await r.setProvisioning('alpha', 'SCHEMA_READY');
    await r.setProvisioning('alpha', 'READY');
    await assert.rejects(r.setProvisioning('alpha', 'FAILED', 'late'), { message: 'TENANT_PROVISIONING_INVALID' }, 'READY is final');
    await assert.rejects(r.setProvisioning('beta', 'FAILED'), { message: 'TENANT_PROVISIONING_ERROR_REQUIRED' });
    await r.setProvisioning('beta', 'FAILED', 'schema creation failed');
    assert.equal((await r.findBySlug('beta')).provisioningError, 'schema creation failed');
    await r.setProvisioning('beta', 'SCHEMA_READY');
    assert.equal((await r.findBySlug('beta')).provisioningError, null, 'a retry clears the old error');
    await r.setProvisioning('beta', 'READY');
    await assert.rejects(r.setProvisioning('beta', 'BOGUS'), { message: 'TENANT_PROVISIONING_INVALID' });
    await assert.rejects(r.setProvisioning('delta', 'SCHEMA_READY'), { message: 'TENANT_NOT_FOUND' });
    await plain.transaction(c => c.query("UPDATE platform.tenants SET status = 'SUSPENDED' WHERE slug = 'beta'"));
    assert.deepEqual((await r.listReady()).map(x => x.slug), ['alpha']);
});

test('tenancy postgres / a lookup is cached for 30 seconds, and a change through the same registry clears it', async (t) => {
    const { registry } = await setup(t);
    let clock = 0;
    const r = await registry({ migrate: true, now: () => clock }), other = await registry();
    await r.create({ slug: 'alpha', displayName: 'Alpha', createdBy: operator });
    assert.equal((await r.findBySlug('alpha')).provisioning, 'PENDING');
    await other.setProvisioning('alpha', 'SCHEMA_READY');
    clock = 29_000;
    assert.equal((await r.findBySlug('alpha')).provisioning, 'PENDING', 'another process\'s change shows after the cache expires');
    clock = 30_001;
    assert.equal((await r.findBySlug('alpha')).provisioning, 'SCHEMA_READY');
    await r.setProvisioning('alpha', 'READY');
    assert.equal((await r.findBySlug('alpha')).provisioning, 'READY');
});

test('tenancy postgres / the registry works inside a tenant context and a platform handle never sees tenant tables', async (t) => {
    const { plain, open, registry } = await setup(t, ['tenant_alpha']);
    const r = await registry({ migrate: true });
    await plain.transaction(c => c.exec('CREATE TABLE tenant_alpha.notes (body TEXT)'));
    await r.create({ slug: 'alpha', displayName: 'Alpha', createdBy: operator });
    assert.equal((await withTenant(alpha, () => r.findBySlug('alpha'))).schemaName, 'tenant_alpha');
    const platformDb = await open({ schema: 'platform' });
    await assert.rejects(withTenant(alpha, () => rows(platformDb, 'SELECT * FROM notes')), { code: '42P01' });
});

const acme = { slug: 'acme', displayName: 'Acme Ltd', createdBy: operator };

test('tenancy postgres / provisioning makes tenant_acme READY at schema 9 with the PR-assurance tables, and repeats safely', async (t) => {
    const { plain, open, options } = await setup(t);
    const tenant = await provisionTenant(options, acme);
    assert.deepEqual([tenant.schemaName, tenant.status, tenant.provisioning, tenant.provisioningError], ['tenant_acme', 'ACTIVE', 'READY', null]);
    await requireTenantSchema(await open({ schema: 'tenant_acme' }));
    assert.deepEqual(await rows(plain, 'SELECT max(version)::int AS v FROM tenant_acme.qivvera_migrations'), [{ v: 9 }]);
    assert.deepEqual(await rows(plain, "SELECT to_regclass('tenant_acme.pr_assurance_runs') IS NOT NULL AS ok"), [{ ok: true }]);
    assert.deepEqual(await tables(plain, 'public'), []);
    assert.deepEqual(await provisionTenant(options, acme), tenant, 'a READY tenant is returned unchanged');
});

test('tenancy postgres / a failed provisioning records FAILED with a code, and running it again finishes the job', async (t) => {
    const { plain, registry, options } = await setup(t, ['tenant_acme']);
    // A conflicting table makes the first migration fail part-way, as a real fault would.
    await plain.transaction(c => c.exec('CREATE TABLE tenant_acme.changes (x INTEGER)'));
    await assert.rejects(provisionTenant(options, acme));
    const failed = await (await registry()).findBySlug('acme');
    assert.equal(failed.provisioning, 'FAILED');
    assert.match(failed.provisioningError, /^POSTGRES_[0-9A-Z]{5}$/);
    await plain.transaction(c => c.exec('DROP TABLE tenant_acme.changes'));
    assert.equal((await provisionTenant(options, acme)).provisioning, 'READY');
});

test('tenancy postgres / requireTenantSchema refuses a schema one migration behind or ahead, or missing', async (t) => {
    const { plain, open, options } = await setup(t);
    await provisionTenant(options, acme);
    const acmeDb = await open({ schema: 'tenant_acme' });
    const refused = () => assert.rejects(requireTenantSchema(acmeDb), { message: 'TENANT_SCHEMA_OUT_OF_DATE' });
    const [nine] = await rows(plain, 'SELECT * FROM tenant_acme.qivvera_migrations WHERE version = 9');
    await plain.transaction(c => c.query('DELETE FROM tenant_acme.qivvera_migrations WHERE version = 9'));
    await refused();
    await plain.transaction(c => c.query('INSERT INTO tenant_acme.qivvera_migrations (version, checksum, applied_at) VALUES ($1, $2, $3)', [nine.version, nine.checksum, nine.applied_at]));
    await requireTenantSchema(acmeDb);
    await plain.transaction(c => c.query("INSERT INTO tenant_acme.qivvera_migrations (version, checksum, applied_at) VALUES (10, 'future', 'now')"));
    await refused();
    await plain.transaction(c => c.query('DELETE FROM tenant_acme.qivvera_migrations WHERE version = 10'));
    await plain.transaction(c => c.query("UPDATE tenant_acme.pr_assurance_migrations SET checksum = 'changed' WHERE version = 2"));
    await refused();
    await assert.rejects(requireTenantSchema(await open({ schema: 'tenant_missing' })), { message: 'TENANT_SCHEMA_OUT_OF_DATE' });
});

test('tenancy postgres / tenants create makes a READY tenant from the command line', async (t) => {
    const { options } = await setup(t);
    const cli = (...args) => spawnSync(process.execPath, ['backend/scripts/tenants.mjs', ...args], { encoding: 'utf8',
        env: { PATH: process.env.PATH, DATABASE_URL: options.connectionString, DATABASE_SSL_MODE: 'disable', QIVVERA_OPERATOR: operator } });
    const created = cli('create', 'acme', '--name', 'Acme Ltd');
    assert.equal(created.status, 0, created.stderr);
    assert.deepEqual((({ slug, schemaName, provisioning, createdBy }) => ({ slug, schemaName, provisioning, createdBy }))(JSON.parse(created.stdout)),
        { slug: 'acme', schemaName: 'tenant_acme', provisioning: 'READY', createdBy: operator });
    assert.deepEqual(JSON.parse(cli('list').stdout).map(x => x.slug), ['acme']);
    assert.equal(cli('create', 'acme').status, 2, 'create needs --name');
    assert.deepEqual([cli('create', 'Acme', '--name', 'X').stderr.trim()], ['TENANT_SLUG_INVALID']);
});

const migrateCli = options => spawnSync(process.execPath, ['backend/scripts/migrate.mjs'], { encoding: 'utf8',
    env: { PATH: process.env.PATH, DATABASE_URL: options.connectionString, DATABASE_SSL_MODE: 'disable' } });
const ledger = (db, schema) => rows(db, `SELECT version, checksum, applied_at FROM ${schema}.qivvera_migrations ORDER BY version`);
const schemaExists = async (db, name) => (await rows(db, `SELECT 1 FROM pg_namespace WHERE nspname = '${name}'`)).length === 1;

test('tenancy postgres / migrate brings the platform schema and every tenant up to date, and a second run changes nothing', async (t) => {
    const { plain, open, registry, options } = await setup(t);
    for (const slug of ['acme', 'beta']) await provisionTenant(options, { ...acme, slug });
    await (await registry()).create({ ...acme, slug: 'gamma' });
    await plain.transaction(c => c.query('DELETE FROM tenant_beta.qivvera_migrations WHERE version = 9'));
    const first = migrateCli(options);
    assert.equal(first.status, 0, first.stderr);
    for (const schema of ['tenant_acme', 'tenant_beta']) await requireTenantSchema(await open({ schema }));
    assert.match(first.stdout, /tenant acme \(tenant_acme\): schema 9, PR assurance and obligation workflow current/);
    assert.match(first.stdout, /tenant gamma \(tenant_gamma\): skipped, provisioning PENDING/);
    assert.equal(await schemaExists(plain, 'tenant_gamma'), false, 'migrate does not provision');
    const state = async () => ({ acme: await ledger(plain, 'tenant_acme'), beta: await ledger(plain, 'tenant_beta'),
        platform: await rows(plain, 'SELECT * FROM platform.platform_migrations') });
    const before = await state();
    assert.equal(migrateCli(options).status, 0);
    assert.deepEqual(await state(), before);
});

test('tenancy postgres / migrate names a broken tenant, still migrates the others and exits non-zero', async (t) => {
    const { plain, open, options } = await setup(t);
    for (const slug of ['alpha', 'beta']) await provisionTenant(options, { ...acme, slug });
    await plain.transaction(c => c.query("UPDATE tenant_alpha.qivvera_migrations SET checksum = 'changed' WHERE version = 5"));
    await plain.transaction(c => c.query('DELETE FROM tenant_beta.qivvera_migrations WHERE version = 9'));
    const result = migrateCli(options);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /MIGRATION_FAILED tenant alpha \(tenant_alpha\): INTAKE_CHECKSUM_MISMATCH/);
    assert.match(result.stdout, /tenant beta \(tenant_beta\): schema 9, PR assurance and obligation workflow current/);
    await requireTenantSchema(await open({ schema: 'tenant_beta' }));
});

test('tenancy postgres / migrate refuses a database whose Qivvera tables are still in public', async (t) => {
    const { plain, options } = await setup(t);
    await plain.transaction(c => c.exec('CREATE TABLE public.qivvera_migrations (version INTEGER PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)'));
    const result = migrateCli(options);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^ADOPTION_REQUIRED/);
    assert.equal(await schemaExists(plain, 'platform'), false);
});

test('tenancy postgres / migrate on an empty database creates the platform schema and reports no tenants', async (t) => {
    const { plain, options } = await setup(t);
    const result = migrateCli(options);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /no tenants yet/);
    assert.equal((await rows(plain, 'SELECT count(*)::int AS n FROM platform.platform_migrations'))[0].n, 1);
});

test('tenancy postgres / guard: a suite database works inside tenant_test and public holds no table', async (t) => {
    const db = await testDatabase();
    assert.equal(db.schema, 'tenant_test');
    const repository = await openWorkflowRepository({ ...db, migrate: true });
    t.after(() => repository.close());
    await repository.createApplication({ name: 'Guard check' }, { email: 'author@example.test', roles: ['AUTHOR'] });
    assert.deepEqual(await tablesInPublic(db.connectionString), []);
    const inspect = await openDatabase({ ...db, schema: 'platform' });
    t.after(() => inspect.close());
    assert.deepEqual(await rows(inspect, "SELECT count(*)::int AS n FROM tenant_test.applications"), [{ n: 1 }]);
    // The guard that runs after every suite is not vacuous: it does see a table in public.
    const bare = await emptyTestDatabase(), other = await openDatabase({ ...bare, schema: 'platform' });
    t.after(() => other.close());
    await other.transaction(c => c.exec('CREATE TABLE public.applications (id TEXT)'));
    assert.deepEqual(await tablesInPublic(bare.connectionString), ['applications']);
});

test('tenancy postgres / with deferSchemaCheck the workflow and accounts repositories open on an out-of-date schema; without it, as before', async (t) => {
    const { plain, options } = await setup(t);
    await provisionTenant(options, acme);
    await plain.transaction(c => c.query("INSERT INTO tenant_acme.qivvera_migrations (version, checksum, applied_at) VALUES (10, 'future', 'now')"));
    const acmeOptions = { ...options, schema: 'tenant_acme' };
    await assert.rejects(openWorkflowRepository(acmeOptions), { message: 'WORKFLOW_MIGRATION_REQUIRED' });
    // requireAccounts checks the older modules first, so the first failure it meets is the assurance check.
    await assert.rejects(openAccountRepository(acmeOptions), { message: 'ASSURANCE_MIGRATION_REQUIRED' });
    const workflow = await openWorkflowRepository({ ...acmeOptions, deferSchemaCheck: true });
    t.after(() => workflow.close());
    const accounts = await openAccountRepository({ ...acmeOptions, deferSchemaCheck: true });
    t.after(() => accounts.close());
});

test('tenancy postgres / the gate refuses only the out-of-date tenant, remembers a pass, and re-checks a refused tenant', async (t) => {
    const { plain, open, registry, options } = await setup(t);
    for (const slug of ['acme', 'beta']) await provisionTenant(options, { ...acme, slug });
    const r = await registry(), shared = await open(), gate = createTenantGate(shared);
    const [acmeTenant, betaTenant] = [await r.findBySlug('acme'), await r.findBySlug('beta')];
    const ahead = "INSERT INTO tenant_acme.qivvera_migrations (version, checksum, applied_at) VALUES (10, 'future', 'now')";
    await plain.transaction(c => c.query(ahead));
    await assert.rejects(gate.check(acmeTenant), { message: 'TENANT_SCHEMA_OUT_OF_DATE' });
    await gate.check(betaTenant);
    await assert.rejects(gate.check(acmeTenant), { message: 'TENANT_SCHEMA_OUT_OF_DATE' }, 'still refused: checked again, not remembered');
    await plain.transaction(c => c.query('DELETE FROM tenant_acme.qivvera_migrations WHERE version = 10'));
    await gate.check(acmeTenant);
    await plain.transaction(c => c.query(ahead));
    await gate.check(acmeTenant); // A pass is remembered: no query per request.
    await Promise.all([gate.check(betaTenant), gate.check(betaTenant)]);
});

test('tenancy postgres / assurance, resolution, intake and PR assurance open on an out-of-date schema only when deferred', async (t) => {
    const { plain, options } = await setup(t);
    await provisionTenant(options, acme);
    await plain.transaction(c => c.query(`INSERT INTO tenant_acme.qivvera_migrations (version, checksum, applied_at) VALUES (10, 'future', 'now');
        INSERT INTO tenant_acme.pr_assurance_migrations (version, checksum, applied_at) VALUES (3, 'future', 'now')`));
    const database = { ...options, schema: 'tenant_acme' }, secretEnv = {};
    const openers = {
        assurance: extra => openAssuranceRepository({ ...database, ...extra }),
        resolution: extra => openResolutionRepository({ ...database, ...extra }),
        intake: extra => openIntakeRepository({ ...database, ...extra }),
        'PR assurance': extra => openPrAssuranceService({ database: { ...database, ...extra }, secretEnv, deferSchemaCheck: extra.deferSchemaCheck })
    };
    for (const [name, open] of Object.entries(openers)) {
        await assert.rejects(open({}), /_MIGRATION_REQUIRED$/, name + ' without the option');
        const repository = await open({ deferSchemaCheck: true });
        await repository.close?.();
    }
});

test('tenancy postgres / provisioning stores the bundled PR-assurance rules snapshots in the tenant', async (t) => {
    const { plain, options } = await setup(t);
    await provisionTenant(options, acme);
    const expected = loadBundledSnapshots().all.map(snapshot => snapshot.snapshotDigest).sort();
    assert.ok(expected.length > 0);
    assert.deepEqual((await rows(plain, 'SELECT digest FROM tenant_acme.pr_assurance_rule_snapshots ORDER BY digest')).map(r => r.digest), expected);
});

test('tenancy postgres / every repository works only in its own tenant: data written in one tenant is invisible in the other', async (t) => {
    // A bare database: public is empty and nothing defaults to a tenant, so a repository that dropped `schema`
    // would fail to open (its schema check would look in public) or would show one tenant's data in the other.
    const { plain, options } = await setup(t);
    for (const slug of ['acme', 'beta']) await provisionTenant(options, { ...acme, slug });
    const keep = [], tenant = slug => ({ ...options, schema: 'tenant_' + slug });
    t.after(async () => { for (const repository of keep) await repository.close(); });
    const opened = async promise => { const repository = await promise; keep.push(repository); return repository; };
    for (const slug of ['acme', 'beta']) {
        await opened(openAssuranceRepository(tenant(slug)));
        await opened(openResolutionRepository(tenant(slug)));
        await opened(openIntakeRepository(tenant(slug)));
    }
    const author = { email: 'author@example.test', roles: ['AUTHOR'] };
    const [workflowA, workflowB] = [await opened(openWorkflowRepository(tenant('acme'))), await opened(openWorkflowRepository(tenant('beta')))];
    await workflowA.createApplication({ name: 'Only in acme' }, author);
    assert.deepEqual((await workflowA.listApplications()).map(a => a.name), ['Only in acme']);
    assert.deepEqual(await workflowB.listApplications(), []);
    const [accountsA, accountsB] = [await opened(openAccountRepository(tenant('acme'))), await opened(openAccountRepository(tenant('beta')))];
    await accountsA.create({ email: 'person@example.test', roles: ['AUTHOR'], password: 'synthetic-tenant-password-1' }, 'operator:test');
    assert.deepEqual([await accountsA.countAll(), await accountsB.countAll()], [1, 0]);
    const [rulesA, rulesB] = [await opened(openPrAssuranceRepository(tenant('acme'))), await opened(openPrAssuranceRepository(tenant('beta')))];
    const extra = { ...loadBundledSnapshots().all[0], snapshotDigest: 'sha256:' + 'f'.repeat(64) };
    await rulesA.saveSnapshot(extra);
    assert.ok(await rulesA.getSnapshot(extra.snapshotDigest));
    assert.equal(await rulesB.getSnapshot(extra.snapshotDigest), null);
    assert.deepEqual(await tables(plain, 'public'), []);
});

/**
 * Tenants `one` and `two`, each with one queued assurance run. Tenant one is built in tenant_test with the
 * assurance helper and renamed; tenant two is a copy of its tables and rows, so both hold the same ids (ids may
 * repeat across tenants) and the same configured target. Afterwards the database's default schema (tenant_test)
 * no longer exists, so any worker query outside a tenant's context would fail.
 */
async function twoTenantsWithQueuedRuns(t) {
    const database = await emptyTestDatabase();
    await prepareTenantDatabase(database.connectionString);
    const h = await setupAssurance(t, { postgresURL: database.connectionString });
    const runId = (await h.queue()).id;
    const inspect = await openDatabase({ ...database, schema: 'platform' });
    t.after(() => inspect.close());
    await inspect.transaction(c => c.exec(`ALTER SCHEMA tenant_test RENAME TO tenant_one;
        UPDATE platform.tenants SET slug = 'one', schema_name = 'tenant_one' WHERE slug = 'test'`));
    const registry = await openTenantRegistry(database);
    try {
        await registry.create({ slug: 'two', displayName: 'two', createdBy: 'operator:test' });
        await inspect.transaction(async c => {
            await c.exec('CREATE SCHEMA tenant_two');
            for (const { tablename } of (await c.query("SELECT tablename FROM pg_tables WHERE schemaname = 'tenant_one'")).rows)
                await c.exec(`CREATE TABLE tenant_two."${tablename}" (LIKE tenant_one."${tablename}" INCLUDING ALL);
                    INSERT INTO tenant_two."${tablename}" SELECT * FROM tenant_one."${tablename}"`);
        });
        await registry.setProvisioning('two', 'SCHEMA_READY');
        await registry.setProvisioning('two', 'READY');
    } finally { await registry.close(); }
    const env = { PATH: process.env.PATH, QIVVERA_ASSURANCE_ENABLED: 'true', QIVVERA_ALLOW_LOOPBACK_TARGETS: 'true',
        QIVVERA_TARGETS_JSON: JSON.stringify([h.target]), QIVVERA_WORKER_ID: 'tenancy-worker', ASSURANCE_DATABASE_URL: database.connectionString,
        DATABASE_SSL_MODE: 'disable', MAKER_TEST_TOKEN: h.makerToken, CHECKER_TEST_TOKEN: h.checkerToken };
    const worker = () => spawnSync(process.execPath, ['backend/scripts/assurance-worker.mjs', '--once'], { encoding: 'utf8', env, timeout: 60000 });
    const state = async slug => (await rows(inspect, `SELECT r.id, r.status, (SELECT count(*)::int FROM tenant_${slug}.assurance_evidence e WHERE e.run_id = r.id) AS evidence
        FROM tenant_${slug}.assurance_runs r ORDER BY r.id`));
    return { runs: { one: runId, two: runId }, worker, state, inspect };
}

test('tenancy postgres / one worker round processes a queued run in every ready tenant, each inside its own schema', async (t) => {
    const { runs, worker, state, inspect } = await twoTenantsWithQueuedRuns(t);
    const result = worker();
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.trim(), 'worker printed nothing. stderr: ' + result.stderr + ' tenants: ' + JSON.stringify(await rows(inspect, 'SELECT slug, status, provisioning FROM platform.tenants ORDER BY slug')));
    const lines = result.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(lines.map(l => [l.tenant, l.worked, l.runId]), [['one', true, runs.one], ['two', true, runs.two]]);
    for (const slug of ['one', 'two']) assert.deepEqual(await state(slug), [{ id: runs[slug], status: 'COMPLETED', evidence: 1 }]);
});

test('tenancy postgres / the worker skips an out-of-date tenant, names it, and still processes the others', async (t) => {
    const { runs, worker, state, inspect } = await twoTenantsWithQueuedRuns(t);
    await inspect.transaction(c => c.query("INSERT INTO tenant_one.qivvera_migrations (version, checksum, applied_at) VALUES (10, 'future', 'now')"));
    const result = worker();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /"tenant":"one".*TENANT_SCHEMA_OUT_OF_DATE/);
    assert.deepEqual(result.stdout.trim().split('\n').map(line => JSON.parse(line).tenant), ['two']);
    assert.deepEqual(await state('one'), [{ id: runs.one, status: 'QUEUED', evidence: 0 }]);
    assert.deepEqual(await state('two'), [{ id: runs.two, status: 'COMPLETED', evidence: 1 }]);
});
