/**
 * Application registration for the obligation workflow over HTTP: an in-process server with a fake internet,
 * then the real entry point (start.mjs) with two tenants for the cross-tenant negatives.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { createApplicationServer } from '../dist/server.js';
import { hashPassword } from '../server/auth.mjs';
import { openDatabase } from '../server/workflow-store.mjs';
import { openWorkflowRepository } from '../server/workflow-repository.mjs';
import { openAccountRepository } from '../server/accounts/repository.mjs';
import { withTenant } from '../server/tenancy/context.mjs';
import { provisionTenant } from '../server/tenancy/provision.mjs';
import { migrateTenantSchema } from '../server/tenancy/tenant-schema.mjs';
import { openEvaluationService } from '../server/evaluation/service.mjs';
import { loadIntegrationSealer } from '../server/evaluation/credentials.mjs';
import { testDatabase, emptyTestDatabase } from './postgres-test-database.mjs';
import { SECRETS, body, json, fakeNet, leaks } from './evaluation-fakes.mjs';

import { ORIGIN, author, author2, authority, viewer, unnamed, registration, fixture } from './evaluation-http-fixture.mjs';


test('evaluation HTTP / switched off: no routes, and the workspace says so', async t => {
  const h = await fixture(t, { feature: false }), session = await h.login(author);
  for (const [path, method] of [['/api/registrations/check', 'POST'], ['/api/registrations', 'POST'], [`/api/applications/${randomUUID()}/integrations`, 'GET'], [`/api/applications/${randomUUID()}/integrations`, 'PATCH']])
    assert.equal((await h.call(path, { method, session, data: method === 'GET' ? undefined : {} })).status, 404, path);
  const capabilities = (await h.call('/api/workspace', { session })).body.capabilities;
  assert.equal(capabilities.obligationWorkflow, false); assert.equal(capabilities.integrationCredentials, false);
  // Without the workflow there are no roles per application: the count is unknown (null), never 0.
  const appId = (await h.workflow.createApplication({ name: 'VendorPay plain' }, author)).id;
  await h.workflow.createChange({ applicationId: appId, title: 'Bank change' }, author);
  const workspace = (await h.call('/api/workspace', { session })).body;
  assert.deepEqual(workspace.applicationSummary, { total: 1, withChanges: 1, archived: 0, withoutPolicyAuthority: null });
  assert.equal('policyAuthorities' in workspace.applications[0], false);
  assert.equal('githubSource' in workspace.applications[0], false);
});

test('evaluation HTTP / old registration routes are closed while the registration flow is on, and nothing is written', async t => {
  const h = await fixture(t), session = await h.login(author);
  const registered = (await h.call('/api/registrations', { method: 'POST', session, data: registration() })).body.application.id;
  const names = async () => (await h.call('/api/applications', { session })).body.map(a => a.name).sort();
  const before = await names();
  // A bare record, and the old three-repository connection: both would create or change an application without the
  // checked registration, so both are refused with a pointer to the registration routes.
  for (const data of [{ name: 'Unchecked application' }, { name: 'Unchecked with URL', repositoryUrl: 'https://github.com/acme/vendorpay' }]) {
    const res = await h.call('/api/applications', { method: 'POST', session, data });
    assert.equal(res.status, 409, res.text); assert.equal(res.body.error, 'REGISTRATION_REQUIRES_INTEGRATIONS');
    assert.match(res.body.message, /registration/i);
  }
  const connect = await h.call(`/api/applications/${registered}/github`, { method: 'POST', session, data: { repositoryUrl: 'https://github.com/acme/vendorpay', githubToken: 'x'.repeat(40) } });
  // Without PR assurance the connect route does not exist (404); with it, the endpoint itself refuses (409). Never a success.
  assert.ok([404, 409].includes(connect.status), connect.text);
  assert.deepEqual(await names(), before);
  assert.deepEqual(leaks(JSON.stringify(connect.body)), []);
  // The refusal does not depend on being allowed to author: it is the same for a viewer, and an anonymous caller is still turned away first.
  assert.equal((await h.call('/api/applications', { method: 'POST', data: { name: 'Anonymous' } })).status, 401);
  // The checked registration itself still works.
  assert.equal((await h.call('/api/registrations', { method: 'POST', session, data: registration() })).status, 201);
});

test('evaluation HTTP / without the registration flow the original create route still works', async t => {
  const h = await fixture(t, { feature: false }), session = await h.login(author);
  const res = await h.call('/api/applications', { method: 'POST', session, data: { name: 'Plain application' } });
  assert.equal(res.status, 201, res.text);
});

test('evaluation HTTP / workspace: each application\'s active Policy Authorities and the four application counts, from the records', async t => {
  const h = await fixture(t), session = await h.login(author);
  const register = async () => (await h.call('/api/registrations', { method: 'POST', session, data: registration() })).body.application.id;
  const assigned = await register(), disabledOnly = await register(), unassigned = await register(), archived = await register();
  const grant = async (appId, email, role = 'POLICY_AUTHORITY') => {
    const [user] = await h.sql('SELECT id FROM workspace_users WHERE email = $1', [email]);
    await h.sql('INSERT INTO application_roles VALUES ($1, $2, $3, \'operator@example.test\', $4)', [appId, user.id, role, new Date().toISOString()]);
  };
  await grant(assigned, authority.email);
  await grant(unassigned, author2.email, 'VIEWER'); // another role is not a Policy Authority
  await grant(disabledOnly, viewer.email); // held by a disabled account: does not count
  await h.sql("UPDATE workspace_users SET status = 'DISABLED' WHERE email = $1", [viewer.email]);
  await h.workflow.createChange({ applicationId: assigned, title: 'Bank change' }, author);
  await h.workflow.createChange({ applicationId: assigned, title: 'Second change' }, author);
  await h.workflow.createChange({ applicationId: archived, title: 'Before archiving' }, author);
  await h.workflow.archiveApplication(archived, { reason: 'test' }, author);
  const res = await h.call('/api/workspace', { session });
  assert.equal(res.status, 200, res.text);
  const authorities = new Map(res.body.applications.map(app => [app.id, app.policyAuthorities]));
  assert.deepEqual([assigned, disabledOnly, unassigned, archived].map(id => authorities.get(id)), [1, 0, 0, 0]);
  // Every count is over all registered applications, archived included; an application counts once however many changes it has.
  assert.deepEqual(res.body.applicationSummary, { total: 4, withChanges: 2, archived: 1, withoutPolicyAuthority: 3 });
  // Counts only: the response never names who holds the role.
  assert.equal(res.text.includes(authority.email), false);
});

test('evaluation HTTP / workspace: each application says whether registration saved a usable GitHub source', async t => {
  const h = await fixture(t), session = await h.login(author);
  const register = async () => (await h.call('/api/registrations', { method: 'POST', session, data: registration() })).body.application.id;
  const saved = await register(), rekeyed = await register(), failed = await register(), withoutDevelopment = await register();
  const development = "application_id = $1 AND kind = 'GITHUB_DEVELOPMENT'";
  // Sealed under a key this server does not hold: the application page says the key changed, so the card must not say connected.
  await h.sql(`UPDATE application_integrations SET key_id = 'k:replaced' WHERE ${development}`, [rekeyed]);
  await h.sql(`UPDATE application_integrations SET status = 'FAILED' WHERE ${development}`, [failed]);
  // The verifiers and profiles repositories alone do not connect the application's own source.
  await h.sql(`DELETE FROM application_integrations WHERE ${development}`, [withoutDevelopment]);
  const res = await h.call('/api/workspace', { session });
  assert.equal(res.status, 200, res.text);
  const sources = new Map(res.body.applications.map(app => [app.id, app.githubSource]));
  assert.deepEqual([saved, rekeyed, failed, withoutDevelopment].map(id => sources.get(id)), [true, false, false, false]);
  // It is not the PR-assurance connection, which other screens read to offer its actions.
  assert.equal(res.body.applications.some(app => app.github), false);
  assert.deepEqual(leaks(res.text), []);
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

test('evaluation HTTP / register without Xray: Xray is optional, never called, and reads back as not configured', async t => {
  const h = await fixture(t), session = await h.login(author);
  const { xray: _xray, ...integrations } = body();
  const checked = await h.call('/api/registrations/check', { method: 'POST', session, data: integrations });
  assert.equal(checked.status, 200, checked.text); assert.equal(checked.body.ok, true);
  assert.deepEqual(checked.body.results.map(r => r.kind), ['GITHUB_DEVELOPMENT', 'GITHUB_POLICIES', 'GITHUB_AUTOMATION', 'JIRA', 'OPENROUTER']);
  const res = await h.call('/api/registrations', { method: 'POST', session, data: registration({ integrations }) });
  assert.equal(res.status, 201, res.text);
  const appId = res.body.application.id;
  const rows = await h.sql('SELECT kind FROM application_integrations WHERE application_id = $1 ORDER BY kind', [appId]);
  assert.deepEqual(rows.map(r => r.kind), ['GITHUB_AUTOMATION', 'GITHUB_DEVELOPMENT', 'GITHUB_POLICIES', 'JIRA', 'OPENROUTER']);
  const read = await h.call(`/api/applications/${appId}/integrations`, { session });
  assert.equal(read.status, 200, read.text);
  assert.equal(read.body.integrations.find(i => i.kind === 'XRAY').status, 'NOT_CONFIGURED');
  assert.deepEqual(h.net().calls.filter(call => /getxray/.test(String(call.url ?? call))), []);
  // Without OpenRouter it is still refused: only Xray is optional.
  const { openrouter: _openrouter, ...noModel } = integrations;
  const refused = await h.call('/api/registrations', { method: 'POST', session, data: registration({ integrations: noModel }) });
  assert.equal(refused.status, 400); assert.equal(refused.body.error, 'INTEGRATIONS_INCOMPLETE');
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

test('evaluation HTTP / embedding consent after registration: an Author gives it once, on purpose, and it is recorded', async t => {
  const h = await fixture(t), session = await h.login(author);
  const appId = (await h.call('/api/registrations', { method: 'POST', session, data: registration({ embeddingConsent: false }) })).body.application.id;
  const path = `/api/applications/${appId}/embedding-consent`;
  const consents = () => h.sql("SELECT provider, model, confirmed_by, withdrawn_at FROM ai_processing_consents WHERE application_id = $1 AND purpose = 'EMBEDDING'", [appId]);
  assert.equal((await h.call(`/api/applications/${appId}/integrations`, { session })).body.embeddingConsent, null);
  // Only an explicit confirmation counts; anything else is refused and writes nothing.
  for (const [data, code] of [[{}, 'INVALID_FIELD'], [{ confirm: 'yes' }, 'INVALID_FIELD'], [{ confirm: false }, 'INVALID_FIELD'], [{ confirm: true, model: 'other' }, 'UNKNOWN_FIELD']]) {
    const res = await h.call(path, { method: 'POST', session, data });
    assert.equal(res.status, 400, JSON.stringify(data)); assert.equal(res.body.error, code, JSON.stringify(data));
  }
  // Another workspace Author with no role here, and a Viewer on this application: refused.
  assert.equal((await h.call(path, { method: 'POST', session: await h.login(author2), data: { confirm: true } })).status, 403);
  const [viewerRow] = await h.sql('SELECT id FROM workspace_users WHERE email = $1', [viewer.email]);
  await h.sql("INSERT INTO application_roles VALUES ($1, $2, 'VIEWER', 'operator@example.test', $3)", [appId, viewerRow.id, new Date().toISOString()]);
  assert.equal((await h.call(path, { method: 'POST', session: await h.login(viewer), data: { confirm: true } })).status, 403);
  assert.equal((await h.call(`/api/applications/${randomUUID()}/embedding-consent`, { method: 'POST', session, data: { confirm: true } })).status, 404);
  assert.equal((await h.call('/api/applications/not-an-id/embedding-consent', { method: 'POST', session, data: { confirm: true } })).status, 404);
  assert.deepEqual(await consents(), []);
  // The Author confirms: recorded with the configured provider and model, the person and an activity entry.
  const given = await h.call(path, { method: 'POST', session, data: { confirm: true } });
  assert.equal(given.status, 201, given.text);
  assert.deepEqual([given.body.created, given.body.embeddingConsent.provider, given.body.embeddingConsent.model, given.body.embeddingConsent.confirmedBy],
    [true, 'openai', 'text-embedding-3-small', author.email]);
  assert.deepEqual((await consents()).map(c => [c.provider, c.model, c.confirmed_by, c.withdrawn_at]), [['openai', 'text-embedding-3-small', author.email, null]]);
  // Confirming again changes nothing: the standing consent is returned, never a second one.
  const again = await h.call(path, { method: 'POST', session, data: { confirm: true } });
  assert.equal(again.status, 200, again.text);
  assert.deepEqual([again.body.created, again.body.embeddingConsent.confirmedAt], [false, given.body.embeddingConsent.confirmedAt]);
  assert.equal((await consents()).length, 1);
  const activity = await h.sql("SELECT actor, detail FROM activity WHERE entity_id = $1 AND action = 'EMBEDDING_CONSENT_GIVEN'", [appId]);
  assert.deepEqual(activity.map(a => a.actor), [author.email]); assert.match(activity[0].detail, /text-embedding-3-small/);
  assert.equal((await h.call(`/api/applications/${appId}/integrations`, { session })).body.embeddingConsent.confirmedBy, author.email);
  // Archived: no consent until restored.
  const other = (await h.call('/api/registrations', { method: 'POST', session, data: registration({ embeddingConsent: false }) })).body.application.id;
  await h.workflow.archiveApplication(other, { reason: 'test' }, author);
  const archived = await h.call(`/api/applications/${other}/embedding-consent`, { method: 'POST', session, data: { confirm: true } });
  assert.equal(archived.status, 409); assert.equal(archived.body.error, 'APPLICATION_ARCHIVED');
  assert.equal((await h.sql("SELECT 1 FROM ai_processing_consents WHERE application_id = $1", [other])).length, 0);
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

/** The agents service's internal routes on an application (P-32), each with a body that is valid apart from its tenant. */
const AGENTS_APPLICATION_ROUTES = [
  ['/index-runs', { target: 'JIRA', trigger: 'MANUAL' }], [`/index-runs/${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}/finish`, { status: 'DONE' }],
  ['/index-cursors/read', { target: 'JIRA' }], ['/index-cursors', { target: 'JIRA', cursor: {} }], ['/rag/digests', { collection: 'rag_jira_stories' }],
  ['/rag/rows', { collection: 'rag_jira_stories', embeddingModel: 'm', rows: [{ issue_key: 'VP-1', issue_type: 'Story', issue_updated: 'x', summary: 's', status: 'Open',
    content: 'c', embedding: Array.from({ length: 1536 }, () => 0) }] }],
  ['/rag/remove', { collection: 'rag_jira_stories', keys: [['VP-1']] }],
];
/** The agents service's internal routes on an evaluation (P-32), each with a body that is valid apart from its tenant. */
const AGENTS_EVALUATION_ROUTES = [
  ['/progress', {}], ['/status', { status: 'ANALYSING', message: 'm' }], ['/events', { kind: 'TOOL_CALLED', message: 'm' }],
  ['/steps', { step: 'agent.x' }], ['/steps/finish', { step: 'agent.x', attempt: 1, status: 'DONE' }], ['/heartbeat', {}],
  ['/evidence', { kind: 'PR_DIFF', externalRef: 'pr', sourceVersion: 'v', title: 't', content: 'c' }], ['/evidence/lookup', { labels: ['E1'] }],
  ['/tool-calls', { step: 'agent.x', attempt: 1, seq: 1, tool: 'ls', args: '{}', status: 'OK' }],
  ['/facts', { step: 'agent.x', facts: [] }], ['/facts/list', {}], ['/leads/list', {}], ['/candidates', { candidates: [] }], ['/candidates/list', {}], ['/validation', {}],
  ['/speculations', { speculations: [] }],
  ['/query', { sql: 'SELECT summary FROM rag_jira_stories' }],
];

