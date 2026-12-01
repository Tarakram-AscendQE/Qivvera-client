/**
 * Creates a tenant: PENDING → CREATE SCHEMA tenant_<slug> → SCHEMA_READY → every tenant migration → READY.
 *
 * A failure records FAILED with a short error code (never a message, which could contain data) and is passed on.
 * Running it again finishes the job: the schema step and every migration are safe to repeat. A tenant that is
 * already READY is returned unchanged.
 */
import { openDatabase } from '../workflow-store.mjs';
import { quoteIdentifier } from '../operations/common.mjs';
import { checkTenantFields, openTenantRegistry } from './registry.mjs';
import { migrateTenantSchema, requireTenantSchema } from './tenant-schema.mjs';

/** An application code such as TEMPLATES_MIGRATION_REQUIRED, a PostgreSQL SQLSTATE, or a fixed fallback. */
export function failureCode(error) {
    if (/^[A-Z][A-Z0-9_]+$/.test(error?.message ?? '')) return error.message;
    if (/^[0-9A-Z]{5}$/.test(error?.code ?? '')) return 'POSTGRES_' + error.code;
    return 'PROVISIONING_FAILED';
}

export async function provisionTenant({ connectionString, sslMode, ca } = {}, tenant) {
    const fields = checkTenantFields(tenant), schemaName = 'tenant_' + fields.slug;
    const registry = await openTenantRegistry({ connectionString, sslMode, ca, migrate: true });
    let db;
    try {
        let current = await registry.findBySlug(fields.slug) ?? await registry.create(fields);
        if (current.provisioning === 'READY') return current;
        try {
            db = await openDatabase({ connectionString, sslMode, ca, schema: schemaName });
            if (current.provisioning !== 'SCHEMA_READY') {
                await db.transaction(async c => {
                    await c.query('SELECT pg_advisory_xact_lock(78124422)');
                    await c.exec(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schemaName)}`);
                });
                current = await registry.setProvisioning(fields.slug, 'SCHEMA_READY');
            }
            await migrateTenantSchema(db);
            await requireTenantSchema(db);
            return await registry.setProvisioning(fields.slug, 'READY');
        } catch (error) {
            await registry.setProvisioning(fields.slug, 'FAILED', failureCode(error));
            throw error;
        }
    } finally {
        await db?.close();
        await registry.close();
    }
}
