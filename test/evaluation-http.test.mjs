/**
 * Application registration for the obligation workflow over HTTP: an in-process server with a fake internet,
 * then the real entry point (start.mjs) with two tenants for the cross-tenant negatives.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { randomUUID, randomBytes } from 'node:crypto';
import { createApplicationServer } from '../dist/api/server.js';
import { hashPassword } from '../backend/server/auth.mjs';
import { openDatabase } from '../backend/server/workflow-store.mjs';
import { openWorkflowRepository } from '../backend/server/workflow-repository.mjs';
import { openAccountRepository } from '../backend/server/accounts/repository.mjs';
import { provisionTenant } from '../backend/server/tenancy/provision.mjs';
import { migrateTenantSchema } from '../backend/server/tenancy/tenant-schema.mjs';
import { openEvaluationService } from '../backend/server/evaluation/service.mjs';
import { loadIntegrationSealer } from '../backend/server/evaluation/credentials.mjs';
import { testDatabase, emptyTestDatabase } from './postgres-test-database.mjs';
import { SECRETS, body, json, fakeNet, leaks } from './evaluation-fakes.mjs';

const ORIGIN = 'http://127.0.0.1:3031';
const author = { email: 'author@example.test', roles: ['AUTHOR'] };
const author2 = { email: 'author2@example.test', roles: ['AUTHOR'] };
const authority = { email: 'authority@example.test', roles: ['POLICY_AUTHORITY'] };
const viewer = { email: 'viewer@example.test', roles: ['VIEWER'] };
const unnamed = { email: 'static-only@example.test', roles: ['AUTHOR'] }; // signs in, but has no workspace_users row
const registration = (over = {}) => ({ application: { name: 'VendorPay ' + randomUUID().slice(0, 8), description: 'Supplier payments' }, integrations: body(), embeddingConsent: true, ...over });

async function fixture(t, { feature = true, key = true } = {}) {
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
    secretEnv: key ? { QIVVERA_CREDENTIAL_KEY: credentialKey } : {} }) : null;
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
  return { call, login, sql, counts, setNet, net: () => net, sealer: loadIntegrationSealer({ QIVVERA_CREDENTIAL_KEY: credentialKey }), workflow };
}

test('evaluation HTTP / switched off: no routes, and the workspace says so', async t => {
  const h = await fixture(t, { feature: false }), session = await h.login(author);
  for (const [path, method] of [['/api/registrations/check', 'POST'], ['/api/registrations', 'POST'], [`/api/applications/${randomUUID()}/integrations`, 'GET'], [`/api/applications/${randomUUID()}/integrations`, 'PATCH']])
    assert.equal((await h.call(path, { method, session, data: method === 'GET' ? undefined : {} })).status, 404, path);
  const capabilities = (await h.call('/api/workspace', { session })).body.capabilities;
  assert.equal(capabilities.obligationWorkflow, false); assert.equal(capabilities.integrationCredentials, false);
});

test('evaluation HTTP / check: answers per integration, saves nothing, never echoes a secret, and needs an Author, CSRF and the right origin', async t => {
  const h = await fixture(t), session = await h.login(author);
  const before = await h.counts();
  const ok = await h.call('/api/registrations/check', { method: 'POST', session, data: body() });
  assert.equal(ok.status, 200, ok.text); assert.equal(ok.body.ok, true); assert.equal(ok.body.results.length, 6);
  assert.deepEqual(leaks(ok.text), []);
  assert.deepEqual(await h.counts(), before);
  h.setNet({ 'GET https://openrouter.ai/api/v1/key': () => json(401, {}) });
  const failed = await h.call('/api/registrations/check', { method: 'POST', session, data: body() });
  assert.equal(failed.status, 200); assert.equal(failed.body.ok, false);
  assert.equal(failed.body.results.find(r => r.kind === 'OPENROUTER').code, 'OPENROUTER_KEY_REJECTED');
  assert.equal((await h.call('/api/registrations/check', { method: 'POST', session: await h.login(viewer), data: body() })).body.error, 'FORBIDDEN');
  assert.equal((await h.call('/api/registrations/check', { method: 'POST', session: await h.login(authority), data: body() })).status, 403);
  assert.equal((await h.call('/api/registrations/check', { method: 'POST', session, csrf: 'wrong', data: body() })).status, 403);
  assert.equal((await h.call('/api/registrations/check', { method: 'POST', session, from: 'https://evil.example', data: body() })).status, 403);
  assert.equal((await h.call('/api/registrations/check', { method: 'POST', data: body() })).status, 401);
  const malformed = await h.call('/api/registrations/check', { method: 'POST', session, data: body({ jira: { ...body().jira, siteUrl: 'https://169.254.169.254' } }) });
  assert.equal(malformed.status, 400); assert.equal(malformed.body.error, 'INVALID_JIRA_SITE'); assert.deepEqual(leaks(malformed.text), []);
});

test('evaluation HTTP / register: application, encrypted integrations, Author role, consent and activity in one transaction', async t => {
  const h = await fixture(t), session = await h.login(author);
  const res = await h.call('/api/registrations', { method: 'POST', session, data: registration() });
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(leaks(res.text), []);
  const appId = res.body.application.id;
  assert.equal(res.body.application.repositoryUrl, 'https://github.com/acme/app');
  const rows = await h.sql('SELECT kind, config, secret_ciphertext, key_id, status FROM application_integrations WHERE application_id = $1 ORDER BY kind', [appId]);
  assert.equal(rows.length, 6);
  const expected = { GITHUB_DEVELOPMENT: SECRETS.dev, GITHUB_POLICIES: SECRETS.pol, GITHUB_AUTOMATION: SECRETS.aut, JIRA: SECRETS.jira, XRAY: SECRETS.xsecret, OPENROUTER: SECRETS.or };
  for (const row of rows) {
    assert.equal(row.status, 'OK');
    assert.deepEqual(leaks(row.config + row.secret_ciphertext).filter(s => s !== SECRETS.xid), [], row.kind); // client ID is config, not secret
    const sealed = { ciphertext: row.secret_ciphertext, keyId: row.key_id };
    assert.equal(h.sealer.open(sealed, appId, row.kind), expected[row.kind]);
    // Bound to the application and the kind: moved anywhere else, it does not decrypt.
    assert.throws(() => h.sealer.open(sealed, randomUUID(), row.kind), e => e.code === 'INTEGRATION_SECRET_UNREADABLE');
    assert.throws(() => h.sealer.open(sealed, appId, row.kind === 'JIRA' ? 'XRAY' : 'JIRA'), e => e.code === 'INTEGRATION_SECRET_UNREADABLE');
  }
  const roles = await h.sql('SELECT u.email, r.role, r.granted_by FROM application_roles r JOIN workspace_users u ON u.id = r.user_id WHERE r.application_id = $1', [appId]);
  assert.deepEqual(roles.map(r => [r.email, r.role, r.granted_by]), [[author.email, 'AUTHOR', 'registration']]);
  const consent = await h.sql("SELECT provider, model, confirmed_by FROM ai_processing_consents WHERE application_id = $1 AND purpose = 'EMBEDDING'", [appId]);
  assert.deepEqual(consent.map(c => [c.provider, c.model, c.confirmed_by]), [['openai', 'text-embedding-3-small', author.email]]);
  const activity = await h.sql("SELECT detail FROM activity WHERE entity_id = $1 AND action = 'APPLICATION_INTEGRATIONS_SAVED'", [appId]);
  assert.equal(activity.length, 1); assert.deepEqual(leaks(activity[0].detail), []); assert.match(activity[0].detail, /acme\/app/);
  // Reading it back: status and safe details only.
  const read = await h.call(`/api/applications/${appId}/integrations`, { session });
  assert.equal(read.status, 200, read.text); assert.deepEqual(leaks(read.text), []);
  assert.deepEqual(read.body.myRoles, ['AUTHOR']);
  assert.deepEqual(read.body.integrations.map(i => [i.kind, i.status]), Object.keys(expected).map(k => [k, 'OK']));
  assert.equal(read.body.integrations.find(i => i.kind === 'XRAY').details.clientIdEnding, '89AB');
  assert.equal(read.body.embeddingConsent.model, 'text-embedding-3-small');
});

test('evaluation HTTP / register saves nothing at all when a check fails, an account is missing, input is wrong or the key is not set', async t => {
  const h = await fixture(t), session = await h.login(author);
  const before = await h.counts();
  h.setNet({ 'GET https://api.github.com/repos/acme/verifiers': () => json(404, {}) });
  const failed = await h.call('/api/registrations', { method: 'POST', session, data: registration() });
  assert.equal(failed.status, 400); assert.equal(failed.body.error, 'INTEGRATION_CHECK_FAILED');
  assert.equal(failed.body.results.find(r => r.kind === 'GITHUB_AUTOMATION').code, 'GITHUB_REPOSITORY_INACCESSIBLE');
  assert.deepEqual(leaks(failed.text), []);
  assert.deepEqual(await h.counts(), before);
  h.setNet({});
  // Signed in, but no named account row: the role cannot be granted, so the application is rolled back too.
  const callsBefore = h.net().calls.length;
  const noAccount = await h.call('/api/registrations', { method: 'POST', session: await h.login(unnamed), data: registration() });
  assert.equal(noAccount.status, 403); assert.equal(noAccount.body.error, 'ACCOUNT_REQUIRED');
  assert.equal(h.net().calls.length, callsBefore); // refused before any outside call
  assert.deepEqual(await h.counts(), before);
  for (const [data, code] of [[registration({ extra: true }), 'UNKNOWN_FIELD'], [registration({ embeddingConsent: 'yes' }), 'INVALID_FIELD'],
    [registration({ integrations: { jira: body().jira } }), 'INTEGRATIONS_INCOMPLETE'], [registration({ application: { name: '' } }), 'INVALID_FIELD']]) {
    const res = await h.call('/api/registrations', { method: 'POST', session, data });
    assert.equal(res.status, 400, JSON.stringify(data).slice(0, 60)); assert.equal(res.body.error, code);
  }
  assert.deepEqual(await h.counts(), before);
  const noKey = await fixture(t, { key: false });
  const refused = await noKey.call('/api/registrations', { method: 'POST', session: await noKey.login(author), data: registration() });
  assert.equal(refused.status, 503); assert.equal(refused.body.error, 'CREDENTIAL_KEY_NOT_CONFIGURED');
});

test('evaluation HTTP / reading and changing integrations is limited to roles on that application', async t => {
  const h = await fixture(t), session = await h.login(author);
  const appId = (await h.call('/api/registrations', { method: 'POST', session, data: registration() })).body.application.id;
  const path = `/api/applications/${appId}/integrations`;
  // Another workspace Author with no role on this application: neither read nor change.
  const other = await h.login(author2);
  assert.equal((await h.call(path, { session: other })).status, 403);
  assert.equal((await h.call(path, { method: 'PATCH', session: other, data: { jira: body().jira } })).status, 403);
  // A Viewer granted on this application can read, not change.
  const [viewerRow] = await h.sql('SELECT id FROM workspace_users WHERE email = $1', [viewer.email]);
  await h.sql("INSERT INTO application_roles VALUES ($1, $2, 'VIEWER', 'operator@example.test', $3)", [appId, viewerRow.id, new Date().toISOString()]);
  const v = await h.login(viewer);
  assert.equal((await h.call(path, { session: v })).status, 200);
  assert.equal((await h.call(path, { method: 'PATCH', session: v, data: { jira: body().jira } })).status, 403);
  assert.equal((await h.call(`/api/applications/${randomUUID()}/integrations`, { session })).status, 404);
  assert.equal((await h.call('/api/applications/not-an-id/integrations', { session })).status, 404);
  // The Author replaces the Jira token: re-checked, re-encrypted, recorded.
  const newToken = 'ATATT3xFfGF0NEWJIRASECRET987654321';
  const updated = await h.call(path, { method: 'PATCH', session, data: { jira: { ...body().jira, apiToken: newToken } } });
  assert.equal(updated.status, 200, updated.text); assert.equal(updated.text.includes(newToken), false);
  const [jira] = await h.sql("SELECT secret_ciphertext, key_id FROM application_integrations WHERE application_id = $1 AND kind = 'JIRA'", [appId]);
  assert.equal(h.sealer.open({ ciphertext: jira.secret_ciphertext, keyId: jira.key_id }, appId, 'JIRA'), newToken);
  // Only Xray: checked against the stored Jira projects.
  const xrayOnly = await h.call(path, { method: 'PATCH', session, data: { xray: body().xray } });
  assert.equal(xrayOnly.status, 200, xrayOnly.text); assert.deepEqual(xrayOnly.body.results.map(r => r.kind), ['XRAY']);
  const graphql = h.net().calls.filter(c => c.url.endsWith('/graphql')).at(-1);
  assert.match(JSON.parse(graphql.init.body).query, /project in \(\\"VP\\",\\"INC\\"\)/);
  // New Jira projects: the stored Xray key is checked again against them, with its stored secret.
  const narrowed = await h.call(path, { method: 'PATCH', session, data: { jira: { ...body().jira, projectKeys: ['VP'], mapping: { incidentTypes: ['Bug'] } } } });
  assert.equal(narrowed.status, 200, narrowed.text);
  assert.deepEqual(narrowed.body.results.map(r => r.kind), ['JIRA', 'XRAY']);
  assert.match(JSON.parse(h.net().calls.filter(c => c.url.endsWith('/graphql')).at(-1).init.body).query, /project in \(\\"VP\\"\)/);
  assert.deepEqual(leaks(narrowed.text), []);
  // If that stored secret cannot be read, the change is refused and Xray must be entered too.
  await h.sql("UPDATE application_integrations SET key_id = 'k:replaced' WHERE application_id = $1 AND kind = 'XRAY'", [appId]);
  const unreadable = await h.call(path, { method: 'PATCH', session, data: { jira: body().jira } });
  assert.equal(unreadable.status, 409); assert.equal(unreadable.body.error, 'XRAY_RECHECK_NEEDS_SECRET');
  assert.equal((await h.call(path, { method: 'PATCH', session, data: { jira: body().jira, xray: body().xray } })).status, 200);
  // A failed re-check changes nothing.
  h.setNet({ 'GET https://acme-team.atlassian.net/rest/api/3/myself': () => json(401, {}) });
  const rejected = await h.call(path, { method: 'PATCH', session, data: { jira: { ...body().jira, apiToken: 'ATATT3xFfGF0BADJIRASECRET00000000' } } });
  assert.equal(rejected.status, 400); assert.equal(rejected.body.error, 'INTEGRATION_CHECK_FAILED');
  const [unchanged] = await h.sql("SELECT secret_ciphertext, key_id FROM application_integrations WHERE application_id = $1 AND kind = 'JIRA'", [appId]);
  // The last saved token is the original one (saved again with Xray above); the rejected one never replaced it.
  assert.equal(h.sealer.open({ ciphertext: unchanged.secret_ciphertext, keyId: unchanged.key_id }, appId, 'JIRA'), SECRETS.jira);
  // Archived: no changes until restored.
  h.setNet({});
  await h.workflow.archiveApplication(appId, { reason: 'test' }, author);
  const archived = await h.call(path, { method: 'PATCH', session, data: { jira: body().jira } });
  assert.equal(archived.status, 409); assert.equal(archived.body.error, 'APPLICATION_ARCHIVED');
  assert.equal((await h.call(path, { session })).body.archived, true);
});

test('evaluation HTTP / no secret reaches exports, support information or the server\'s logs', async t => {
  const captured = [], originals = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const name of Object.keys(originals)) console[name] = (...args) => { captured.push(args.map(String).join(' ')); originals[name](...args); };
  t.after(() => Object.assign(console, originals));
  const h = await fixture(t), session = await h.login(author);
  assert.equal((await h.call('/api/registrations', { method: 'POST', session, data: registration() })).status, 201);
  h.setNet({ 'GET https://openrouter.ai/api/v1/key': () => { throw new Error(`boom ${SECRETS.or}`); } }); // even a failing call that carries the key
  assert.equal((await h.call('/api/registrations/check', { method: 'POST', session, data: body() })).status, 200);
  for (const path of ['/api/export', '/api/support-info', '/api/workspace', '/api/applications']) {
    const res = await h.call(path, { session });
    assert.equal(res.status, 200, path); assert.deepEqual(leaks(res.text), [], path);
  }
  assert.deepEqual(leaks(captured.join('\n')), []);
});

test('evaluation HTTP / checks are rate-limited per user across check, register and update', async t => {
  const h = await fixture(t), session = await h.login(author);
  for (let i = 0; i < 20; i++) assert.equal((await h.call('/api/registrations/check', { method: 'POST', session, data: body() })).status, 200, `call ${i + 1}`);
  const limited = await h.call('/api/registrations', { method: 'POST', session, data: registration() });
  assert.equal(limited.status, 429); assert.equal(limited.body.error, 'RATE_LIMITED');
  // Another user still has their own allowance.
  assert.equal((await h.call('/api/registrations/check', { method: 'POST', session: await h.login(author2), data: body() })).status, 200);
});

// ---------- Cross-tenant: the real entry point serving one of two tenants ----------

const freePort = () => new Promise((resolve, reject) => {
  const probe = createNetServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

test('evaluation HTTP / cross-tenant: a server serving acme cannot read or change beta\'s application integrations', async t => {
  const database = await emptyTestDatabase(), password = 'synthetic-http-password-2', key = randomBytes(32).toString('base64');
  let betaApp;
  for (const slug of ['acme', 'beta']) {
    await provisionTenant(database, { slug, displayName: slug, createdBy: 'operator:test' });
    const options = { ...database, schema: 'tenant_' + slug };
    const accounts = await openAccountRepository(options), workflow = await openWorkflowRepository(options);
    const evaluation = await openEvaluationService({ database: options, fetchFn: fakeNet().fetchFn, secretEnv: { QIVVERA_CREDENTIAL_KEY: key } });
    try {
      await accounts.create({ email: author.email, roles: author.roles, password }, 'operator:test');
      const saved = await evaluation.register(registration(), author, workflow.createApplication.bind(workflow));
      assert.equal(saved.saved, true);
      if (slug === 'beta') betaApp = saved.application.id;
    } finally { await evaluation.close(); await accounts.close(); await workflow.close(); }
  }
  const port = await freePort(), origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['backend/server/start.mjs'], { stdio: ['ignore', 'pipe', 'pipe'], env: {
    PATH: process.env.PATH, NODE_ENV: 'development', HOST: '127.0.0.1', PORT: String(port), PUBLIC_ORIGIN: origin,
    DATABASE_URL: database.connectionString, DATABASE_SSL_MODE: 'disable', QIVVERA_MIGRATE_LOCAL: 'false', QIVVERA_TENANT: 'acme',
    QIVVERA_OBLIGATION_WORKFLOW_ENABLED: 'true', QIVVERA_CREDENTIAL_KEY: key } });
  let output = '';
  child.stdout.on('data', c => { output += c; }); child.stderr.on('data', c => { output += c; });
  const exited = new Promise(resolve => child.on('exit', resolve));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await exited; } });
  for (let i = 0; i < 400 && !output.includes(' started.') && child.exitCode === null; i++) await new Promise(r => setTimeout(r, 50));
  assert.match(output, / started\./, output.slice(-400));
  const call = (session, path, method = 'GET', data) => fetch(origin + path, { method, headers: { Origin: origin, 'Content-Type': 'application/json',
    ...(session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrfToken } : {}) }, body: data === undefined ? undefined : JSON.stringify(data) });
  const res = await call(null, '/api/session', 'POST', { email: author.email, password });
  assert.equal(res.status, 200);
  const session = { cookie: res.headers.get('set-cookie').split(';')[0], ...(await res.json()) };
  assert.equal((await (await call(session, '/api/workspace')).json()).capabilities.obligationWorkflow, true);
  // beta's application id, used through acme: not found, read or written.
  const read = await call(session, `/api/applications/${betaApp}/integrations`);
  assert.equal(read.status, 404); assert.equal((await read.json()).error, 'APPLICATION_NOT_FOUND');
  const write = await call(session, `/api/applications/${betaApp}/integrations`, 'PATCH', { jira: body().jira });
  assert.equal(write.status, 404);
  // A registration refused before any outside call (bad Jira site) still carries every other secret: none may reach the logs.
  const refused = await call(session, '/api/registrations', 'POST', registration({ integrations: body({ jira: { ...body().jira, siteUrl: 'https://evil.example' } }) }));
  assert.equal(refused.status, 400);
  assert.deepEqual(leaks(await refused.text()), []);
  assert.deepEqual(leaks(output), []);
  // acme's own application list holds only acme's registration.
  const apps = await (await call(session, '/api/applications')).json();
  assert.equal(apps.some(a => a.id === betaApp), false);
  const beta = await openDatabase({ ...database, schema: 'tenant_beta' });
  t.after(() => beta.close());
  const rows = (await beta.transaction(c => c.query("SELECT count(*) AS n FROM activity WHERE action = 'APPLICATION_INTEGRATIONS_UPDATED'"))).rows;
  assert.equal(Number(rows[0].n), 0);
});
