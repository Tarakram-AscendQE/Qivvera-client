/**
 * npm run migrate: brings the platform schema up to date, then every READY tenant's schema.
 *
 * - A broken tenant is named and the others are still migrated; the exit code is then non-zero (spec T6).
 * - A database whose Qivvera tables are still in public, with no platform schema, is refused with
 *   ADOPTION_REQUIRED: adopt it first (npm run tenants -- adopt-public <slug>).
 * - Tenants still being provisioned are skipped and named; `npm run tenants -- create` finishes them.
 * Output names tenants and fixed error codes only, never connection details.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { openDatabase } from '../server/workflow-store.mjs';
import { PLATFORM_SCHEMA } from '../server/tenancy/context.mjs';
import { openTenantRegistry } from '../server/tenancy/registry.mjs';
import { migrateTenantSchema } from '../server/tenancy/tenant-schema.mjs';
import { failureCode } from '../server/tenancy/provision.mjs';

// As in scripts/dev.mjs: a remote database (for example Neon in the US) can take longer than Node's
// default 250 ms per address to accept a connection, so every address fails with ETIMEDOUT.
setDefaultAutoSelectFamilyAttemptTimeout(1000);

try { process.loadEnvFile('.env'); } catch {}

if (!process.env.DATABASE_URL)
    throw new Error('DATABASE_URL_REQUIRED');
const database = { connectionString: process.env.DATABASE_URL, sslMode: process.env.DATABASE_SSL_MODE ?? 'verify-full', ca: process.env.DATABASE_CA };

/** Qivvera tables in public and no platform schema: today's data has not been adopted as a tenant yet. */
async function unadopted() {
    const db = await openDatabase({ ...database, schema: PLATFORM_SCHEMA });
    try {
        return await db.transaction(async c => (await c.query(`SELECT to_regclass('public.qivvera_migrations') IS NOT NULL
            AND to_regnamespace('platform') IS NULL AS unadopted`)).rows[0].unadopted, true);
    } finally { await db.close(); }
}

async function main() {
    if (await unadopted()) {
        console.error('ADOPTION_REQUIRED: Qivvera\'s tables are still in the public schema. Adopt them as a tenant first: npm run tenants -- adopt-public <slug>');
        return 1;
    }
    let registry;
    try { registry = await openTenantRegistry({ ...database, migrate: true }); }
    catch (error) { console.error(`MIGRATION_FAILED platform: ${failureCode(error)}`); return 1; }
    let failed = 0;
    try {
        console.log('platform: up to date');
        const tenants = await registry.list();
        if (!tenants.length) console.log('no tenants yet: npm run tenants -- create <slug> --name "<display name>"');
        for (const tenant of tenants) {
            const label = `tenant ${tenant.slug} (${tenant.schemaName})`;
            if (tenant.provisioning !== 'READY') {
                console.log(`${label}: skipped, provisioning ${tenant.provisioning}; finish it with npm run tenants -- create ${tenant.slug} --name "<display name>"`);
                continue;
            }
            const db = await openDatabase({ ...database, schema: tenant.schemaName });
            try {
                await migrateTenantSchema(db);
                console.log(`${label}: schema 9 and PR assurance current`);
            } catch (error) {
                failed++;
                console.error(`MIGRATION_FAILED ${label}: ${failureCode(error)}`);
            } finally { await db.close(); }
        }
    } finally { await registry.close(); }
    if (failed) console.error(`${failed} tenant(s) failed; every other tenant was migrated.`);
    return failed ? 1 : 0;
}

try { process.exitCode = await main(); }
catch {
    console.error('MIGRATION_FAILED: no secrets logged. Ask the database owner to inspect the failure.');
    process.exitCode = 1;
}
