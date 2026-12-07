/** Shared in-process HTTP fixture for the obligation-workflow tests: a real server, PostgreSQL and a fake internet. */
import { once } from 'node:events';
import { randomUUID, randomBytes } from 'node:crypto';
import { createApplicationServer } from '../backend/dist/server.js';
import { hashPassword } from '../backend/server/auth.mjs';
import { openDatabase } from '../backend/server/workflow-store.mjs';
import { openWorkflowRepository } from '../backend/server/workflow-repository.mjs';
import { migrateTenantSchema } from '../backend/server/tenancy/tenant-schema.mjs';
import { openEvaluationService } from '../backend/server/evaluation/service.mjs';
import { loadIntegrationSealer } from '../backend/server/evaluation/credentials.mjs';
import { testDatabase } from './postgres-test-database.mjs';
import { body, fakeNet } from './evaluation-fakes.mjs';

export const ORIGIN = 'http://127.0.0.1:3031';
export const author = { email: 'author@example.test', roles: ['AUTHOR'] };
export const author2 = { email: 'author2@example.test', roles: ['AUTHOR'] };
export const authority = { email: 'authority@example.test', roles: ['POLICY_AUTHORITY'] };
export const viewer = { email: 'viewer@example.test', roles: ['VIEWER'] };
export const unnamed = { email: 'static-only@example.test', roles: ['AUTHOR'] }; // signs in, but has no workspace_users row
export const registration = (over = {}) => ({ application: { name: 'VendorPay ' + randomUUID().slice(0, 8), description: 'Supplier payments' }, integrations: body(), embeddingConsent: true, ...over });

export const AGENTS = { url: 'http://agents.test:8700', token: 'agents-service-token-'.padEnd(48, 'x') };

export async function fixture(t, { feature = true, key = true, agents = false } = {}) {
  const database = await testDatabase();
  const db = await openDatabase(database);
  t.after(() => db.close());
  await migrateTenantSchema(db); // workspace, accounts and both add-ons, as `npm run migrate` does
  const workflow = await openWorkflowRepository({ ...database, migrate: false });
  t.after(() => workflow.close());
  const credentialKey = randomBytes(32).toString('base64');
  let net = fakeNet();
  const setNet = overrides => { net = fakeNet(overrides); };
  const evaluation = feature ? await openEvaluationService({ database, migrate: true, fetchFn: (u, i) => net.fetchFn(u, i),
    secretEnv: { ...(key ? { QIVVERA_CREDENTIAL_KEY: credentialKey } : {}), ...(agents ? { QIVVERA_AGENTS_URL: AGENTS.url, QIVVERA_AGENTS_SERVICE_TOKEN: AGENTS.token } : {}) } }) : null;
  if (evaluation) t.after(() => evaluation.close());
  const sql = async (text, params = []) => (await db.transaction(c => c.query(text, params))).rows;
  const stamp = new Date().toISOString();
  for (const account of [author, author2, authority, viewer])
    await sql(`INSERT INTO workspace_users (id, email, password_hash, status, created_by, created_at, updated_at, password_changed_at)
      VALUES ($1, $2, 'scrypt:a:b', 'ACTIVE', 'operator@example.test', $3, $3, $3) ON CONFLICT (email) DO NOTHING`, [randomUUID(), account.email, stamp]);
  const password = randomUUID() + randomUUID();
  const server = createApplicationServer({ repository: workflow, evaluation, publicOrigin: ORIGIN,
    accounts: [author, author2, authority, viewer, unnamed].map(a => ({ ...a, passwordHash: hashPassword(password) })) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = 'GET', session, from = ORIGIN, csrf, data } = {}) => {
    const response = await fetch(base + path, { method, headers: {
      ...(method !== 'GET' ? { Origin: from, 'Content-Type': 'application/json' } : {}),
      ...(session ? { Cookie: session.cookie, 'X-CSRF-Token': csrf ?? session.csrfToken } : {}) }, ...(data !== undefined ? { body: JSON.stringify(data) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, text };
  };
  const login = async account => {
    const response = await fetch(`${base}/api/session`, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: account.email, password }) });
    return { cookie: response.headers.get('set-cookie').split(';')[0], csrfToken: (await response.json()).csrfToken };
  };
  const counts = async () => Object.fromEntries(await Promise.all(['applications', 'application_integrations', 'application_roles', 'ai_processing_consents']
    .map(async table => [table, Number((await sql(`SELECT count(*) AS n FROM ${table}`))[0].n)])));
  return { call, login, sql, counts, setNet, net: () => net, sealer: loadIntegrationSealer({ QIVVERA_CREDENTIAL_KEY: credentialKey }), workflow, credentialKey, database, base };
}