test('evaluation HTTP / cross-tenant: a server serving acme cannot read or change beta\'s application integrations', async t => {
  const database = await emptyTestDatabase(), password = 'synthetic-http-password-2', key = randomBytes(32).toString('base64');
  let betaApp, betaChange, acmeApp;
  for (const slug of ['acme', 'beta']) {
    await provisionTenant(database, { slug, displayName: slug, createdBy: 'operator:test' });
    const options = { ...database, schema: 'tenant_' + slug };
    const accounts = await openAccountRepository(options), workflow = await openWorkflowRepository(options);
    const evaluation = await openEvaluationService({ database: options, fetchFn: fakeNet().fetchFn, secretEnv: { QIVVERA_CREDENTIAL_KEY: key } });
    try {
      await accounts.create({ email: author.email, roles: author.roles, password }, 'operator:test');
      const saved = await evaluation.register(registration(), author, workflow.createApplication.bind(workflow));
      assert.equal(saved.saved, true);
      if (slug === 'beta') { betaApp = saved.application.id; betaChange = (await workflow.createChange({ applicationId: betaApp, title: 'Only in beta' }, author)).id; }
      else acmeApp = saved.application.id;
    } finally { await evaluation.close(); await accounts.close(); await workflow.close(); }
  }
  // A stand-in agents service: records what the backend asks for, answers 202.
  const agentsRequests = [], agentsToken = 'cross-tenant-agents-token-'.padEnd(48, 'x');
  const agents = createHttpServer((req, res) => { let data = ''; req.on('data', c => { data += c; }); req.on('end', () => {
    agentsRequests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(data) }); res.writeHead(202, { 'Content-Type': 'application/json' }); res.end('{"accepted":true}'); }); });
  agents.listen(0, '127.0.0.1'); await once(agents, 'listening');
  t.after(() => new Promise(resolve => agents.close(resolve)));
  const port = await freePort(), origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server/start.mjs'], { stdio: ['ignore', 'pipe', 'pipe'], env: {
    QIVVERA_AGENTS_URL: `http://127.0.0.1:${agents.address().port}`, QIVVERA_AGENTS_SERVICE_TOKEN: agentsToken,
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
  // Editing beta's name and description through acme: not found, and beta's record keeps its name.
  const rename = await call(session, `/api/applications/${betaApp}`, 'PATCH', { name: 'Taken over', description: '' });
  assert.equal(rename.status, 404); assert.equal((await rename.json()).error, 'APPLICATION_NOT_FOUND');
  const keepSecret = await call(session, `/api/applications/${betaApp}/integrations`, 'PATCH', { openrouter: { apiKey: '', defaultModel: 'openai/gpt-4o' } });
  assert.equal(keepSecret.status, 404);
  // Change capture on beta's application through acme: not found, before any Jira call (this server has no fake Jira).
  for (const [path, method, data] of [[`/api/applications/${betaApp}/jira/issues?q=bank`, 'GET'], [`/api/applications/${betaApp}/changes/jira-preview`, 'POST', { issueKey: 'VP-184' }],
    [`/api/applications/${betaApp}/changes`, 'POST', { form: { title: 'x', changeType: 'FEATURE' } }], [`/api/applications/${betaApp}/pulls`, 'GET'],
    [`/api/applications/${betaApp}/index`, 'POST', {}], [`/api/applications/${betaApp}/index-status`, 'GET'],
    [`/api/applications/${betaApp}/embedding-consent`, 'POST', { confirm: true }]]) {
    const res = await call(session, path, method, data);
    assert.equal(res.status, 404, path); assert.equal((await res.json()).error, 'APPLICATION_NOT_FOUND');
  }
  // A registration refused before any outside call (bad Jira site) still carries every other secret: none may reach the logs.
  const refused = await call(session, '/api/registrations', 'POST', registration({ integrations: body({ jira: { ...body().jira, siteUrl: 'https://evil.example' } }) }));
  assert.equal(refused.status, 400);
  assert.deepEqual(leaks(await refused.text()), []);
  assert.deepEqual(leaks(output), []);
  // Evaluating beta's change through acme: not found, before any GitHub call.
  const evaluate = await call(session, `/api/changes/${betaChange}/evaluations`, 'POST', { pullNumber: 6, expectedHeadSha: '1'.repeat(40), aiConfirmed: true, requestKey: 'crosstenant1' });
  assert.equal(evaluate.status, 404); assert.equal((await evaluate.json()).error, 'CHANGE_NOT_FOUND');
  assert.equal(agentsRequests.length, 0, 'nothing reached the agents service for beta');
  // Publishing beta's evaluation through acme's server: not found there, and a request naming beta is refused.
  const betaDb = await openDatabase({ ...database, schema: 'tenant_beta' });
  t.after(() => betaDb.close());
  assert.notEqual((await betaDb.transaction(c => c.query('SELECT name FROM applications WHERE id = $1', [betaApp]))).rows[0].name, 'Taken over');
  const betaEvaluation = randomUUID(), consent = randomUUID(), stamp = new Date().toISOString();
  await betaDb.transaction(async c => {
    const revision = (await c.query('SELECT id FROM change_revisions WHERE change_id = $1', [betaChange])).rows[0].id;
    await c.query("INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at) VALUES ($1, $2, 'AGENTS', 'openrouter', 'm', $3, $4)",
      [consent, betaApp, author.email, stamp]);
    await c.query(`INSERT INTO evaluations (id, application_id, change_id, revision_id, repository_id, repository, pull_number, pr_title, pr_url, head_sha, base_sha, status,
      llm_model, embedding_model, ai_consent_id, requested_by, request_key, created_at, updated_at) VALUES ($1, $2, $3, $4, 1, 'acme/app', 6, 't', 'https://github.com/acme/app/pull/6',
      $5, $5, 'ANALYSING', 'm', 'e', $6, $7, 'crosstenantrun1', $8, $8)`, [betaEvaluation, betaApp, betaChange, revision, 'a'.repeat(40), consent, author.email, stamp]);
  });
  // Beta's application, change and Policy Authority are not counted in acme's workspace.
  await betaDb.transaction(async c => {
    const user = (await c.query('SELECT id FROM workspace_users WHERE email = $1', [author.email])).rows[0].id;
    await c.query("INSERT INTO application_roles VALUES ($1, $2, 'POLICY_AUTHORITY', 'operator:test', $3)", [betaApp, user, stamp]);
  });
  const acmeWorkspace = await (await call(session, '/api/workspace')).json();
  // Both tenants saved a GitHub source at registration: acme reads its own, and nothing about beta's application.
  assert.deepEqual(acmeWorkspace.applications.map(app => [app.id, app.policyAuthorities, app.githubSource]), [[acmeApp, 0, true]]);
  assert.equal(JSON.stringify(acmeWorkspace).includes(betaApp), false);
  assert.deepEqual(acmeWorkspace.applicationSummary, { total: 1, withChanges: 0, archived: 0, withoutPolicyAuthority: 1 });
  // Versions: beta's change and evaluation through acme: not found, and beta's evaluation is left as it was.
  const versions = await call(session, `/api/changes/${betaChange}/versions`);
  assert.equal(versions.status, 404); assert.equal((await versions.json()).error, 'CHANGE_NOT_FOUND');
  const activateBeta = await call(session, `/api/evaluations/${betaEvaluation}/activate`, 'POST', { expectedActiveId: null });
  assert.equal(activateBeta.status, 404); assert.equal((await activateBeta.json()).error, 'EVALUATION_NOT_FOUND');
  const internal = (tenant, token = agentsToken) => fetch(`${origin}/internal/evaluations/${betaEvaluation}/publish`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ tenant }) });
  const asAcme = await internal('acme');
  assert.equal(asAcme.status, 404); assert.equal((await asAcme.json()).error, 'EVALUATION_NOT_FOUND');
  const asBeta = await internal('beta');
  assert.equal(asBeta.status, 409); assert.equal((await asBeta.json()).error, 'TENANT_MISMATCH');
  assert.equal((await internal('acme', 'not-the-token')).status, 401);
  // P-32: every agents route on beta's evaluation through acme's server: not found there, a body naming beta refused, a
  // wrong token refused. Nothing in beta changes (checked below).
  const agentsRoute = (path, data, token = agentsToken) => fetch(`${origin}/internal/evaluations/${betaEvaluation}${path}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
  for (const [path, data] of AGENTS_EVALUATION_ROUTES) {
    const acme = await agentsRoute(path, { tenant: 'acme', ...data });
    assert.deepEqual([acme.status, (await acme.json()).error], [404, 'EVALUATION_NOT_FOUND'], path);
    const beta = await agentsRoute(path, { tenant: 'beta', ...data });
    assert.deepEqual([beta.status, (await beta.json()).error], [409, 'TENANT_MISMATCH'], path);
    assert.equal((await agentsRoute(path, { tenant: 'acme', ...data }, 'not-the-token')).status, 401, path);
  }
  assert.equal((await betaDb.transaction(c => c.query('SELECT count(*) AS n FROM evaluation_steps WHERE evaluation_id = $1', [betaEvaluation]))).rows[0].n, '0');
  const appRoute = (path, data, token = agentsToken) => fetch(`${origin}/internal/applications/${betaApp}${path}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
  for (const [path, data] of AGENTS_APPLICATION_ROUTES) {
    const acme = await appRoute(path, { tenant: 'acme', ...data });
    assert.deepEqual([acme.status, (await acme.json()).error], [404, 'APPLICATION_NOT_FOUND'], path);
    const beta = await appRoute(path, { tenant: 'beta', ...data });
    assert.deepEqual([beta.status, (await beta.json()).error], [409, 'TENANT_MISMATCH'], path);
    assert.equal((await appRoute(path, { tenant: 'acme', ...data }, 'not-the-token')).status, 401, path);
  }
  assert.equal((await betaDb.transaction(c => c.query('SELECT count(*) AS n FROM index_runs'))).rows[0].n, '0');
  assert.equal((await betaDb.transaction(c => c.query('SELECT status FROM evaluations WHERE id = $1', [betaEvaluation]))).rows[0].status, 'ANALYSING');
  // Review routes on beta's evaluation through acme: not found, nothing changed.
  for (const [path, method, data] of [[`/api/evaluations/${betaEvaluation}/review`, 'GET'],
    [`/api/evaluations/${betaEvaluation}/obligations/${randomUUID()}/review`, 'POST', { action: 'SUBMIT', version: 1 }],
    [`/api/evaluations/${betaEvaluation}/obligations`, 'POST', { title: 't', statement: 's', category: 'c', verificationIntent: 'v', acceptanceCriteria: ['a'] }],
    [`/api/evaluations/${betaEvaluation}/submit-for-review`, 'POST', { expected: [] }],
    [`/api/evaluations/${betaEvaluation}/speculations/${randomUUID()}/dismiss`, 'POST', { reason: 'Dismissed from acme, which must not work.' }],
    [`/api/evaluations/${betaEvaluation}/speculations/${randomUUID()}/submit`, 'POST', { note: 'Submitted from acme, which must not work.' }]]) {
    const res = await call(session, path, method, data);
    assert.equal(res.status, 404, path); assert.equal((await res.json()).error, 'EVALUATION_NOT_FOUND');
  }
  assert.deepEqual((await (await call(session, '/api/notifications')).json()).notifications, []);
  // Freezing beta's evaluation, and reading or exporting beta's frozen set, through acme: not found.
  const betaSet = randomUUID();
  await betaDb.transaction(async c => {
    const revision = (await c.query('SELECT id FROM change_revisions WHERE change_id = $1', [betaChange])).rows[0].id;
    await c.query(`INSERT INTO frozen_obligation_sets (id, evaluation_id, version, change_id, revision_id, head_sha, index_versions, body, digest, approved_by, rationale, approved_at)
      VALUES ($1, $2, 1, $3, $4, $5, '{}', '{}', $6, 'authority@example.test', 'Frozen in beta only.', $7)`, [betaSet, betaEvaluation, betaChange, revision, 'a'.repeat(40), 'sha256:' + '0'.repeat(64), stamp]);
  });
  const freezeBeta = await call(session, `/api/evaluations/${betaEvaluation}/freeze`, 'POST', { rationale: 'Freeze it from acme.', expected: [] });
  assert.equal(freezeBeta.status, 404); assert.equal((await freezeBeta.json()).error, 'EVALUATION_NOT_FOUND');
  for (const path of [`/api/frozen-sets/${betaSet}`, `/api/frozen-sets/${betaSet}/export`]) {
    const res = await call(session, path);
    assert.equal(res.status, 404, path); assert.equal((await res.json()).error, 'FROZEN_SET_NOT_FOUND');
  }
  // Verifying beta's frozen set, or reading its rounds, through acme: not found, no round in beta, nothing sent (counted below).
  for (const [method, data] of [['GET'], ['POST', { requestKey: 'crosstenantverify1', digest: 'sha256:' + '0'.repeat(64), aiConfirmed: true }]]) {
    const res = await call(session, `/api/frozen-sets/${betaSet}/verification`, method, data);
    assert.equal(res.status, 404, method); assert.equal((await res.json()).error, 'FROZEN_SET_NOT_FOUND');
  }
  assert.equal((await betaDb.transaction(c => c.query('SELECT count(*) AS n FROM policy_mapping_rounds'))).rows[0].n, '0');
  // The agents service's results for beta's running round, through acme's server: not found there, a body naming beta
  // refused, a wrong token refused. Beta's round stays as it was.
  const betaRound = randomUUID();
  await betaDb.transaction(c => c.query(`INSERT INTO policy_mapping_rounds (id, frozen_set_id, frozen_set_digest, round, policies_repository, policies_ref, policies_commit,
    status, request_key, started_by, started_at) VALUES ($1, $2, $3, 1, 'acme/policies', 'FROZEN_SET', $4, 'RUNNING', 'crosstenantround1', $5, $6)`,
  [betaRound, betaSet, 'sha256:' + '0'.repeat(64), 'a'.repeat(40), author.email, stamp]));
  const roundRoute = (path, data, token = agentsToken) => fetch(`${origin}/internal/policy-mapping-rounds/${betaRound}${path}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
  for (const [path, data] of [['/save', { commit: 'a'.repeat(40), model: null, note: 'Read by hand.', policies: [], proposals: [], suggestions: [] }],
    ['/fail', { code: 'ANSWER_INVALID', message: 'Failed from acme, which must not work.' }]]) {
    const acme = await roundRoute(path, { tenant: 'acme', ...data });
    assert.deepEqual([acme.status, (await acme.json()).error], [404, 'ROUND_NOT_FOUND'], path);
    const beta = await roundRoute(path, { tenant: 'beta', ...data });
    assert.deepEqual([beta.status, (await beta.json()).error], [409, 'TENANT_MISMATCH'], path);
    assert.equal((await roundRoute(path, { tenant: 'acme', ...data }, 'not-the-token')).status, 401, path);
  }
  assert.deepEqual((await betaDb.transaction(c => c.query('SELECT status, model, failure_code FROM policy_mapping_rounds WHERE id = $1', [betaRound]))).rows,
    [{ status: 'RUNNING', model: null, failure_code: null }]);
  // Submitting beta's round from acme's session: not found, so nobody learns it exists, and it stays as it was.
  const submitted = await call(session, `/api/policy-mapping-rounds/${betaRound}/submit`, 'POST',
    { requestKey: 'crosstenantsubmit1', proposalsDigest: 'sha256:' + '0'.repeat(64), decisions: [], added: [] });
  assert.deepEqual([submitted.status, (await submitted.json()).error], [404, 'ROUND_NOT_FOUND']);
  assert.deepEqual((await betaDb.transaction(c => c.query('SELECT status, submitted_by FROM policy_mapping_rounds WHERE id = $1', [betaRound]))).rows,
    [{ status: 'RUNNING', submitted_by: null }]);
  // Checking beta's set again from acme's session: not found, no new round in beta, nothing sent (counted below).
  const checked = await call(session, `/api/frozen-sets/${betaSet}/verification/check-again`, 'POST', { requestKey: 'crosstenantagain1', aiConfirmed: true });
  assert.deepEqual([checked.status, (await checked.json()).error], [404, 'FROZEN_SET_NOT_FOUND']);
  assert.equal((await betaDb.transaction(c => c.query('SELECT count(*) AS n FROM policy_mapping_rounds'))).rows[0].n, '1');
  // Test coverage: beta's frozen set and its running check are not found through acme, and stay as they were.
  for (const [method, data] of [['GET'], ['POST', { requestKey: 'crosstenantcover1', roundId: betaRound, aiConfirmed: true, trial: false }]]) {
    const res = await call(session, `/api/frozen-sets/${betaSet}/coverage`, method, data);
    assert.equal(res.status, 404, method); assert.equal((await res.json()).error, 'FROZEN_SET_NOT_FOUND');
  }
  assert.equal((await betaDb.transaction(c => c.query('SELECT count(*) AS n FROM coverage_checks'))).rows[0].n, '0');
  const betaCheck = randomUUID();
  await betaDb.transaction(c => c.query(`INSERT INTO coverage_checks (id, frozen_set_id, mapping_round_id, number, trial, status, automation_repository,
    case_total, request_key, started_by, started_at) VALUES ($1, $2, $3, 1, FALSE, 'RUNNING', 'acme/verifiers', 0, 'crosstenantcheck1', $4, $5)`,
  [betaCheck, betaSet, betaRound, author.email, stamp]));
  const checkRoute = (path, data, token = agentsToken) => fetch(`${origin}/internal/coverage-checks/${betaCheck}${path}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
  for (const [path, data] of [['/save', { commit: 'a'.repeat(40), model: null, note: null, tests: 0, items: [] }],
    ['/fail', { code: 'ANSWER_INVALID', message: 'Failed from acme, which must not work.' }]]) {
    const acme = await checkRoute(path, { tenant: 'acme', ...data });
    assert.deepEqual([acme.status, (await acme.json()).error], [404, 'CHECK_NOT_FOUND'], path);
    const beta = await checkRoute(path, { tenant: 'beta', ...data });
    assert.deepEqual([beta.status, (await beta.json()).error], [409, 'TENANT_MISMATCH'], path);
    assert.equal((await checkRoute(path, { tenant: 'acme', ...data }, 'not-the-token')).status, 401, path);
  }
  assert.deepEqual((await betaDb.transaction(c => c.query('SELECT status, failure_code FROM coverage_checks WHERE id = $1', [betaCheck]))).rows,
    [{ status: 'RUNNING', failure_code: null }]);
  // The verification plan: beta's set and its stored plan are not found through acme, and nothing is added or approved there.
  for (const [method, data] of [['GET'], ['POST', { requestKey: 'crosstenantplans1', coverageCheckId: betaCheck }]]) {
    const res = await call(session, `/api/frozen-sets/${betaSet}/plans`, method, data);
    assert.deepEqual([res.status, (await res.json()).error], [404, 'FROZEN_SET_NOT_FOUND'], method);
  }
  const betaPlan = randomUUID(), planDigest = 'sha256:' + '0'.repeat(64);
  await betaDb.transaction(c => c.query(`INSERT INTO verification_plans (id, frozen_set_id, version, coverage_check_id, mapping_round_id, body, digest, request_key,
    created_by, created_at) VALUES ($1, $2, 1, $3, $4, '{}', $5, 'crosstenantplans2', $6, $7)`, [betaPlan, betaSet, betaCheck, betaRound, planDigest, author.email, stamp]));
  for (const [path, data] of [['versions', { requestKey: 'crosstenantplans3', digest: planDigest, changes: [{ op: 'SET_SUITE' }] }], ['approve', { digest: planDigest }]]) {
    const res = await call(session, `/api/plans/${betaPlan}/${path}`, 'POST', data);
    assert.deepEqual([res.status, (await res.json()).error], [404, 'PLAN_NOT_FOUND'], path);
  }
  assert.deepEqual((await betaDb.transaction(c => c.query(`SELECT (SELECT count(*)::int FROM verification_plans) AS plans,
    (SELECT count(*)::int FROM verification_plan_approvals) AS approvals`))).rows, [{ plans: 1, approvals: 0 }]);
  // Test runs: beta's set, approved plan and run are not found through acme; nothing starts, ends or is asked of GitHub.
  await betaDb.transaction(c => c.query('INSERT INTO verification_plan_approvals VALUES ($1, $2, $3, $3, $4, $5)', [betaPlan, planDigest, 'a'.repeat(40), author.email, stamp]));
  const betaRun = randomUUID();
  await betaDb.transaction(c => c.query(`INSERT INTO verification_runs (id, frozen_set_id, number, plan_id, plan_digest, trial, head_sha, automation_commit, automation_repository, asked, status,
    request_key, created_by, created_at, runner) VALUES ($1, $2, 1, $3, $4, false, $5, $5, 'beta/verifiers', '[]', 'WAITING', 'crosstenantruns1', $6, $7, 'GITHUB')`, [betaRun, betaSet, betaPlan, planDigest, 'a'.repeat(40), author.email, stamp]));
  for (const [path, method, data, error] of [[`/api/frozen-sets/${betaSet}/runs`, 'GET', undefined, 'FROZEN_SET_NOT_FOUND'],
    [`/api/plans/${betaPlan}/runs`, 'POST', { requestKey: 'crosstenantruns2', digest: planDigest }, 'PLAN_NOT_FOUND'], [`/api/verification-runs/${betaRun}`, 'GET', undefined, 'RUN_NOT_FOUND'],
    [`/api/verification-runs/${betaRun}/sync`, 'POST', {}, 'RUN_NOT_FOUND'], [`/api/verification-runs/${betaRun}/cancel`, 'POST', {}, 'RUN_NOT_FOUND']]) {
    const res = await call(session, path, method, data);
    assert.deepEqual([res.status, (await res.json()).error], [404, error], path);
  }
  assert.deepEqual((await betaDb.transaction(c => c.query('SELECT status, checked_at, cancel_requested_by FROM verification_runs'))).rows,
    [{ status: 'WAITING', checked_at: null, cancel_requested_by: null }]);
  // Verification results: beta's set and stored result are not found, shown or downloaded through acme.
  const betaResult = randomUUID(), resultBody = '{"disposition":"READY"}';
  await betaDb.transaction(async c => {
    await c.query("INSERT INTO verification_evidence VALUES ($1, '{}', $2, $3)", [betaRun, createHash('sha256').update('{}').digest('hex'), stamp]);
    await c.query("UPDATE verification_runs SET status = 'COMPLETED', finished_at = $2 WHERE id = $1", [betaRun, stamp]);
    await c.query("INSERT INTO verification_results (id, frozen_set_id, number, run_id, disposition, body, digest, created_at) VALUES ($1, $2, 1, $3, 'READY', $4, $5, $6)",
      [betaResult, betaSet, betaRun, resultBody, `sha256:${createHash('sha256').update(resultBody).digest('hex')}`, stamp]);
  });
  for (const [path, error] of [[`/api/frozen-sets/${betaSet}/results`, 'FROZEN_SET_NOT_FOUND'], [`/api/verification-results/${betaResult}`, 'RESULT_NOT_FOUND'],
    [`/api/verification-results/${betaResult}/export`, 'RESULT_NOT_FOUND']]) {
    const res = await call(session, path, 'GET');
    assert.deepEqual([res.status, (await res.json()).error], [404, error], path);
  }
  // The execution worker visits one tenant at a time: inside acme it neither takes, ends nor renews what waits in beta, also with beta's own run id.
  const betaWaiting = randomUUID(), betaSteps = randomUUID();
  await betaDb.transaction(async c => {
    await c.query("INSERT INTO application_start_steps VALUES ($1, $2, 1, '{}', $3, 'crosstenantsteps1', $4, $5)", [betaSteps, betaApp, `sha256:${createHash('sha256').update('{}').digest('hex')}`, author.email, stamp]);
    await c.query(`INSERT INTO verification_runs (id, frozen_set_id, number, plan_id, plan_digest, trial, head_sha, automation_commit, automation_repository, asked, status,
      request_key, created_by, created_at, runner, start_steps_id) VALUES ($1, $2, 2, $3, $4, false, $5, $5, 'beta/verifiers', '[]', 'WAITING', 'crosstenantruns3', $6, '2020-01-01T00:00:00.000Z', 'WORKER', $7)`,
    [betaWaiting, betaSet, betaPlan, planDigest, 'a'.repeat(40), author.email, betaSteps]);
  });
  const worker = await openEvaluationService({ database, worker: true, deferSchemaCheck: true, fetchFn: fakeNet().fetchFn, secretEnv: { QIVVERA_CREDENTIAL_KEY: key } });
  try {
    const inAcme = work => withTenant({ id: 'acme', slug: 'acme', schemaName: 'tenant_acme' }, work), of = { runId: betaWaiting, lease: 'f'.repeat(64) };
    await assert.rejects(worker.runQueue.claim('worker-0001'), /TENANT_CONTEXT_REQUIRED/);
    assert.equal(await inAcme(() => worker.runQueue.claim('worker-0001')), null);
    assert.equal(await inAcme(() => worker.runQueue.renew({ ...of, step: 'x', log: 'x' })), null);
    for (const work of [() => worker.runQueue.finish({ ...of, facts: '{}', images: {}, log: '' }), () => worker.runQueue.fail({ ...of, message: 'x', log: '' })])
      await assert.rejects(inAcme(work), e => e.code === 'RUN_NOT_FOUND');
  } finally { await worker.close(); }
  assert.deepEqual((await betaDb.transaction(c => c.query('SELECT status, worker_id FROM verification_runs WHERE id = $1', [betaWaiting]))).rows, [{ status: 'WAITING', worker_id: null }]);
  // Start steps: beta's are not shown through acme, and nobody there can approve new ones.
  for (const [method, data] of [['GET'], ['POST', { requestKey: 'crosstenantsteps2', after: 1, steps: {} }]]) {
    const res = await call(session, `/api/applications/${betaApp}/start-steps`, method, data);
    assert.deepEqual([res.status, (await res.json()).error], [404, 'APPLICATION_NOT_FOUND'], method);
  }
  assert.equal((await betaDb.transaction(c => c.query('SELECT count(*)::int AS n FROM application_start_steps'))).rows[0].n, 1);
  // A question about a test: beta's is not found through acme, and stays without an answer.
  const betaConflict = randomUUID(), betaObligation = randomUUID();
  await betaDb.transaction(async c => {
    await c.query(`INSERT INTO obligations (id, change_id, statement, source_reference, criticality, version, created_at, updated_at) VALUES ($1, $2, 'Beta only.', 'PULL-1', 'HIGH', 1, $3, $3)`, [betaObligation, betaChange, stamp]);
    await c.query("INSERT INTO frozen_set_items VALUES ($1, $2, 1, 'ACCEPTED', 'authority@example.test', $3)", [betaSet, betaObligation, stamp]);
    await c.query(`INSERT INTO test_conflicts (id, frozen_set_id, obligation_id, coverage_check_id, automation_commit, test_path, test_line, test_title, test_quote, obligation_quote, reason, model, found_at)
      VALUES ($1, $2, $3, $4, $5, 'tests/a.spec.ts', 1, 'a test', 'x', 'Beta only.', 'z', 'm', $6)`, [betaConflict, betaSet, betaObligation, betaCheck, 'a'.repeat(40), stamp]);
  });
  const answered = await call(session, `/api/test-conflicts/${betaConflict}/answer`, 'POST', { answer: 'TEST_WRONG', checks: null, reason: '', after: 0 });
  assert.deepEqual([answered.status, (await answered.json()).error], [404, 'CONFLICT_NOT_FOUND']);
  assert.deepEqual((await betaDb.transaction(c => c.query('SELECT (SELECT count(*)::int FROM test_conflicts) AS asked, (SELECT count(*)::int FROM test_conflict_answers) AS answered'))).rows, [{ asked: 1, answered: 0 }]);
  // The comparison of a failed test: none can be asked about beta's result, and the agents service cannot end beta's through acme.
  const asking = await call(session, `/api/verification-results/${betaResult}/conflict-checks`, 'POST', { requestKey: 'crosstenantasks1', obligationId: betaObligation, runId: betaRun, path: 'tests/a.spec.ts', line: 1, aiConfirmed: true });
  assert.deepEqual([asking.status, (await asking.json()).error], [404, 'RESULT_NOT_FOUND']);
  const betaComparison = randomUUID(), betaConsent = randomUUID();
  await betaDb.transaction(async c => {
    await c.query("INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at) VALUES ($1, $2, 'AGENTS', 'openrouter', 'm', $3, $4)", [betaConsent, betaApp, author.email, stamp]);
    await c.query(`INSERT INTO test_conflict_checks (id, frozen_set_id, obligation_id, result_id, run_id, automation_commit, test_path, test_line, test_title, status, request_key, ai_consent_id, asked_by, asked_at)
      VALUES ($1, $2, $3, $4, $5, $6, 'tests/a.spec.ts', 1, 'a test', 'RUNNING', 'crosstenantasks2', $7, $8, $9)`, [betaComparison, betaSet, betaObligation, betaResult, betaRun, 'a'.repeat(40), betaConsent, author.email, stamp]);
  });
  const comparison = (path, data, token = agentsToken) => fetch(`${origin}/internal/conflict-checks/${betaComparison}${path}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
  for (const [path, data] of [['/save', { model: 'm', conflict: null }], ['/fail', { code: 'ANSWER_INVALID', message: 'Failed from acme, which must not work.' }]]) {
    const acme = await comparison(path, { tenant: 'acme', ...data });
    assert.deepEqual([acme.status, (await acme.json()).error], [404, 'CHECK_NOT_FOUND'], path);
    const beta = await comparison(path, { tenant: 'beta', ...data });
    assert.deepEqual([beta.status, (await beta.json()).error], [409, 'TENANT_MISMATCH'], path);
    assert.equal((await comparison(path, { tenant: 'acme', ...data }, 'not-the-token')).status, 401, path);
  }
  assert.deepEqual((await betaDb.transaction(c => c.query('SELECT status, found, failure_code FROM test_conflict_checks'))).rows, [{ status: 'RUNNING', found: null, failure_code: null }]);
  // The Execution Agent's proposals: beta's are not shown or asked for through acme, and the agents service cannot end beta's there.
  for (const [method, data] of [['GET'], ['POST', { requestKey: 'crosstenantprop1', afterRunId: null, aiConfirmed: true }]]) {
    const res = await call(session, `/api/frozen-sets/${betaSet}/start-steps-proposals`, method, data);
    assert.deepEqual([res.status, (await res.json()).error], [404, 'FROZEN_SET_NOT_FOUND'], method);
  }
  const betaProposal = randomUUID();
  await betaDb.transaction(c => c.query(`INSERT INTO start_steps_proposals (id, application_id, frozen_set_id, head_sha, status, request_key, ai_consent_id, asked_by, asked_at)
    VALUES ($1, $2, $3, $4, 'RUNNING', 'crosstenantprop2', $5, $6, $7)`, [betaProposal, betaApp, betaSet, 'a'.repeat(40), betaConsent, author.email, new Date().toISOString()]));
  for (const [what, data] of [['save', { model: 'm', automationCommit: 'a'.repeat(40), steps: null, explanation: 'x', sources: [], unsure: [] }], ['fail', { code: 'ANSWER_INVALID', message: 'Failed from acme, which must not work.' }]]) {
    const proposal = (body, token = agentsToken) => fetch(`${origin}/internal/start-steps-proposals/${betaProposal}/${what}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    const acme = await proposal({ tenant: 'acme', ...data });
    assert.deepEqual([acme.status, (await acme.json()).error], [404, 'PROPOSAL_NOT_FOUND'], what);
    const beta = await proposal({ tenant: 'beta', ...data });
    assert.deepEqual([beta.status, (await beta.json()).error], [409, 'TENANT_MISMATCH'], what);
    assert.equal((await proposal({ tenant: 'acme', ...data }, 'not-the-token')).status, 401, what);
  }
  assert.deepEqual((await betaDb.transaction(c => c.query('SELECT status, failure_code FROM start_steps_proposals'))).rows, [{ status: 'RUNNING', failure_code: null }]);
  // acme's own application: the index request names the served tenant (acme), from the server, never the browser.
  const indexed = await call(session, `/api/applications/${acmeApp}/index`, 'POST', {});
  assert.equal(indexed.status, 202, await indexed.clone().text());
  assert.deepEqual([agentsRequests.length, agentsRequests[0].url, agentsRequests[0].auth, agentsRequests[0].body.tenant],
    [1, `/v1/applications/${acmeApp}/index`, `Bearer ${agentsToken}`, 'acme']);
  assert.deepEqual(leaks(output), []);
  // acme's own application list holds only acme's registration.
  const apps = await (await call(session, '/api/applications')).json();
  assert.equal(apps.some(a => a.id === betaApp), false);
  const beta = await openDatabase({ ...database, schema: 'tenant_beta' });
  t.after(() => beta.close());
  const rows = (await beta.transaction(c => c.query("SELECT count(*) AS n FROM activity WHERE action = 'APPLICATION_INTEGRATIONS_UPDATED'"))).rows;
  assert.equal(Number(rows[0].n), 0);
});
