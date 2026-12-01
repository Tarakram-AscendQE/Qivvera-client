/**
 * The one list of tenant-schema migrations and checks. `npm run migrate`, `tenants create` and the per-tenant
 * gate all use it, so they cannot disagree.
 *
 * Each function takes a handle fixed to one tenant schema (openDatabase({ schema })) or runs inside withTenant.
 * Migration files and checksums are unchanged (spec A3): every tenant schema runs the same ones, in the order
 * backend/scripts/migrate.mjs has always used, and a new tenant runs all of them on an empty schema.
 */
import { migrateDatabase, requireSchema } from '../workflow-store.mjs';
import { migrateAssurance } from '../assurance/migration.mjs';
import { migrateResolution } from '../resolution/migration.mjs';
import { migrateIntake } from '../intake/migration.mjs';
import { migrateDrafting } from '../drafting/migration.mjs';
import { migrateTemplates } from '../templates/migration.mjs';
import { migrateAccounts } from '../accounts/migration.mjs';
import { migrateWebhooks, requireWebhooks } from '../intake/webhook-migration.mjs';
import { migratePrAssurance, requirePrAssurance } from '../pr-assurance/migration.mjs';
import { storeRuleSnapshots } from '../pr-assurance/repository.mjs';
import { loadBundledSnapshots } from '../pr-assurance/rules.mjs';

/** Workspace schema 2 → 9, then the PR-assurance add-on, which keeps its own ledger. */
const MIGRATIONS = Object.freeze([migrateDatabase, migrateAssurance, migrateResolution, migrateIntake, migrateDrafting,
    migrateTemplates, migrateAccounts, migrateWebhooks, migratePrAssurance]);

export async function migrateTenantSchema(db) {
    for (const migrate of MIGRATIONS) await migrate(db);
    // Data, not schema: the rules snapshots shipped with this version, so runs made against them can always be
    // reassessed (the server stores none at startup when it serves tenants per request).
    await db.transaction(c => storeRuleSnapshots(c, loadBundledSnapshots().all));
}

/**
 * Every schema check, read-only. A migration missing, changed or newer than this application, or a missing
 * schema or ledger, fails with TENANT_SCHEMA_OUT_OF_DATE. Anything else (a lost connection, say) passes through.
 */
export async function requireTenantSchema(db) {
    try {
        await requireSchema(db);
        await requireWebhooks(db); // In turn checks accounts, templates, drafting, intake, resolution and assurance.
        await requirePrAssurance(db);
    } catch (e) {
        // 42P01: no qivvera_migrations table, for example because the tenant's schema does not exist.
        if (/_MIGRATION_REQUIRED$/.test(e?.message ?? '') || e?.code === '42P01') throw new Error('TENANT_SCHEMA_OUT_OF_DATE');
        throw e;
    }
}
