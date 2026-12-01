/**
 * The per-tenant schema gate (spec T6). Before a tenant's request or job runs, its schema must be current.
 *
 * - A pass is remembered per tenant schema, so a healthy tenant costs no query per request.
 * - A refusal is not remembered: the tenant is checked again on its next use, so it comes back as soon as
 *   it has been migrated, without a restart.
 * - One tenant's refusal never affects another tenant.
 *
 * `db` is a shared handle without a fixed schema; each check runs inside withTenant(tenant). An out-of-date
 * schema fails with TENANT_SCHEMA_OUT_OF_DATE, which the web server answers with 503 and the worker skips.
 * `requireSchemaOf` defaults to every schema check; the worker passes requireWorkerSchema.
 */
import { withTenant } from './context.mjs';
import { requireTenantSchema } from './tenant-schema.mjs';

export function createTenantGate(db, requireSchemaOf = requireTenantSchema) {
    const ready = new Set(), pending = new Map();
    return {
        async check(tenant) {
            const key = tenant?.schemaName;
            if (ready.has(key)) return;
            // Requests that arrive together for the same tenant share one check.
            if (!pending.has(key)) {
                pending.set(key, withTenant(tenant, () => requireSchemaOf(db))
                    .then(() => { ready.add(key); })
                    .finally(() => { pending.delete(key); }));
            }
            return pending.get(key);
        }
    };
}
