/**
 * The tenant this web server serves. In this phase one server serves one tenant, named by QIVVERA_TENANT;
 * choosing the tenant from the sign-in address is the next module (tenant-auth).
 *
 * Startup refuses, so the process stops with a clear code:
 *   ADOPTION_REQUIRED            Qivvera's tables are still in public (npm run tenants -- adopt-public <slug>)
 *   PLATFORM_MIGRATION_REQUIRED  the platform schema is missing, changed or newer (npm run migrate)
 *   TENANT_REQUIRED              no tenant named (set QIVVERA_TENANT)
 *   TENANT_SLUG_INVALID          the name is not a tenant slug
 *   TENANT_NOT_FOUND             no such tenant
 *   TENANT_SUSPENDED             the tenant is suspended
 *   TENANT_NOT_READY             the tenant is still being provisioned (npm run tenants -- create)
 *   WEBHOOK_TENANT_REQUIRED      GitHub webhooks are enabled but QIVVERA_WEBHOOK_TENANT names no tenant
 * A tenant whose own schema is out of date still starts: its requests get 503 until it is migrated (T6).
 * Webhook deliveries carry no sign-in, so they are stored in the one tenant QIVVERA_WEBHOOK_TENANT names (T4).
 *
 * Local review mode (QIVVERA_MIGRATE_LOCAL=true) creates the tenant when needed (`local` when none is named)
 * and brings its schema up to date, as local mode always has.
 */
import { openDatabase } from '../workflow-store.mjs';
import { requireAdopted } from './adopt.mjs';
import { createTenantGate } from './gate.mjs';
import { provisionTenant } from './provision.mjs';
import { openTenantRegistry } from './registry.mjs';
import { migrateTenantSchema } from './tenant-schema.mjs';

export async function resolveServedTenant(cfg) {
    const local = cfg.database.migrate === true;
    await requireAdopted(cfg.database);
    const slug = cfg.tenant ?? (local ? 'local' : null);
    if (!slug) throw new Error('TENANT_REQUIRED');
    if (local) {
        const tenant = await provisionTenant(cfg.database, { slug, displayName: slug === 'local' ? 'Local review' : slug, createdBy: 'local-review' });
        const db = await openDatabase({ ...cfg.database, schema: tenant.schemaName });
        try { await migrateTenantSchema(db); } finally { await db.close(); }
    }
    return activeReadyTenant(cfg, slug);
}

/** The tenant webhook deliveries are stored in, or null when webhooks are off. */
export async function resolveWebhookTenant(cfg, webhooksEnabled) {
    if (!webhooksEnabled) return null;
    if (!cfg.webhookTenant) throw new Error('WEBHOOK_TENANT_REQUIRED');
    return activeReadyTenant(cfg, cfg.webhookTenant);
}

async function activeReadyTenant(cfg, slug) {
    const registry = await openTenantRegistry(cfg.database);
    try {
        const tenant = await registry.findBySlug(slug);
        if (!tenant) throw new Error('TENANT_NOT_FOUND');
        if (tenant.status !== 'ACTIVE') throw new Error('TENANT_SUSPENDED');
        if (tenant.provisioning !== 'READY') throw new Error('TENANT_NOT_READY');
        return tenant;
    } finally { await registry.close(); }
}

/** The per-tenant gate on its own small handle. Close it at shutdown. */
export async function openServedGate(cfg) {
    const db = await openDatabase(cfg.database);
    return { gate: createTenantGate(db), close: () => db.close() };
}

/** Whether the tenant's schema is current now. Any failure other than "out of date" stops startup. */
export async function servedSchemaIsCurrent(gate, tenant) {
    try { await gate.check(tenant); return true; }
    catch (error) { if (error?.message === 'TENANT_SCHEMA_OUT_OF_DATE') return false; throw error; }
}
