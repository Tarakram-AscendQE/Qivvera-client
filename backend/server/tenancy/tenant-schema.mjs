/**
 * The one list of tenant-schema migrations and checks. `npm run migrate`, `tenants create` and the per-tenant
 * gate all use it, so they cannot disagree.
 *
 * Each function takes a handle fixed to one tenant schema (openDatabase({ schema })) or runs inside withTenant.
 * Migration files and checksums are unchanged (spec A3): every tenant schema runs the same ones, in the order
 * backend/scripts/migrate.mjs has always used, and a new tenant runs all of them on an empty schema.
 */
import { migrateDatabase, requireSchema } from '../workflow-store.mjs';
import { migrateAssurance, requireAssurance } from '../assurance/migration.mjs';
import { migrateResolution } from '../resolution/migration.mjs';
import { migrateIntake, requireIntake } from '../intake/migration.mjs';
import { migrateDrafting } from '../drafting/migration.mjs';
import { migrateTemplates } from '../templates/migration.mjs';
import { migrateAccounts } from '../accounts/migration.mjs';
import { migrateWebhooks, requireWebhooks } from '../intake/webhook-migration.mjs';
import { migratePrAssurance, requirePrAssurance } from '../pr-assurance/migration.mjs';
import { migrateEvaluation, requireEvaluation } from '../evaluation/migration.mjs';
import { storeRuleSnapshots } from '../pr-assurance/repository.mjs';
import { loadBundledSnapshots } from '../pr-assurance/rules.mjs';

/** Workspace schema 2 → 9, then the PR-assurance and obligation-workflow add-ons, each with its own ledger. */
const MIGRATIONS = Object.freeze([migrateDatabase, migrateAssurance, migrateResolution, migrateIntake, migrateDrafting,
    migrateTemplates, migrateAccounts, migrateWebhooks, migratePrAssurance, migrateEvaluation]);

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
    await outOfDateAs(async () => {
        await requireWorkspace(db);
        await requirePrAssurance(db);
        await requireEvaluation(db);
    });
}

/**
 * What the assurance worker needs, exactly as its repository checks at open: assurance, and intake when
 * generalization is on. Its narrow login cannot read the PR-assurance ledger, and it never touches those tables.
 */
export async function requireWorkerSchema(db, { generalizationEnabled = false } = {}) {
    await outOfDateAs(async () => {
        await requireAssurance(db);
        if (generalizationEnabled) await requireIntake(db);
    });
}

async function requireWorkspace(db) {
    await requireSchema(db);
    await requireWebhooks(db); // In turn checks accounts, templates, drafting, intake, resolution and assurance.
}

async function outOfDateAs(checks) {
    try { await checks(); }
    catch (e) {
        // 42P01: no ledger table, for example because the tenant's schema does not exist.
        if (/_MIGRATION_REQUIRED$/.test(e?.message ?? '') || e?.code === '42P01') throw new Error('TENANT_SCHEMA_OUT_OF_DATE');
        throw e;
    }
}
