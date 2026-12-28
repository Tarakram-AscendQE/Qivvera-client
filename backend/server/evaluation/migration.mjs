import { readFileSync } from 'node:fs';
import { digest } from '../assurance/contracts.mjs';

/**
 * The obligation-workflow add-on (spec/obligation-workflow/) keeps its own version ledger,
 * evaluation_migrations, as PR assurance does. Nothing is added under backend/migrations/, whose paths are
 * part of published verifier digests. Additive: no existing table is changed.
 *
 *   1  application registration: integrations (encrypted secrets), application roles, store bindings,
 *      AI-processing consents
 *   2  change capture: change details, Jira import previews (actor-bound, short-lived) and Jira imports
 *   3  PR evaluation: evaluations (fixed identity, one open per change), steps, append-only events
 *   4  indexing: pgvector (schema extensions), RAG collections with row-level security by per-connection scope
 *      (P-29), index cursors and index runs
 *   5  the evaluation's saved flow: tool calls, evidence ledger, facts and exact quotes, candidates (final once
 *      dropped or published), validation flags, and per published obligation its details and facts
 *   6  review notifications, and the frozen obligation set with its items (never changed once written)
 *   7  notification kinds for both directions of the review loop: a decision, a withdrawal, speculation ready
 *   8  agent-speculated obligations: the speculation table (content and the Critic's words fixed, final rows final) and the
 *      SPECULATED origin of an obligation
 *   9  the names of the changed items an obligation says it is about (covers)
 *  10  versions: an evaluation can be the active one or set aside; one active and one running per change
 *  11  policy mapping of a frozen set: rounds (status forward only, commit written once), the pinned policies, proposals,
 *      the Author's decisions, items and suggested policies (all written once), and three verification notification kinds
 *  12  the automation repository as an index source (test-sources)
 *  13  test coverage of a frozen set: checks and their items (never changed once ended), and two notification kinds
 *  14  verification plans: a coverage check keeps the tests it read, a pinned policy its check and severity; plans, their
 *      approvals and two notification kinds
 *  15  verification runs: one run of an approved plan (final once ended), the evidence it reported, and a notification kind
 *  16  verification results: what a completed run means for the frozen set (written once), and a notification kind
 *  17  a test that disagrees with its obligation: checks of one failed test, the conflicts found and the Author's answers (written once), and
 *      a notification kind
 *  18  the execution worker: an application's start steps (each version written once), and on a run who runs it, the worker's lease, the
 *      images used and the log
 *
 * A released version's SQL never changes: its checksum is verified on every start. It runs after the workspace
 * schema (it references applications and workspace_users).
 */
const MIGRATIONS = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18].map(version => {
    const sql = readFileSync(new URL(`./schema-v${version}.sql`, import.meta.url), 'utf8');
    return Object.freeze({ version, sql, checksum: digest(sql) });
}));
export const evaluationChecksums = Object.freeze(Object.fromEntries(MIGRATIONS.map(m => [m.version, m.checksum])));
export const EVALUATION_SCHEMA_VERSION = MIGRATIONS.at(-1).version;
const LEDGER = `CREATE TABLE IF NOT EXISTS evaluation_migrations (
  version INTEGER PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)`;

function checkLedger(rows) {
    if (rows.some(r => Number(r.version) > EVALUATION_SCHEMA_VERSION)) throw new Error('EVALUATION_SCHEMA_NEWER_THAN_APPLICATION');
    for (const r of rows) {
        if (r.checksum !== evaluationChecksums[Number(r.version)]) throw new Error('EVALUATION_MIGRATION_CHECKSUM_MISMATCH');
    }
}

export async function migrateEvaluation(db) {
    return db.transaction(async c => {
        // The same lock as the workspace migrations, so DDL never runs concurrently with them.
        await c.query('SELECT pg_advisory_xact_lock(78124422)');
        await c.exec(LEDGER);
        const rows = (await c.query('SELECT version, checksum FROM evaluation_migrations ORDER BY version')).rows;
        checkLedger(rows);
        for (const migration of MIGRATIONS) {
            if (rows.some(r => Number(r.version) === migration.version)) continue;
            await c.exec(migration.sql);
            await c.query('INSERT INTO evaluation_migrations(version, checksum, applied_at) VALUES ($1, $2, $3)',
                [migration.version, migration.checksum, new Date().toISOString()]);
        }
    });
}

/** Read-only: fails unless exactly these versions of the add-on tables are applied. */
export async function requireEvaluation(db) {
    return db.transaction(async c => {
        const exists = (await c.query("SELECT to_regclass('evaluation_migrations') AS ledger")).rows[0]?.ledger;
        if (!exists) throw new Error('EVALUATION_MIGRATION_REQUIRED');
        const rows = (await c.query('SELECT version, checksum FROM evaluation_migrations ORDER BY version')).rows;
        const current = rows.length === MIGRATIONS.length &&
            MIGRATIONS.every(m => rows.some(r => Number(r.version) === m.version && r.checksum === m.checksum));
        if (!current) throw new Error('EVALUATION_MIGRATION_REQUIRED');
    }, true);
}
