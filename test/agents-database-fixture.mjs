/**
 * A migrated tenant database for the Python agents-service tests (agents/tests), so the agents service is tested
 * against the same schema the backend creates, from Qivvera's one migration system.
 *
 * Run under `node scripts/with-postgres.mjs` (QIVVERA_TEST_POSTGRES_URL). Prints one JSON line:
 *   { url, tenant: 'test', schema: 'tenant_test', pendingTenant: 'pending' }
 * Tenant `test` is READY and fully migrated; tenant `pending` is registered but not provisioned. The database is
 * removed with the container when with-postgres stops it.
 */
import { createDisposableDatabase } from './postgres-fixture-database.mjs';
import { openDatabase } from '../backend/server/workflow-store.mjs';
import { migrateTenantSchema } from '../backend/server/tenancy/tenant-schema.mjs';
import { openTenantRegistry } from '../backend/server/tenancy/registry.mjs';

const { db } = await createDisposableDatabase();
const database = await openDatabase(db);
try { await migrateTenantSchema(database); } finally { await database.close(); }
const registry = await openTenantRegistry({ ...db, schema: undefined, migrate: false });
try {
  if (!(await registry.findBySlug('pending'))) await registry.create({ slug: 'pending', displayName: 'Pending tenant', createdBy: 'test-fixture' });
} finally { await registry.close(); }
console.log(JSON.stringify({ url: db.connectionString, tenant: 'test', schema: db.schema, pendingTenant: 'pending' }));
