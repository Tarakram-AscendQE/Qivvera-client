/**
 * A migrated tenant database for the Python agents-service tests (agents/tests), so the agents service is tested
 * against the same schema and grants the backend's migrations and templates create.
 *
 * Run under `node scripts/with-postgres.mjs` (QIVVERA_TEST_POSTGRES_URL). Prints one JSON line:
 *   { url, agentsUrl, readerUrl, tenant: 'test', schema: 'tenant_test', pendingTenant: 'pending', applications: [A, B] }
 * `url` is the owner. `agentsUrl` and `readerUrl` are the two logins of agents-permissions.sql, applied for tenant_test.
 * Tenant `pending` is registered but not provisioned. Everything goes with the container when with-postgres stops it.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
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

const suffix = randomBytes(6).toString('hex'), password = randomBytes(18).toString('hex');
const agents = `qivvera_agents_${suffix}`, reader = `qivvera_rag_reader_${suffix}`;
const owner = new pg.Client({ connectionString: db.connectionString });
await owner.connect();
const applications = [randomUUID(), randomUUID()];
try {
  for (const role of [agents, reader]) await owner.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
  await owner.query(`SET search_path = ${db.schema}`);
  await owner.query(`GRANT USAGE ON SCHEMA ${db.schema} TO ${agents}, ${reader}`);
  await owner.query(readFileSync(new URL('../backend/server/evaluation/agents-permissions.sql', import.meta.url), 'utf8')
    .replaceAll('qivvera_rag_reader', reader).replaceAll('qivvera_agents', agents));
  for (const [i, id] of applications.entries())
    await owner.query(`INSERT INTO applications (id, name, normalized_name, description, repository_url, created_at) VALUES ($1, $2, $3, '', '', $4)`,
      [id, `App ${i}`, `app-${i}-${id}`, new Date().toISOString()]);
} finally { await owner.end(); }
const login = role => { const u = new URL(db.connectionString); u.username = role; u.password = password; return u.toString(); };
console.log(JSON.stringify({ url: db.connectionString, agentsUrl: login(agents), readerUrl: login(reader), tenant: 'test', schema: db.schema,
  pendingTenant: 'pending', applications }));
