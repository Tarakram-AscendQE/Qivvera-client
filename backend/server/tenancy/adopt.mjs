/**
 * adopt-public / release-public: today's data in `public` becomes tenant #1 (tenant_<slug>), or goes back.
 *
 * Each runs in one transaction, so a failure leaves the database exactly as it was. No row is copied or
 * rewritten: only the schema's name changes. Before and after, every table in the schema is fingerprinted
 * (definitions and rows, PR-assurance tables included) and the two fingerprints must be identical. Adoption
 * then checks every stored assurance run and evidence digest inside the new tenant schema.
 *
 * Never run against a live or shared database without the user's explicit go-ahead.
 */
import { createHash } from 'node:crypto';
import { openDatabase } from '../workflow-store.mjs';
import { PLATFORM_SCHEMA } from './context.mjs';
import { applyPlatformMigrations } from './migration.mjs';
import { checkSlug, checkTenantFields, insertTenant } from './registry.mjs';
import { schemaDefinitions, digestJSON, quoteIdentifier } from '../operations/common.mjs';
import { validateStoredRun } from '../assurance/integrity.mjs';
import { digest } from '../assurance/contracts.mjs';

/** Every relation, the definitions (without the schema's name) and a digest of every table's rows. */
export async function schemaSnapshot(c, schema) {
    const relations = (await c.query(`SELECT c.relname AS name, c.relkind AS kind FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND c.relkind IN ('r','p','v','m','f','S') ORDER BY c.relname COLLATE "C"`, [schema])).rows;
    const definitions = await schemaDefinitions(c, schema);
    const tables = []; let totalRows = 0;
    for (const { name } of relations.filter(relation => relation.kind === 'r')) {
        const hash = createHash('sha256'); let count = 0;
        await c.query(`DECLARE adoption_rows NO SCROLL CURSOR FOR SELECT row_to_json(t)::text AS value
            FROM ${quoteIdentifier(schema)}.${quoteIdentifier(name)} t ORDER BY row_to_json(t)::text COLLATE "C"`);
        try {
            while (true) {
                const batch = (await c.query('FETCH FORWARD 256 FROM adoption_rows')).rows;
                if (!batch.length) break;
                for (const row of batch) { hash.update(row.value).update('\n'); count++; }
            }
        } finally { await c.query('CLOSE adoption_rows'); }
        totalRows += count;
        tables.push({ table: name, rows: count, digest: hash.digest('hex') });
    }
    return { relations, definitionsDigest: digestJSON(definitions), tables, totalRows, contentDigest: digestJSON(tables) };
}

const exists = async (c, sql, params) => (await c.query(sql, params)).rows.length > 0;
const namespaceExists = (c, name) => exists(c, 'SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$1', [name]);
const tableExists = (c, schema, table) => exists(c, `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n
    ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2 AND c.relkind='r'`, [schema, table]);

/** With search_path on the tenant schema: every stored run and evidence manifest must still verify. */
async function verifyEvidence(c, schema) {
    if (!(await tableExists(c, schema, 'assurance_runs'))) return { runsVerified: 0, evidenceVerified: 0 };
    try {
        const runs = (await c.query('SELECT * FROM assurance_runs ORDER BY id')).rows;
        for (const row of runs) await validateStoredRun(c, row);
        const evidence = (await c.query('SELECT run_id, manifest, digest FROM assurance_evidence ORDER BY run_id')).rows;
        for (const row of evidence) {
            const manifest = JSON.parse(row.manifest);
            if (digest(manifest) !== row.digest || manifest.runId !== row.run_id) throw new Error('EVIDENCE_DIGEST_MISMATCH');
        }
        return { runsVerified: runs.length, evidenceVerified: evidence.length };
    } catch { throw new Error('ADOPTION_EVIDENCE_INVALID'); }
}
async function ledgerVersions(c, schema) {
    const versions = async table => (await tableExists(c, schema, table))
        ? (await c.query(`SELECT version FROM ${quoteIdentifier(schema)}.${table} ORDER BY version`)).rows.map(row => Number(row.version)) : [];
    return { workspace: await versions('qivvera_migrations'), prAssurance: await versions('pr_assurance_migrations') };
}
function sameSnapshot(before, after, code) {
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error(code);
}
const receipt = (action, slug, snapshot, extra) => ({ schema: 'qivvera.tenant-adoption/1', action, slug,
    tables: snapshot.tables.length, totalRows: snapshot.totalRows, definitionsDigest: snapshot.definitionsDigest,
    contentDigest: snapshot.contentDigest, ...extra, completedAt: new Date().toISOString() });

