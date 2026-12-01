/**
 * A disposable PostgreSQL database for fixtures and demos that are not node:test files
 * (node:test files use test/postgres-test-database.mjs). Needs QIVVERA_TEST_POSTGRES_URL, which
 * `node scripts/with-postgres.mjs` sets. Call `drop()` when finished.
 *
 * Every suite works inside one tenant schema, as the application does (tenancy-foundation Task 7): the
 * returned options are fixed to TEST_SCHEMA, and public stays empty.
 */
import { createDatabase, dropDatabase } from '../scripts/postgres-container.mjs';
import { requireDisposablePostgresURL } from './postgres-safety.mjs';

export const TEST_SCHEMA = 'tenant_test';

/**
 * Makes a disposable database a tenant database: the platform schema, tenant `test` registered as READY and
 * an empty tenant_test schema, which each suite migrates itself (some suites start from older schema states).
 * New connections default to tenant_test, so a suite's own SQL lands there too. Safe to repeat.
 *
 * `defaultSearchPath: false` leaves out that stored database setting, for the operations suite: the recovery
 * rehearsal rightly refuses a database with stored settings, because a backup does not carry them.
 */
export async function prepareTenantDatabase(connectionString, { defaultSearchPath = true } = {}) {
  requireDisposablePostgresURL(connectionString);
  const { openTenantRegistry } = await import('../backend/server/tenancy/registry.mjs');
  const { openDatabase } = await import('../backend/server/workflow-store.mjs');
  const options = { driver: 'postgres', connectionString, sslMode: 'disable' };
  const registry = await openTenantRegistry({ ...options, migrate: true });
  const platform = await openDatabase({ ...options, schema: 'platform' });
  try {
    if (!(await registry.findBySlug('test'))) {
      await registry.create({ slug: 'test', displayName: 'Test tenant', createdBy: 'test-fixture' });
      await platform.transaction(c => c.exec(`CREATE SCHEMA IF NOT EXISTS ${TEST_SCHEMA}`));
      await registry.setProvisioning('test', 'SCHEMA_READY');
      await registry.setProvisioning('test', 'READY');
    }
    const database = decodeURIComponent(new URL(connectionString).pathname.slice(1));
    if (!/^qivvera_test_[a-z0-9_]+$/.test(database)) throw new Error('INVALID_TEST_DATABASE_NAME');
    if (defaultSearchPath) await platform.transaction(c => c.exec(`ALTER DATABASE ${database} SET search_path = ${TEST_SCHEMA}`));
  } finally {
    await platform.close();
    await registry.close();
  }
  return { ...options, schema: TEST_SCHEMA };
}

/** For suites that share one database and reset it per test: an empty tenant_test and a fresh platform schema. */
export async function resetTenantDatabase(connectionString) {
  requireDisposablePostgresURL(connectionString);
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString });
  try { await pool.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE; DROP SCHEMA IF EXISTS platform CASCADE`); }
  finally { await pool.end(); }
  return prepareTenantDatabase(connectionString);
}

/** `tenant: false` gives a plain database without the platform schema or a tenant, for the tenancy suites. */
export async function createDisposableDatabase({ tenant = true } = {}) {
  const admin = process.env.QIVVERA_TEST_POSTGRES_URL;
  if (!admin) throw new Error('No test PostgreSQL. Run through `node scripts/with-postgres.mjs` (npm test does this).');
  const connectionString = requireDisposablePostgresURL(await createDatabase(admin));
  const db = tenant ? await prepareTenantDatabase(connectionString) : { driver: 'postgres', connectionString, sslMode: 'disable' };
  return { db, tenant, drop: () => dropDatabase(admin, connectionString) };
}

/**
 * The database `qivvera_test_<name>`, created on first use and reused afterwards — for a fixture that is
 * restarted against the same records (for example to check that sessions survive a restart).
 */
export async function namedDisposableDatabase(name) {
  const admin = process.env.QIVVERA_TEST_POSTGRES_URL;
  if (!admin) throw new Error('No test PostgreSQL. Run through `node scripts/with-postgres.mjs`.');
  if (!/^[a-z0-9_]{1,40}$/.test(name)) throw new Error('INVALID_TEST_DATABASE_NAME');
  const url = new URL(admin);
  url.pathname = '/qivvera_test_' + name;
  if (!(await databaseExists(admin, 'qivvera_test_' + name))) await createDatabase(admin, name);
  return prepareTenantDatabase(requireDisposablePostgresURL(url.toString()));
}

/** Names of the tables in public. A suite that runs inside its tenant schema leaves none. */
export async function tablesInPublic(connectionString) {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return (await client.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1")).rows.map(r => r.tablename);
  } finally {
    await client.end();
  }
}

async function databaseExists(admin, database) {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: admin });
  await client.connect();
  try {
    return (await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [database])).rowCount === 1;
  } finally {
    await client.end();
  }
}
