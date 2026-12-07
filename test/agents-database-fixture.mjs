/**
 * A migrated tenant database and a running backend for the Python agents-service tests (agents/tests), so the agents
 * service is tested against the same schema, grants and internal routes the backend really has (P-32).
 *
 * Run under `node scripts/with-postgres.mjs` (QIVVERA_TEST_POSTGRES_URL), after `npm run build` (dist/api), with
 * QIVVERA_AGENTS_SERVICE_TOKEN set to the token the tests use. Prints one JSON line:
 *   { url, agentsUrl, readerUrl, tenant: 'test', schema: 'tenant_test', pendingTenant: 'pending', applications: [A, B],
 *     backendUrl }
 * `url` is the owner. `agentsUrl` and `readerUrl` are the two logins of agents-permissions.sql, applied for tenant_test.
 * Tenant `pending` is registered but not provisioned. `backendUrl` is a backend serving tenant `test` on 127.0.0.1,
 * with an agents service configured (that token; the agents address itself is never called). The process keeps
 * serving until its stdin closes. Everything goes with the container when with-postgres stops it.
 */
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { createDisposableDatabase } from './postgres-fixture-database.mjs';
import { createApplicationServer } from '../dist/api/server.js';
import { hashPassword } from '../backend/server/auth.mjs';
import { openDatabase } from '../backend/server/workflow-store.mjs';
import { openWorkflowRepository } from '../backend/server/workflow-repository.mjs';
import { openEvaluationService } from '../backend/server/evaluation/service.mjs';
import { loadIntegrationSealer } from '../backend/server/evaluation/credentials.mjs';
import { storeSecretScope } from '../backend/server/evaluation/indexing.mjs';
import { migrateTenantSchema } from '../backend/server/tenancy/tenant-schema.mjs';
import { openTenantRegistry } from '../backend/server/tenancy/registry.mjs';

const token = process.env.QIVVERA_AGENTS_SERVICE_TOKEN ?? '';
if (token.length < 32) throw new Error('Set QIVVERA_AGENTS_SERVICE_TOKEN (at least 32 characters): the token the tests use.');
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

// The tenant's read-only login for agent queries, bound as `npm run stores -- bind-vector` does: the backend runs the
// agents' queries with it (P-32), so its password never reaches the agents service.
const credentialKey = randomBytes(32).toString('base64');
const sealed = loadIntegrationSealer({ QIVVERA_CREDENTIAL_KEY: credentialKey }).seal(password, ...storeSecretScope('test', 'VECTOR'));
const binder = new pg.Client({ connectionString: db.connectionString });
await binder.connect();
try {
  await binder.query(`INSERT INTO ${db.schema}.store_bindings (id, scope, application_id, kind, provider, config, secret_ciphertext, key_id, created_by, created_at)
    VALUES ($1, 'TENANT', NULL, 'VECTOR', 'pgvector', $2, $3, $4, 'test-fixture', $5)`, [randomUUID(), JSON.stringify({ role: reader }), sealed.ciphertext, sealed.keyId, new Date().toISOString()]);
} finally { await binder.end(); }

// The backend the agents service calls (P-32). No workspace account can sign in: its password is random and unused.
const workflow = await openWorkflowRepository({ ...db, migrate: false });
const evaluation = await openEvaluationService({ database: db, secretEnv: { QIVVERA_CREDENTIAL_KEY: credentialKey,
  QIVVERA_AGENTS_URL: 'http://127.0.0.1:9', QIVVERA_AGENTS_SERVICE_TOKEN: token } });
const origin = 'http://127.0.0.1:9';
const server = createApplicationServer({ repository: workflow, evaluation, publicOrigin: origin,
  accounts: [{ email: 'fixture@example.test', roles: ['AUTHOR'], passwordHash: hashPassword(randomBytes(24).toString('hex')) }] });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
console.log(JSON.stringify({ url: db.connectionString, agentsUrl: login(agents), readerUrl: login(reader), tenant: 'test', schema: db.schema,
  pendingTenant: 'pending', applications, backendUrl: `http://127.0.0.1:${server.address().port}` }));
process.stdin.on('end', async () => {
  server.close();
  await Promise.allSettled([evaluation.close(), workflow.close()]);
  process.exit(0);
});
process.stdin.resume();