/** Fails with ADOPTION_REQUIRED while Qivvera's tables are still in public and no platform schema exists. */
export async function requireAdopted({ connectionString, sslMode, ca } = {}) {
    const db = await openDatabase({ connectionString, sslMode, ca, schema: PLATFORM_SCHEMA });
    try {
        // The catalog, not a name lookup: after adoption no role may use the new public, and the server's narrow
        // runtime login must still pass this check.
        const unadopted = await db.transaction(async c => (await c.query(`SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
                JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='qivvera_migrations' AND c.relkind='r')
            AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname='platform') AS unadopted`)).rows[0].unadopted, true);
        if (unadopted) throw new Error('ADOPTION_REQUIRED');
    } finally { await db.close(); }
}

async function inPlatformTransaction({ connectionString, sslMode, ca }, fn) {
    const db = await openDatabase({ connectionString, sslMode, ca, schema: PLATFORM_SCHEMA });
    try {
        return await db.transaction(async c => {
            // The migration lock: no migration or provisioning runs while the schemas are renamed.
            await c.query('SELECT pg_advisory_xact_lock(78124422)');
            return fn(c);
        });
    } finally { await db.close(); }
}

/**
 * Renames public to tenant_<slug>, creates an empty public that nobody can create objects in, and registers
 * the tenant as ACTIVE + READY. Only for tenant #1: refused once any tenant exists.
 */
export async function adoptPublic(options, tenant) {
    const fields = checkTenantFields(tenant);
    const schemaName = 'tenant_' + fields.slug, target = quoteIdentifier(schemaName);
    return inPlatformTransaction(options, async c => {
        if (!(await tableExists(c, 'public', 'qivvera_migrations'))) throw new Error('ADOPTION_NOTHING_TO_ADOPT');
        if (await namespaceExists(c, schemaName)) throw new Error('ADOPTION_TARGET_EXISTS');
        await applyPlatformMigrations(c);
        if ((await c.query('SELECT count(*)::int AS n FROM platform.tenants')).rows[0].n) throw new Error('ADOPTION_TENANT_EXISTS');
        const before = await schemaSnapshot(c, 'public');
        await c.exec(`ALTER SCHEMA public RENAME TO ${target}`);
        await c.exec('CREATE SCHEMA public; REVOKE ALL ON SCHEMA public FROM PUBLIC; REVOKE CREATE ON SCHEMA public FROM CURRENT_USER');
        const after = await schemaSnapshot(c, schemaName);
        sameSnapshot(before, after, 'ADOPTION_CONTENT_CHANGED');
        await c.query("SELECT set_config('search_path', $1, true)", [schemaName]);
        const verified = await verifyEvidence(c, schemaName);
        await insertTenant(c, fields, 'READY');
        return receipt('adopt-public', fields.slug, after, { schemaName, ...verified, ledgers: await ledgerVersions(c, schemaName) });
    });
}

/** Reverses adoptPublic. Allowed only while this tenant is the only one and the new public is still empty. */
export async function releasePublic(options, slug) {
    checkSlug(slug);
    const schemaName = 'tenant_' + slug;
    return inPlatformTransaction(options, async c => {
        if (!(await tableExists(c, 'platform', 'tenants'))) throw new Error('RELEASE_NOTHING_TO_RELEASE');
        const tenants = (await c.query('SELECT slug FROM platform.tenants')).rows;
        if (!tenants.some(row => row.slug === slug)) throw new Error('TENANT_NOT_FOUND');
        if (tenants.length !== 1) throw new Error('RELEASE_REQUIRES_ONLY_TENANT');
        if (await exists(c, `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='public'`, [])) throw new Error('RELEASE_PUBLIC_NOT_EMPTY');
        const before = await schemaSnapshot(c, schemaName);
        await c.exec(`DROP SCHEMA IF EXISTS public; ALTER SCHEMA ${quoteIdentifier(schemaName)} RENAME TO public`);
        const after = await schemaSnapshot(c, 'public');
        sameSnapshot(before, after, 'RELEASE_CONTENT_CHANGED');
        await c.exec('DROP TABLE platform.tenants, platform.platform_migrations; DROP SCHEMA platform');
        return receipt('release-public', slug, after, { schemaName: 'public', ledgers: await ledgerVersions(c, 'public') });
    });
}
