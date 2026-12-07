/**
 * A separate frontend (P-33, QIVVERA_SEPARATE_FRONTEND): the app is served from PUBLIC_ORIGIN (port 3000) by another
 * server, and this backend (port 4000) serves the API only. Exactly that origin may call it across origins with its
 * cookie; every other origin gets no CORS headers, and writes keep the same-origin check and the CSRF token. Without
 * the setting, nothing changes: the backend serves the app and answers no CORS at all.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createApplicationServer } from '../backend/dist/server.js';
import { hashPassword } from '../backend/server/auth.mjs';
import { loadConfig } from '../backend/server/config.mjs';
import { openDatabase } from '../backend/server/workflow-store.mjs';
import { openWorkflowRepository } from '../backend/server/workflow-repository.mjs';
import { migrateTenantSchema } from '../backend/server/tenancy/tenant-schema.mjs';
import { testDatabase } from './postgres-test-database.mjs';

const FRONTEND = 'http://127.0.0.1:3000', OTHER = 'http://127.0.0.1:3999';
const account = { email: 'author@example.test', roles: ['AUTHOR'] };

async function serve(t, separateFrontend) {
  const database = await testDatabase();
  const db = await openDatabase(database);
  t.after(() => db.close());
  await migrateTenantSchema(db);
  const repository = await openWorkflowRepository({ ...database, migrate: false });
  t.after(() => repository.close());
  const password = randomBytes(16).toString('hex');
  const server = createApplicationServer({ repository, publicOrigin: FRONTEND, separateFrontend,
    accounts: [{ ...account, passwordHash: hashPassword(password) }] });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { method = 'GET', origin, headers = {}, body } = {}) => fetch(base + path, { method,
    headers: { ...(origin ? { Origin: origin } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { call, password };
}
const cors = res => ({ origin: res.headers.get('access-control-allow-origin'), credentials: res.headers.get('access-control-allow-credentials') });

test('separate frontend / exactly the frontend origin may call the API with its cookie; others get no CORS headers', async t => {
  const { call, password } = await serve(t, true);
  // The app is not served here: the other server serves it. (Unknown paths meet the sign-in check first, as always.)
  for (const path of ['/', '/app.js', '/app.css']) {
    const res = await call(path);
    assert.deepEqual([res.status, (await res.json()).error], [401, 'AUTH_REQUIRED'], path);
  }
  assert.equal((await call('/healthz')).status, 200);

  // Preflights: answered for the frontend's methods and headers only.
  const preflight = (origin, method = 'POST', headers = 'content-type,x-csrf-token') => call('/api/session', { method: 'OPTIONS', origin,
    headers: { 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': headers } });
  const ok = await preflight(FRONTEND);
  assert.equal(ok.status, 204);
  assert.deepEqual(cors(ok), { origin: FRONTEND, credentials: 'true' });
  assert.match(ok.headers.get('access-control-allow-headers'), /X-CSRF-Token/);
  assert.match(ok.headers.get('vary'), /Origin/);
  for (const [origin, method, why] of [[OTHER, 'POST', 'another origin'], ['null', 'POST', 'an opaque origin'], [undefined, 'POST', 'no origin'],
    [FRONTEND, 'PUT', 'a method the app does not use']]) {
    const refused = await preflight(origin, method);
    assert.equal(refused.status, 403, why);
    assert.deepEqual(cors(refused), { origin: null, credentials: null }, why);
  }

  // Sign in from the frontend: the cookie is set, as HttpOnly and SameSite=Strict as before.
  const signIn = await call('/api/session', { method: 'POST', origin: FRONTEND, headers: { 'Content-Type': 'application/json' },
    body: { email: account.email, password } });
  assert.equal(signIn.status, 200);
  assert.deepEqual(cors(signIn), { origin: FRONTEND, credentials: 'true' });
  const cookie = signIn.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/);
  const session = { Cookie: cookie.split(';')[0] }, { csrfToken } = await signIn.json();

  // Reads carry CORS headers for the frontend only; another origin can never read a response.
  assert.deepEqual(cors(await call('/api/session', { origin: FRONTEND, headers: session })), { origin: FRONTEND, credentials: 'true' });
  assert.deepEqual(cors(await call('/api/session', { origin: OTHER, headers: session })), { origin: null, credentials: null });

  // Writes: still the same-origin check and the CSRF token.
  const write = (origin, token) => call('/api/session', { method: 'DELETE', origin, headers: { ...session, ...(token ? { 'X-CSRF-Token': token } : {}) } });
  const fromOther = await write(OTHER, csrfToken);
  assert.deepEqual([fromOther.status, (await fromOther.json()).error], [403, 'ORIGIN_REJECTED']);
  const noToken = await write(FRONTEND);
  assert.deepEqual([noToken.status, (await noToken.json()).error], [403, 'CSRF_REJECTED']);
  assert.ok([200, 204].includes((await write(FRONTEND, csrfToken)).status), 'signed out from the frontend');

  // Paths outside /api get no CORS handling at all.
  const internal = await call('/internal/evaluations/x/progress', { method: 'OPTIONS', origin: FRONTEND, headers: { 'Access-Control-Request-Method': 'POST' } });
  assert.deepEqual(cors(internal), { origin: null, credentials: null });
});

test('separate frontend / off by default: the backend serves the app and answers no CORS', async t => {
  const { call } = await serve(t, false);
  assert.equal((await call('/')).status, 200);
  const preflight = await call('/api/session', { method: 'OPTIONS', origin: FRONTEND, headers: { 'Access-Control-Request-Method': 'POST' } });
  assert.notEqual(preflight.status, 204);
  assert.deepEqual(cors(preflight), { origin: null, credentials: null });
  assert.deepEqual(cors(await call('/api/session', { origin: FRONTEND })), { origin: null, credentials: null });
});

test('separate frontend / the setting needs PUBLIC_ORIGIN: the frontend\'s address is never guessed', () => {
  const env = { DATABASE_URL: 'postgresql://x@127.0.0.1/db', PORT: '4000', QIVVERA_SEPARATE_FRONTEND: 'true' };
  assert.throws(() => loadConfig(env), /PUBLIC_ORIGIN_REQUIRED/);
  const cfg = loadConfig({ ...env, PUBLIC_ORIGIN: FRONTEND });
  assert.deepEqual([cfg.separateFrontend, cfg.publicOrigin, cfg.port], [true, FRONTEND, 4000]);
  assert.equal(loadConfig({ DATABASE_URL: env.DATABASE_URL }).separateFrontend, false);
});
