import { readFileSync } from 'node:fs';
import { digest } from '../assurance/contracts.mjs';

/**
 * The platform schema keeps its own version ledger, platform.platform_migrations, as the PR-assurance
 * add-on does. Nothing is added under backend/migrations/, because verifier digests include those paths.
 *
 *   1  platform.tenants: every tenant, its schema name and its provisioning state
 *
 * A released version's SQL never changes: its checksum is verified on every start. All names are
 * schema-qualified, so the result does not depend on the handle's search_path.
 */
const MIGRATIONS = Object.freeze([1].map(version => {
    const sql = readFileSync(new URL(version === 1 ? './platform-schema.sql' : `./platform-schema-v${version}.sql`, import.meta.url), 'utf8');
    return Object.freeze({ version, sql, checksum: digest(sql) });
}));
const CHECKSUMS = Object.freeze(Object.fromEntries(MIGRATIONS.map(m => [m.version, m.checksum])));
export const PLATFORM_SCHEMA_VERSION = MIGRATIONS.at(-1).version;
const LEDGER = `CREATE TABLE IF NOT EXISTS platform.platform_migrations (
  version INTEGER PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)`;

export async function migratePlatform(db) {
    return db.transaction(async c => {
        // The same lock as the workspace migrations, so DDL never runs concurrently with them.
        await c.query('SELECT pg_advisory_xact_lock(78124422)');
        await applyPlatformMigrations(c);
    });
}

/** Brings the platform schema up to date inside the caller's transaction, which must hold the migration lock. */
export async function applyPlatformMigrations(c) {
    await c.exec('CREATE SCHEMA IF NOT EXISTS platform');
    await c.exec(LEDGER);
    const rows = (await c.query('SELECT version, checksum FROM platform.platform_migrations ORDER BY version')).rows;
    if (rows.some(r => Number(r.version) > PLATFORM_SCHEMA_VERSION)) throw new Error('PLATFORM_SCHEMA_NEWER_THAN_APPLICATION');
    if (rows.some(r => r.checksum !== CHECKSUMS[Number(r.version)])) throw new Error('PLATFORM_MIGRATION_CHECKSUM_MISMATCH');
    for (const migration of MIGRATIONS) {
        if (rows.some(r => Number(r.version) === migration.version)) continue;
        await c.exec(migration.sql);
        await c.query('INSERT INTO platform.platform_migrations (version, checksum, applied_at) VALUES ($1, $2, $3)',
            [migration.version, migration.checksum, new Date().toISOString()]);
    }
}

/** Read-only: fails unless exactly these platform versions are applied. The server refuses to start without them. */
export async function requirePlatform(db) {
    return db.transaction(async c => {
        const ledger = (await c.query("SELECT to_regclass('platform.platform_migrations') AS ledger")).rows[0].ledger;
        if (!ledger) throw new Error('PLATFORM_MIGRATION_REQUIRED');
        const rows = (await c.query('SELECT version, checksum FROM platform.platform_migrations ORDER BY version')).rows;
        const current = rows.length === MIGRATIONS.length &&
            MIGRATIONS.every(m => rows.some(r => Number(r.version) === m.version && r.checksum === m.checksum));
        if (!current) throw new Error('PLATFORM_MIGRATION_REQUIRED');
    }, true);
}
