/** Mandatory: the tenant schema switch on real PostgreSQL. Every test gets its own disposable database. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { withTenant } from '../backend/server/tenancy/context.mjs';
import { openDatabase, migrateDatabase, requireSchema } from '../backend/server/workflow-store.mjs';
import { testDatabase } from './postgres-test-database.mjs';

const alpha = { id: 'a1', slug: 'alpha', schemaName: 'tenant_alpha' };
const beta = { id: 'b1', slug: 'beta', schemaName: 'tenant_beta' };

/** A fresh database with the given schemas, a plain handle for inspection, and a way to open more handles. */
async function setup(t, schemas = []) {
    const options = await testDatabase();
    const handles = [];
    const open = async (extra = {}) => { const db = await openDatabase({ ...options, ...extra }); handles.push(db); return db; };
    t.after(async () => { for (const db of handles) await db.close(); });
    const plain = await open();
    for (const schema of schemas) await plain.transaction(c => c.exec(`CREATE SCHEMA ${schema}`));
    return { plain, open };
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
    const { plain } = await setup(t, ['tenant_alpha']);
    await plain.transaction(c => c.exec('CREATE TABLE only_public (x INTEGER)'));
    for (const readOnly of [false, true]) {
        const path = await withTenant(alpha, () => rows(plain, "SELECT array_to_string(current_schemas(false), ',') AS s", readOnly));
        assert.deepEqual(path, [{ s: 'tenant_alpha' }]);
        await assert.rejects(withTenant(alpha, () => rows(plain, 'SELECT x FROM only_public', readOnly)), { code: '42P01' });
    }
});

test('tenancy postgres / the schema switch ends with its transaction, committed or rolled back', async (t) => {
    const { plain } = await setup(t, ['tenant_alpha']);
    const pid = 'SELECT pg_backend_pid() AS pid, current_setting($$search_path$$) AS path';
    const before = (await rows(plain, pid))[0];
    const inside = (await withTenant(alpha, () => rows(plain, pid)))[0];
    assert.equal(inside.pid, before.pid, 'the pool reused one connection, so a leak would show');
    assert.equal(inside.path, 'tenant_alpha');
    assert.deepEqual((await rows(plain, pid))[0], before);
    await assert.rejects(withTenant(alpha, () => plain.transaction(async c => { await c.query('SELECT 1'); throw new Error('ABORT'); })), { message: 'ABORT' });
    assert.deepEqual((await rows(plain, pid))[0], before);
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
