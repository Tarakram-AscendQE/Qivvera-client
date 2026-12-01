/**
 * Mandatory: adopt-public / release-public on a real pg_dump / pg_restore copy, the path of the real move.
 * Needs PostgreSQL 17 pg_dump and pg_restore (on PATH, or in QIVVERA_PG_BIN_DIR), like the recovery rehearsal.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyTestDatabase } from './postgres-test-database.mjs';
import { prepareTenantDatabase } from './postgres-fixture-database.mjs';
import { setupMulti } from './generalization-helpers.mjs';
import { openDatabase, migrateDatabase } from '../backend/server/workflow-store.mjs';
import { openWorkflowRepository } from '../backend/server/workflow-repository.mjs';
import { migrateAssurance } from '../backend/server/assurance/migration.mjs';
import { migrateResolution } from '../backend/server/resolution/migration.mjs';
import { migrateIntake } from '../backend/server/intake/migration.mjs';
import { migrateDrafting } from '../backend/server/drafting/migration.mjs';
import { migrateTemplates } from '../backend/server/templates/migration.mjs';
import { migrateAccounts } from '../backend/server/accounts/migration.mjs';
import { migrateWebhooks } from '../backend/server/intake/webhook-migration.mjs';
import { migratePrAssurance } from '../backend/server/pr-assurance/migration.mjs';
import { openTenantRegistry } from '../backend/server/tenancy/registry.mjs';
import { adoptPublic, releasePublic, schemaSnapshot, requireAdopted } from '../backend/server/tenancy/adopt.mjs';
import { randomUUID } from 'node:crypto';

const operator = 'operator@example.test';
const vendorpay = { slug: 'vendorpay', displayName: 'VendorPay', createdBy: operator };

/** Opens handles that close when the test ends. */
const inspector = options => openDatabase({ ...options, schema: 'platform' });
function handles(t) {
    const opened = [];
    t.after(async () => { for (const h of opened.reverse()) await h.close(); });
    return async (open) => { const h = await open(); opened.push(h); return h; };
}
const rows = (db, sql, params = []) => db.transaction(async c => (await c.query(sql, params)).rows, true);
const snapshot = (db, schema) => db.transaction(c => schemaSnapshot(c, schema), true);
const ledgers = async (db, schema) => ({
    workspace: await rows(db, `SELECT version, checksum, applied_at FROM ${schema}.qivvera_migrations ORDER BY version`),
    prAssurance: await rows(db, `SELECT version, checksum, applied_at FROM ${schema}.pr_assurance_migrations ORDER BY version`)
});
const schemaExists = async (db, name) => (await rows(db, 'SELECT 1 FROM pg_namespace WHERE nspname = $1', [name])).length === 1;

/**
 * Today's layout: schema 9 plus the PR-assurance tables in public, no platform schema, with a completed
 * assurance run and its evidence. The suites build data inside a tenant schema, so the demo data is built
 * in tenant_test and then turned into today's layout with release-public, the exact reverse of adoption.
 */
async function demoDatabase(t) {
    const options = await emptyTestDatabase(), tenant = await prepareTenantDatabase(options.connectionString);
    const h = await setupMulti(t, { postgresURL: options.connectionString });
    const run = await h.run();
    assert.equal(run.status, 'COMPLETED');
    assert.ok(run.evidenceDigest);
    const db = await openDatabase(tenant);
    try {
        for (const migrate of [migrateDatabase, migrateAssurance, migrateResolution, migrateIntake, migrateDrafting,
            migrateTemplates, migrateAccounts, migrateWebhooks, migratePrAssurance]) await migrate(db);
    } finally { await db.close(); }
    await releasePublic(options, 'test');
    const legacy = await openDatabase({ ...options, schema: 'platform' });
    const name = new URL(options.connectionString).pathname.slice(1);
    try { await legacy.transaction(c => c.exec(`ALTER DATABASE ${name} RESET search_path`)); } finally { await legacy.close(); }
    return { options, run };
}

