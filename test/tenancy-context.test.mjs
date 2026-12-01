/** Tenant context and schema-name rules. No database: refusals must happen before any connection. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { withTenant, currentTenant, checkSchemaName } from '../backend/server/tenancy/context.mjs';
import { openDatabase } from '../backend/server/workflow-store.mjs';

const alpha = { id: 'a1', slug: 'alpha', schemaName: 'tenant_alpha' };
const beta = { id: 'b1', slug: 'beta', schemaName: 'tenant_beta' };
// Nothing listens on port 1, so a call that reached PostgreSQL would fail with ECONNREFUSED instead.
const unreachable = { connectionString: 'postgres://qivvera@127.0.0.1:1/qivvera_test_unreachable', sslMode: 'disable' };

test('tenancy / withTenant makes the tenant current only inside the callback', () => {
    const seen = withTenant(alpha, () => currentTenant());
    assert.deepEqual(seen, alpha);
    assert.throws(() => currentTenant(), { message: 'TENANT_CONTEXT_REQUIRED' });
});

test('tenancy / the current tenant is frozen and carries only id, slug and schema name', () => {
    const seen = withTenant({ ...alpha, role: 'ADMIN' }, () => currentTenant());
    assert.deepEqual(Object.keys(seen).sort(), ['id', 'schemaName', 'slug']);
    assert.ok(Object.isFrozen(seen));
});

test('tenancy / concurrent requests keep their own tenant across awaits', async () => {
    const run = (tenant, wait) => withTenant(tenant, async () => { await sleep(wait); return currentTenant().schemaName; });
    assert.deepEqual(await Promise.all([run(alpha, 20), run(beta, 5)]), ['tenant_alpha', 'tenant_beta']);
});

test('tenancy / schema names outside tenant_<letter><letters, digits, _> are refused', () => {
    for (const bad of [undefined, null, '', 'public', 'platform', 'pg_catalog', 'tenant_', 'tenant_a', 'tenant_1abc',
        'tenant_Alpha', 'Tenant_alpha', 'tenant_alpha;drop', 'tenant_al-pha', 'tenant_al pha', '"tenant_alpha"',
        'tenant_alpha,public', ' tenant_alpha', 'tenant_alpha\n', 'tenant_' + 'a'.repeat(42), 42]) {
        assert.throws(() => checkSchemaName(bad), { message: 'TENANT_SCHEMA_INVALID' }, String(bad));
        assert.throws(() => withTenant({ ...alpha, schemaName: bad }, () => assert.fail('callback ran')), { message: 'TENANT_SCHEMA_INVALID' });
    }
    for (const good of ['tenant_ab', 'tenant_vendorpay', 'tenant_a_1', 'tenant_' + 'a'.repeat(41)])
        assert.equal(checkSchemaName(good), good);
});

test('tenancy / a handle with a bad fixed schema is refused when it is opened', async () => {
    for (const schema of ['public', 'tenant_A', 'tenant_alpha;drop', ''])
        await assert.rejects(openDatabase({ ...unreachable, schema }), { message: 'TENANT_SCHEMA_INVALID' });
});

test('tenancy / a platform handle is allowed and does not conflict with the current tenant', async (t) => {
    const db = await openDatabase({ ...unreachable, schema: 'platform' });
    t.after(() => db.close());
    // Past the tenant checks, so it tries to connect: nothing listens on port 1.
    await assert.rejects(withTenant(beta, () => db.transaction(c => c.query('SELECT 1'))), { code: 'ECONNREFUSED' });
});

test('tenancy / a fixed schema and a different current tenant conflict before any connection', async (t) => {
    const db = await openDatabase({ ...unreachable, schema: 'tenant_alpha' });
    t.after(() => db.close());
    await assert.rejects(withTenant(beta, () => db.transaction(c => c.query('SELECT 1'))), { message: 'TENANT_CONTEXT_CONFLICT' });
    await assert.rejects(withTenant(beta, () => db.transaction(c => c.query('SELECT 1'), true)), { message: 'TENANT_CONTEXT_CONFLICT' });
});

test('tenancy / a handle with no fixed schema and no current tenant refuses every transaction before any connection', async (t) => {
    const db = await openDatabase(unreachable);
    t.after(() => db.close());
    await assert.rejects(db.transaction(c => c.query('SELECT 1')), { message: 'TENANT_CONTEXT_REQUIRED' });
    await assert.rejects(db.transaction(c => c.query('SELECT 1'), true), { message: 'TENANT_CONTEXT_REQUIRED' });
});
