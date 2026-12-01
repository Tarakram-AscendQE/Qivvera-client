/**
 * Which tenant the current request, job or script works for.
 *
 * The tenant always comes from the server side (session, configuration, operator command), never from a
 * request body, query or params. `transaction()` in workflow-store.mjs reads it and points PostgreSQL's
 * search_path at the tenant's schema for that one transaction.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const SCHEMA = /^tenant_[a-z][a-z0-9_]{1,40}$/;
const current = new AsyncLocalStorage();
/** The shared schema that lists the tenants. It is never a tenant: withTenant refuses it. */
export const PLATFORM_SCHEMA = 'platform';

/** Returns `name` when it is a valid tenant schema name; otherwise throws TENANT_SCHEMA_INVALID. */
export function checkSchemaName(name) {
    if (typeof name !== 'string' || !SCHEMA.test(name)) throw new Error('TENANT_SCHEMA_INVALID');
    return name;
}

/** Runs `fn` with `tenant` as the current tenant, including everything `fn` awaits. */
export function withTenant(tenant, fn) {
    checkSchemaName(tenant?.schemaName);
    return current.run(Object.freeze({ id: tenant.id, slug: tenant.slug, schemaName: tenant.schemaName }), fn);
}

/** The current tenant. Throws TENANT_CONTEXT_REQUIRED when there is none. */
export function currentTenant() {
    const tenant = current.getStore();
    if (!tenant) throw new Error('TENANT_CONTEXT_REQUIRED');
    return tenant;
}

/**
 * The current tenant, or undefined. Only `transaction()` uses this, for the temporary no-tenant fallback
 * that keeps today's `public` behaviour; Task 14 of the tenancy-foundation plan removes it.
 */
export function optionalTenant() {
    return current.getStore();
}
