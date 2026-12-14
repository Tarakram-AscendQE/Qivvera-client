/**
 * Editing a registered application over HTTP (the "Edit application" form): its name and description, and its
 * integrations with a saved secret kept when its field is left empty. A saved secret is reused only for the same
 * destination (repository, Jira site and account); it is never returned, and a changed destination needs it again.
 * Cross-tenant negatives for the new route are in evaluation-http.test.mjs (the two-tenant server there).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SECRETS, body, leaks } from './evaluation-fakes.mjs';
import { author, author2, viewer, registration, fixture } from './evaluation-http-fixture.mjs';

const register = async (h, session, data = registration()) => {
  const saved = await h.call('/api/registrations', { method: 'POST', session, data });
  assert.equal(saved.status, 201, saved.text);
  return saved.body.application.id;
};
const stored = async (h, appId, kind) => {
  const [row] = await h.sql('SELECT config, secret_ciphertext, key_id FROM application_integrations WHERE application_id = $1 AND kind = $2', [appId, kind]);
  return { config: JSON.parse(row.config), secret: h.sealer.open({ ciphertext: row.secret_ciphertext, keyId: row.key_id }, appId, kind) };
};

test('application edit HTTP / name and description: an Author on the application changes them, recorded; nobody else can', async t => {
  const h = await fixture(t), session = await h.login(author);
  const appId = await register(h, session), otherId = await register(h, session);
  const path = `/api/applications/${appId}`;
  const renamed = await h.call(path, { method: 'PATCH', session, data: { name: 'VendorPay Payments', description: 'Supplier payments and bank details' } });
  assert.equal(renamed.status, 200, renamed.text);
  assert.equal(renamed.body.application.name, 'VendorPay Payments');
  assert.equal(renamed.body.application.description, 'Supplier payments and bank details');
  const [row] = await h.sql('SELECT name, normalized_name, description FROM applications WHERE id = $1', [appId]);
  assert.deepEqual(row, { name: 'VendorPay Payments', normalized_name: 'vendorpay payments', description: 'Supplier payments and bank details' });
  const [activity] = await h.sql("SELECT actor, detail FROM activity WHERE action = 'APPLICATION_UPDATED' AND entity_id = $1", [appId]);
  assert.equal(activity.actor, author.email);
  assert.match(activity.detail, /VendorPay Payments/);
  // Another application's name, in any case, is taken.
  const [other] = await h.sql('SELECT name FROM applications WHERE id = $1', [otherId]);
  const duplicate = await h.call(path, { method: 'PATCH', session, data: { name: other.name.toUpperCase(), description: '' } });
  assert.equal(duplicate.status, 409); assert.equal(duplicate.body.error, 'DUPLICATE_APPLICATION');
  // Input is checked like registration: a name is required, unknown fields are refused, nothing is written.
  assert.equal((await h.call(path, { method: 'PATCH', session, data: { name: ' ', description: '' } })).status, 400);
  assert.equal((await h.call(path, { method: 'PATCH', session, data: { name: 'x', description: '', repositoryUrl: 'https://evil.example' } })).status, 400);
  assert.equal((await h.sql('SELECT name FROM applications WHERE id = $1', [appId]))[0].name, 'VendorPay Payments');
  // CSRF, other Authors without a role on it, Viewers on it, unknown and malformed ids.
  assert.equal((await h.call(path, { method: 'PATCH', session, csrf: 'wrong', data: { name: 'x', description: '' } })).status, 403);
  assert.equal((await h.call(path, { method: 'PATCH', session: await h.login(author2), data: { name: 'x', description: '' } })).status, 403);
  const [viewerRow] = await h.sql('SELECT id FROM workspace_users WHERE email = $1', [viewer.email]);
  await h.sql("INSERT INTO application_roles VALUES ($1, $2, 'VIEWER', 'operator@example.test', $3)", [appId, viewerRow.id, new Date().toISOString()]);
  assert.equal((await h.call(path, { method: 'PATCH', session: await h.login(viewer), data: { name: 'x', description: '' } })).status, 403);
  assert.equal((await h.call(`/api/applications/${randomUUID()}`, { method: 'PATCH', session, data: { name: 'x', description: '' } })).status, 404);
  assert.equal((await h.call('/api/applications/not-an-id', { method: 'PATCH', session, data: { name: 'x', description: '' } })).status, 404);
  assert.equal((await h.sql('SELECT name FROM applications WHERE id = $1', [appId]))[0].name, 'VendorPay Payments');
  // Archived: restore it first.
  await h.workflow.archiveApplication(appId, { reason: 'test' }, author);
  const archived = await h.call(path, { method: 'PATCH', session, data: { name: 'Later', description: '' } });
  assert.equal(archived.status, 409); assert.equal(archived.body.error, 'APPLICATION_ARCHIVED');
});

test('application edit HTTP / an empty secret keeps the saved one for the same destination, and is never shown', async t => {
  const h = await fixture(t), session = await h.login(author);
  const text = 'openapi: 3.0.3\ninfo:\n  title: VendorPay API\n  version: 1.0.0\npaths: {}\n';
  const data = registration();
  data.integrations.development = { ...data.integrations.development, apiSpec: { source: 'TEXT', text } };
  const appId = await register(h, session, data);
  const path = `/api/applications/${appId}/integrations`;
  // Only the OpenRouter model changes: the saved key is checked again and kept.
  const model = await h.call(path, { method: 'PATCH', session, data: { openrouter: { apiKey: '', defaultModel: 'openai/gpt-4o' } } });
  assert.equal(model.status, 200, model.text); assert.deepEqual(leaks(model.text), []);
  const openrouterCall = h.net().calls.filter(c => c.url === 'https://openrouter.ai/api/v1/key').at(-1);
  assert.equal(new Headers(openrouterCall.init.headers).get('authorization'), `Bearer ${SECRETS.or}`);
  const openrouter = await stored(h, appId, 'OPENROUTER');
  assert.equal(openrouter.secret, SECRETS.or); assert.equal(openrouter.config.defaultModel, 'openai/gpt-4o');
  // Jira: same site and account, new project list, token kept. The answer and the read never carry it.
  const jira = await h.call(path, { method: 'PATCH', session, data: { jira: { ...body().jira, apiToken: '', projectKeys: ['VP'], mapping: { incidentTypes: ['Bug'] } } } });
  assert.equal(jira.status, 200, jira.text); assert.deepEqual(leaks(jira.text), []);
  assert.equal((await stored(h, appId, 'JIRA')).secret, SECRETS.jira);
  assert.deepEqual(leaks((await h.call(path, { session })).text), []);
  // Development: same repository, token kept, and the saved API description stays when none is sent.
  const dev = await h.call(path, { method: 'PATCH', session, data: { development: { repositoryUrl: 'https://github.com/acme/app', token: '' } } });
  assert.equal(dev.status, 200, dev.text);
  const development = await stored(h, appId, 'GITHUB_DEVELOPMENT');
  assert.equal(development.secret, SECRETS.dev); assert.equal(development.config.apiSpec.text, text);
  // A new destination needs its secret: nothing is sent there and nothing changes.
  const before = h.net().calls.length;
  for (const [section, value] of [
    ['jira', { ...body().jira, siteUrl: 'https://other-team.atlassian.net', apiToken: '' }],
    ['jira', { ...body().jira, email: 'someone.else@acme.example', apiToken: '' }],
    ['development', { repositoryUrl: 'https://github.com/acme/policies', token: '' }],
  ]) {
    const refused = await h.call(path, { method: 'PATCH', session, data: { [section]: value } });
    assert.equal(refused.status, 400, refused.text); assert.equal(refused.body.error, 'SECRET_REQUIRED');
  }
  assert.equal(h.net().calls.length, before, 'no outside call with a saved secret for a new destination');
  assert.equal((await stored(h, appId, 'GITHUB_DEVELOPMENT')).config.repository, 'acme/app');
  // Not configured yet (Xray here has no keep): an empty secret is the usual input error.
  await h.sql("DELETE FROM application_integrations WHERE application_id = $1 AND kind = 'XRAY'", [appId]);
  const xray = await h.call(path, { method: 'PATCH', session, data: { xray: { region: 'eu', clientId: SECRETS.xid, clientSecret: '' } } });
  assert.equal(xray.status, 400);
  // A saved secret that cannot be read is not guessed: enter it again.
  await h.sql("UPDATE application_integrations SET key_id = 'k:replaced' WHERE application_id = $1 AND kind = 'OPENROUTER'", [appId]);
  const unreadable = await h.call(path, { method: 'PATCH', session, data: { openrouter: { apiKey: '', defaultModel: 'openai/gpt-4o' } } });
  assert.equal(unreadable.status, 409); assert.equal(unreadable.body.error, 'SECRET_UNREADABLE');
  // A new key replaces the saved one as before.
  const replaced = await h.call(path, { method: 'PATCH', session, data: { openrouter: { apiKey: 'sk-or-v1-replacementkey0123456789', defaultModel: 'openai/gpt-4o' } } });
  assert.equal(replaced.status, 200, replaced.text);
  assert.equal((await stored(h, appId, 'OPENROUTER')).secret, 'sk-or-v1-replacementkey0123456789');
});
