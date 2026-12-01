/**
 * Which tenant an operator script (accounts, pr-assurance-reset, migrate:pr-assurance) works on:
 * `--tenant <slug>`, or the only tenant when exactly one exists.
 *
 * Refuses: ADOPTION_REQUIRED (Qivvera's tables still in public), PLATFORM_MIGRATION_REQUIRED, TENANT_SLUG_INVALID,
 * TENANT_NOT_FOUND, TENANT_NOT_READY (still being provisioned), NO_TENANTS, and TENANT_REQUIRED when more than one
 * tenant exists and none is named. A suspended tenant is allowed: an operator may still need to manage it.
 */
import { requireAdopted } from './adopt.mjs';
import { openTenantRegistry } from './registry.mjs';

/** Removes `--tenant <slug>` from the arguments. Returns the slug (or null) and the remaining arguments. */
export function takeTenantArgument(argv) {
    const rest = [];
    let slug = null;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] !== '--tenant') { rest.push(argv[i]); continue; }
        if (slug !== null || i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error('TENANT_ARGUMENT_INVALID');
        slug = argv[++i];
    }
    return { slug, rest };
}

export async function resolveScriptTenant(database, slug) {
    await requireAdopted(database);
    const registry = await openTenantRegistry(database);
    try {
        let tenant;
        if (slug !== null && slug !== undefined) {
            tenant = await registry.findBySlug(slug);
            if (!tenant) throw new Error('TENANT_NOT_FOUND');
        } else {
            const all = await registry.list();
            if (all.length === 0) throw new Error('NO_TENANTS');
            if (all.length > 1) throw new Error('TENANT_REQUIRED');
            tenant = all[0];
        }
        if (tenant.provisioning !== 'READY') throw new Error('TENANT_NOT_READY');
        return tenant;
    } finally { await registry.close(); }
}
