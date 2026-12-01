/**
 * platform.tenants: create a tenant, move its provisioning state forward, find it by slug, list them.
 * A tenant's schema is always tenant_<slug>; the name is checked again on every read.
 */
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../workflow-store.mjs';
import { checkSchemaName, PLATFORM_SCHEMA } from './context.mjs';
import { migratePlatform, requirePlatform } from './migration.mjs';

const SLUG = /^[a-z][a-z0-9_]{1,40}$/;
const RESERVED = new Set(['public', 'platform']);
/** Provisioning target → the states it may come from. PENDING is only ever the starting state; READY is final. */
const FROM = Object.freeze({ SCHEMA_READY: ['PENDING', 'FAILED'], READY: ['SCHEMA_READY'], FAILED: ['PENDING', 'SCHEMA_READY'] });
/** How long a lookup is reused. A change made through the same registry clears it at once. */
export const TENANT_CACHE_MS = 30_000;

/** Returns `slug` when it can name a tenant; otherwise throws TENANT_SLUG_INVALID or TENANT_SLUG_RESERVED. */
export function checkSlug(slug) {
    if (typeof slug !== 'string' || !SLUG.test(slug)) throw new Error('TENANT_SLUG_INVALID');
    if (RESERVED.has(slug)) throw new Error('TENANT_SLUG_RESERVED');
    return slug;
}

/** Checks a new tenant's slug, display name and creator before any SQL; returns exactly those three fields. */
export function checkTenantFields({ slug, displayName, createdBy } = {}) {
    checkSlug(slug);
    if (typeof displayName !== 'string' || !displayName || displayName.length > 200 || displayName !== displayName.trim() ||
        /[\u0000-\u001f\u007f]/u.test(displayName)) throw new Error('TENANT_NAME_INVALID');
    if (typeof createdBy !== 'string' || !createdBy || createdBy.length > 200) throw new Error('TENANT_CREATOR_REQUIRED');
    return { slug, displayName, createdBy };
}

/**
 * Inserts an ACTIVE tenant inside the caller's transaction. `provisioning` is PENDING for a new tenant, or
 * READY when adopt-public registers data that already exists. A slug already in use fails with TENANT_SLUG_TAKEN.
 */
export async function insertTenant(c, fields, provisioning) {
    const { slug, displayName, createdBy } = checkTenantFields(fields);
    if (!['PENDING', 'READY'].includes(provisioning)) throw new Error('TENANT_PROVISIONING_INVALID');
    try {
        return toTenant((await c.query(
            `INSERT INTO platform.tenants (id, slug, schema_name, display_name, status, provisioning, created_at, created_by)
             VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $6, $7) RETURNING *`,
            [randomUUID(), slug, 'tenant_' + slug, displayName, provisioning, new Date().toISOString(), createdBy])).rows[0]);
    } catch (e) {
        if (e.code === '23505') throw new Error('TENANT_SLUG_TAKEN');
        throw e;
    }
}

function toTenant(row) {
    return Object.freeze({ id: row.id, slug: row.slug, schemaName: checkSchemaName(row.schema_name), displayName: row.display_name,
        status: row.status, provisioning: row.provisioning, provisioningError: row.provisioning_error ?? null,
        createdAt: row.created_at, createdBy: row.created_by });
}

/**
 * Opens the registry on its own handle, fixed to the platform schema. `migrate: true` brings the platform
 * schema up to date first; otherwise a missing or changed platform schema fails with PLATFORM_MIGRATION_REQUIRED.
 */
export async function openTenantRegistry({ connectionString, sslMode, ca, migrate = false, cacheMs = TENANT_CACHE_MS, now = Date.now } = {}) {
    const db = await openDatabase({ connectionString, sslMode, ca, schema: PLATFORM_SCHEMA });
    try {
        await (migrate ? migratePlatform(db) : requirePlatform(db));
    } catch (e) {
        await db.close();
        throw e;
    }
    const cache = new Map();
    const read = (sql, params) => db.transaction(async c => (await c.query(sql, params)).rows.map(toTenant), true);
    return {
        async create(tenant) {
            const fields = checkTenantFields(tenant);
            cache.delete(fields.slug);
            return db.transaction(c => insertTenant(c, fields, 'PENDING'));
        },
        /** Moves provisioning forward. FAILED needs a short error description (a code, never a secret). */
        async setProvisioning(slug, state, error) {
            checkSlug(slug);
            if (!Object.hasOwn(FROM, state)) throw new Error('TENANT_PROVISIONING_INVALID');
            if (state === 'FAILED' && (typeof error !== 'string' || !error)) throw new Error('TENANT_PROVISIONING_ERROR_REQUIRED');
            cache.delete(slug);
            return db.transaction(async c => {
                const current = (await c.query('SELECT provisioning FROM platform.tenants WHERE slug = $1 FOR UPDATE', [slug])).rows[0];
                if (!current) throw new Error('TENANT_NOT_FOUND');
                if (!FROM[state].includes(current.provisioning)) throw new Error('TENANT_PROVISIONING_INVALID');
                return toTenant((await c.query('UPDATE platform.tenants SET provisioning = $2, provisioning_error = $3 WHERE slug = $1 RETURNING *',
                    [slug, state, state === 'FAILED' ? error.slice(0, 500) : null])).rows[0]);
            });
        },
        /** The tenant with this slug, or null. */
        async findBySlug(slug) {
            checkSlug(slug);
            const hit = cache.get(slug);
            if (hit && now() - hit.at < cacheMs) return hit.tenant;
            const [tenant = null] = await read('SELECT * FROM platform.tenants WHERE slug = $1', [slug]);
            if (tenant) cache.set(slug, { tenant, at: now() });
            else cache.delete(slug);
            return tenant;
        },
        list: () => read('SELECT * FROM platform.tenants ORDER BY slug', []),
        /** The tenants that may serve requests and run work: ACTIVE and READY. */
        listReady: () => read("SELECT * FROM platform.tenants WHERE status = 'ACTIVE' AND provisioning = 'READY' ORDER BY slug", []),
        close: () => db.close()
    };
}