function tool(name, args, connectionString) {
    const url = new URL(connectionString);
    const env = { PATH: process.env.PATH, LANG: 'C.UTF-8', PGHOST: url.hostname, PGPORT: url.port || '5432',
        PGDATABASE: decodeURIComponent(url.pathname.slice(1)), PGUSER: decodeURIComponent(url.username),
        PGPASSWORD: decodeURIComponent(url.password), PGSSLMODE: 'disable', PGPASSFILE: '/dev/null' };
    const executable = process.env.QIVVERA_PG_BIN_DIR ? join(process.env.QIVVERA_PG_BIN_DIR, name) : name;
    return new Promise((resolve, reject) => {
        let errors = '';
        const child = spawn(executable, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
        child.stderr.on('data', chunk => { errors += chunk; });
        child.on('error', reject);
        child.on('close', code => code === 0 ? resolve() : reject(new Error(`${name} failed: ${errors.slice(0, 500)}`)));
    });
}

/** pg_dump the whole source database, then pg_restore --no-owner --no-acl into a new database. */
async function restoredCopy(source) {
    const directory = await mkdtemp(join(tmpdir(), 'qivvera-adoption-'));
    try {
        const archive = join(directory, 'source.dump'), copy = await emptyTestDatabase();
        await tool('pg_dump', ['--format=custom', '--no-password', '--file=' + archive], source.connectionString);
        await tool('pg_restore', ['--no-owner', '--no-acl', '--exit-on-error', '--single-transaction', '--no-password',
            '--dbname=' + decodeURIComponent(new URL(copy.connectionString).pathname.slice(1)), archive], copy.connectionString);
        return copy;
    } finally { await rm(directory, { recursive: true, force: true }); }
}

test('adoption / a restored copy becomes tenant_vendorpay with every row, digest and ledger unchanged, and release undoes it', async (t) => {
    const keep = handles(t);
    const source = await demoDatabase(t), copy = await restoredCopy(source.options);
    const plain = await keep(() => inspector(copy));
    const sourceDb = await keep(() => inspector(source.options));
    const original = await snapshot(plain, 'public'), originalLedgers = await ledgers(plain, 'public');
    assert.deepEqual(original, await snapshot(sourceDb, 'public'), 'the restore copied every table exactly');
    assert.ok(original.tables.some(x => x.table === 'pr_assurance_migrations'), 'the PR-assurance tables are included');

    const receipt = await adoptPublic(copy, vendorpay);
    assert.equal(receipt.schemaName, 'tenant_vendorpay');
    assert.equal(receipt.contentDigest, original.contentDigest);
    assert.equal(receipt.tables, original.tables.length);
    assert.ok(receipt.runsVerified >= 1 && receipt.evidenceVerified >= 1, JSON.stringify(receipt));
    assert.deepEqual(await snapshot(plain, 'tenant_vendorpay'), original);
    assert.deepEqual(await ledgers(plain, 'tenant_vendorpay'), originalLedgers);
    assert.deepEqual(await rows(plain, "SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'"), [{ n: 0 }]);
    const [{ acl }] = await rows(plain, "SELECT nspacl::text AS acl FROM pg_namespace WHERE nspname = 'public'");
    assert.ok(acl && !/=[A-Za-z*]*C/.test(acl), `no role may create objects in the new public: ${acl}`);

    const registry = await keep(() => openTenantRegistry(copy));
    const tenant = await registry.findBySlug('vendorpay');
    assert.deepEqual([tenant.schemaName, tenant.status, tenant.provisioning, tenant.displayName], ['tenant_vendorpay', 'ACTIVE', 'READY', 'VendorPay']);
    const after = await keep(() => openWorkflowRepository({ ...copy, schema: 'tenant_vendorpay', migrate: false }));
    assert.deepEqual((await after.listApplications()).map(a => a.name).sort(),
        (await rows(sourceDb, 'SELECT name FROM public.applications')).map(r => r.name).sort());

    await assert.rejects(adoptPublic(copy, vendorpay), { message: 'ADOPTION_NOTHING_TO_ADOPT' });
    const released = await releasePublic(copy, 'vendorpay');
    assert.equal(released.contentDigest, original.contentDigest);
    assert.deepEqual(await snapshot(plain, 'public'), original);
    assert.deepEqual(await ledgers(plain, 'public'), originalLedgers);
    assert.equal(await schemaExists(plain, 'platform'), false);
    assert.equal(await schemaExists(plain, 'tenant_vendorpay'), false);
});

test('adoption / a failure part-way leaves the database exactly as it was', async (t) => {
    const keep = handles(t);
    const { options, run } = await demoDatabase(t);
    const plain = await keep(() => inspector(options));
    await plain.transaction(c => c.query("UPDATE public.assurance_evidence SET manifest = '{}' WHERE run_id = $1", [run.id]));
    const before = await snapshot(plain, 'public');
    await assert.rejects(adoptPublic(options, vendorpay), { message: 'ADOPTION_EVIDENCE_INVALID' });
    assert.deepEqual(await snapshot(plain, 'public'), before);
    assert.equal(await schemaExists(plain, 'platform'), false, 'the platform schema was rolled back too');
    assert.equal(await schemaExists(plain, 'tenant_vendorpay'), false);
});

test('adoption / release needs a single tenant, and adoption needs none', async (t) => {
    const keep = handles(t);
    const { options } = await demoDatabase(t);
    const plain = await keep(() => inspector(options));
    await adoptPublic(options, vendorpay);
    const registry = await keep(() => openTenantRegistry(options));
    await registry.create({ slug: 'acme', displayName: 'Acme', createdBy: operator });
    const before = await snapshot(plain, 'tenant_vendorpay');
    await assert.rejects(releasePublic(options, 'vendorpay'), { message: 'RELEASE_REQUIRES_ONLY_TENANT' });
    assert.deepEqual(await snapshot(plain, 'tenant_vendorpay'), before);
    assert.equal(await schemaExists(plain, 'platform'), true);

    const second = await emptyTestDatabase();
    const other = await keep(() => openTenantRegistry({ ...second, migrate: true }));
    await other.create({ slug: 'acme', displayName: 'Acme', createdBy: operator });
    const secondDb = await keep(() => inspector(second));
    await secondDb.transaction(c => c.exec('CREATE TABLE public.qivvera_migrations (version INTEGER PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)'));
    await assert.rejects(adoptPublic(second, vendorpay), { message: 'ADOPTION_TENANT_EXISTS' });
    assert.equal(await schemaExists(secondDb, 'tenant_vendorpay'), false);
});

test('adoption / bad names and a database without Qivvera tables are refused before any change', async (t) => {
    const keep = handles(t);
    const empty = await emptyTestDatabase();
    const plain = await keep(() => inspector(empty));
    for (const [slug, code] of [['VendorPay', 'TENANT_SLUG_INVALID'], ['public', 'TENANT_SLUG_RESERVED'], ['a', 'TENANT_SLUG_INVALID']])
        await assert.rejects(adoptPublic(empty, { ...vendorpay, slug }), { message: code });
    await assert.rejects(adoptPublic(empty, { ...vendorpay, displayName: ' x' }), { message: 'TENANT_NAME_INVALID' });
    await assert.rejects(adoptPublic(empty, vendorpay), { message: 'ADOPTION_NOTHING_TO_ADOPT' });
    await assert.rejects(releasePublic(empty, 'vendorpay'), { message: 'RELEASE_NOTHING_TO_RELEASE' });
    assert.equal(await schemaExists(plain, 'platform'), false);
});

test('adoption / the tenants command adopts, lists and releases, and never reads .env', async (t) => {
    const { options } = await demoDatabase(t);
    const cli = (...args) => spawnSync(process.execPath, ['backend/scripts/tenants.mjs', ...args], { encoding: 'utf8',
        env: { PATH: process.env.PATH, DATABASE_URL: options.connectionString, DATABASE_SSL_MODE: 'disable', QIVVERA_OPERATOR: operator } });
    const adopted = cli('adopt-public', 'vendorpay', '--name', 'VendorPay');
    assert.equal(adopted.status, 0, adopted.stderr);
    assert.equal(JSON.parse(adopted.stdout).schemaName, 'tenant_vendorpay');
    assert.deepEqual(JSON.parse(cli('list').stdout).map(x => [x.slug, x.displayName, x.provisioning, x.createdBy]),
        [['vendorpay', 'VendorPay', 'READY', operator]]);
    assert.equal(cli('release-public', 'vendorpay').status, 0);
    const again = cli('release-public', 'vendorpay');
    assert.deepEqual([again.status, again.stderr.trim()], [1, 'RELEASE_NOTHING_TO_RELEASE']);
    assert.equal(cli('adopt-public').status, 2, 'usage error');
    assert.equal(cli('list', '--name', 'x').status, 2, 'usage error');
    const noUrl = spawnSync(process.execPath, ['backend/scripts/tenants.mjs', 'list'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.deepEqual([noUrl.status, noUrl.stderr.trim()], [1, 'DATABASE_URL_REQUIRED'], 'no fallback to .env');
});

test('adoption / after adoption a narrow runtime login, with no rights on the new public, passes the adoption check', async (t) => {
    const keep = handles(t);
    const { options } = await demoDatabase(t);
    await adoptPublic(options, vendorpay);
    const plain = await keep(() => inspector(options));
    const role = 'qivvera_adoption_' + randomUUID().replaceAll('-', ''), secret = randomUUID() + randomUUID();
    await plain.transaction(c => c.exec(`CREATE ROLE ${role} LOGIN PASSWORD '${secret}';
        GRANT USAGE ON SCHEMA platform, tenant_vendorpay TO ${role}; GRANT SELECT ON platform.tenants TO ${role}`));
    const narrow = new URL(options.connectionString);
    narrow.username = role; narrow.password = secret;
    try { await requireAdopted({ ...options, connectionString: narrow.toString() }); }
    finally { await plain.transaction(c => c.exec(`DROP OWNED BY ${role}; DROP ROLE ${role}`)); }
});
