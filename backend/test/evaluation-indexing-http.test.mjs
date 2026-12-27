/**
 * Indexing over HTTP (obligation workflow, T21): asking the agents service for a pass, and reading what ran.
 * The agents service is a stand-in on the fake internet; the cross-tenant negative is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, author, author2, viewer, registration, AGENTS } from './evaluation-http-fixture.mjs';
import { SECRETS, json, leaks } from './evaluation-fakes.mjs';
import { runStores } from '../scripts/stores.mjs';

async function ready(t, options = { agents: true }, data = registration()) {
  const h = await fixture(t, options), session = await h.login(author);
  const agentCalls = [];
  let answer = () => json(202, { accepted: true });
  h.setNet({ '*': (url, init) => {
    if (url.startsWith(AGENTS.url + '/v1/applications/')) { agentCalls.push({ url, init, body: JSON.parse(init.body) }); return answer(); }
    return json(599, { message: 'unexpected ' + url });
  } });
  const app = await h.call('/api/registrations', { method: 'POST', session, data });
  assert.equal(app.status, 201, app.text);
  await new Promise(r => setTimeout(r, 50)); // the best-effort index request after registration
  return { ...h, session, appId: app.body.application.id, registered: app, agentCalls, answer: f => { answer = f; } };
}
const index = (h, data = {}, s = h.session) => h.call(`/api/applications/${h.appId}/index`, { method: 'POST', session: s, data });

test('indexing HTTP / registration asks for the first index; Index now sends the decrypted sources to the agents service only', async t => {
  const h = await ready(t);
  assert.equal(h.agentCalls.length, 1);
  assert.equal(h.agentCalls[0].body.trigger, 'REGISTRATION');
  const response = await index(h);
  assert.equal(response.status, 202, response.text);
  assert.deepEqual(response.body, { requested: true, targets: ['CODE_GRAPH', 'POLICY_GRAPH', 'API_DOCS', 'JIRA', 'XRAY', 'AUTOMATION_GRAPH'], embeddingsAllowed: true, graphStore: false });
  assert.deepEqual(leaks(response.text), []);
  const { url, init, body } = h.agentCalls[1];
  assert.equal(url, `${AGENTS.url}/v1/applications/${h.appId}/index`);
  assert.deepEqual([init.method, init.redirect, init.headers.Authorization], ['POST', 'manual', `Bearer ${AGENTS.token}`]);
  assert.ok(init.signal, 'a timeout');
  assert.deepEqual([body.tenant, body.trigger, body.embeddingsAllowed], ['test', 'MANUAL', true]);
  assert.deepEqual(body.development, { repository: 'acme/app', defaultBranch: 'main' });
  assert.deepEqual(body.jira, { site: 'acme-team.atlassian.net', email: 'reader@acme.example', projectKeys: ['VP', 'INC'],
    mapping: { storyTypes: ['Story'], bugTypes: ['Bug'], incidentTypes: ['Incident'], acceptanceCriteriaField: 'customfield_10034', severityField: null, rootCauseField: null } });
  assert.deepEqual(body.xray, { region: 'eu', clientId: SECRETS.xid });
  assert.deepEqual(body.automation, { repository: 'acme/verifiers', defaultBranch: 'main' });
  assert.deepEqual(body.secrets, { githubDevelopment: SECRETS.dev, githubPolicies: SECRETS.pol, githubAutomation: SECRETS.aut, jiraApiToken: SECRETS.jira,
    xrayClientSecret: SECRETS.xsecret });
  assert.equal(body.graphStore, undefined);
  assert.equal(JSON.stringify(body).includes(SECRETS.or), false, 'the OpenRouter key is not needed for indexing and is not sent');
  // Only some sources, when asked.
  assert.deepEqual((await index(h, { targets: ['JIRA'] })).body.targets, ['JIRA']);
  for (const targets of [[], ['EVERYTHING'], ['JIRA', 'JIRA'], 'JIRA']) assert.equal((await index(h, { targets })).body.error, 'INVALID_FIELD');
  assert.equal((await index(h, { tenant: 'beta' })).body.error, 'UNKNOWN_FIELD', 'a tenant can never come from the request');
});

test('indexing HTTP / a pasted API description (larger than the default body limit) is kept for the agents and never shown back', async t => {
  const operations = Array.from({ length: 4000 }, (_, i) => `  /payments/p${i}:\n    get:\n      summary: Read payment ${i} (kept server side)\n`).join('');
  const text = `openapi: 3.0.3\ninfo:\n  title: VendorPay API\n  version: 1.0.0\npaths:\n${operations}`;
  assert.ok(Buffer.byteLength(text) > 200 * 1024 && Buffer.byteLength(text) < 512 * 1024);
  const data = registration();
  data.integrations.development = { ...data.integrations.development, apiSpec: { source: 'TEXT', text } };
  const h = await ready(t, { agents: true }, data);
  assert.equal(h.registered.text.includes('kept server side'), false, 'the registration answer does not echo the document');
  const response = await index(h);
  assert.equal(response.status, 202, response.text);
  assert.deepEqual(h.agentCalls.at(-1).body.development, { repository: 'acme/app', defaultBranch: 'main', apiSpec: { source: 'TEXT', name: null, text } });
  const [stored] = await h.sql(`SELECT config FROM application_integrations WHERE application_id = '${h.appId}' AND kind = 'GITHUB_DEVELOPMENT'`);
  const spec = JSON.parse(stored.config).apiSpec;
  assert.deepEqual([spec.source, spec.version, spec.bytes, spec.text === text], ['TEXT', 'OpenAPI 3.0.3', Buffer.byteLength(text), true]);
  const view = await h.call(`/api/applications/${h.appId}`, { session: h.session });
  assert.equal(view.status, 200, view.text);
  assert.equal(view.text.includes('kept server side'), false, 'the application view does not echo the document');
});

test('indexing HTTP / the tenant\'s graph store binding travels with the request; a withdrawn consent stops embeddings', async t => {
  const h = await ready(t);
  const env = { DATABASE_URL: h.database.connectionString, DATABASE_SSL_MODE: 'disable', QIVVERA_CREDENTIAL_KEY: h.credentialKey, QIVVERA_OPERATOR: 'operator:test' };
  const printed = [];
  await assert.rejects(runStores(['bind-graph', '--uri', 'bolt://127.0.0.1:7687', '--user', 'neo4j'], env, line => printed.push(line)), /QIVVERA_STORE_PASSWORD/);
  await assert.rejects(runStores(['bind-graph', '--uri', 'http://169.254.169.254', '--user', 'neo4j'], { ...env, QIVVERA_STORE_PASSWORD: 'neo4j-password-1' }), /--uri/);
  await assert.rejects(runStores(['bind-graph', '--uri', 'neo4j+s://1a2b3c4d.databases.neo4j.io', '--user', '1a2b3c4d', '--database', 'Bad Name'],
    { ...env, QIVVERA_STORE_PASSWORD: 'neo4j-password-1' }), /--database/);
  // An Aura instance: user and database are the instance ID, which may start with a digit.
  await runStores(['bind-graph', '--uri', 'neo4j+s://1a2b3c4d.databases.neo4j.io', '--user', '1a2b3c4d', '--database', '1a2b3c4d'], { ...env, QIVVERA_STORE_PASSWORD: 'neo4j-password-1' }, () => {});
  assert.deepEqual(JSON.parse((await h.sql("SELECT config FROM store_bindings WHERE kind = 'GRAPH'"))[0].config), { uri: 'neo4j+s://1a2b3c4d.databases.neo4j.io', user: '1a2b3c4d', database: '1a2b3c4d' });
  await runStores(['bind-graph', '--uri', 'bolt://neo4j-test:7687', '--user', 'neo4j'], { ...env, QIVVERA_STORE_PASSWORD: 'neo4j-password-1' }, line => printed.push(line));
  await runStores(['list'], env, line => printed.push(line));
  assert.equal(printed.join('\n').includes('neo4j-password-1'), false, 'the operator command never prints the password');
  const [row] = await h.sql("SELECT config, secret_ciphertext FROM store_bindings WHERE scope = 'TENANT' AND kind = 'GRAPH'");
  assert.deepEqual(JSON.parse(row.config), { uri: 'bolt://neo4j-test:7687', user: 'neo4j', database: 'neo4j' });
  assert.equal(row.secret_ciphertext.includes('neo4j-password-1'), false);
  await assert.rejects(runStores(['bind-vector', '--role', 'Bad Role'], { ...env, QIVVERA_STORE_PASSWORD: 'reader-password-1' }), /--role/);
  await runStores(['bind-vector', '--role', 'qivvera_rag_reader_test'], { ...env, QIVVERA_STORE_PASSWORD: 'reader-password-1' }, line => printed.push(line));
  const [vector] = await h.sql("SELECT provider, config, secret_ciphertext FROM store_bindings WHERE kind = 'VECTOR'");
  assert.deepEqual([vector.provider, JSON.parse(vector.config)], ['pgvector', { role: 'qivvera_rag_reader_test' }]);
  assert.equal(vector.secret_ciphertext.includes('reader-password-1') || printed.join('').includes('reader-password-1'), false);
  assert.equal((await index(h)).body.graphStore, true);
  assert.deepEqual(h.agentCalls.at(-1).body.graphStore, { uri: 'bolt://neo4j-test:7687', user: 'neo4j', database: 'neo4j', password: 'neo4j-password-1' });
  await h.sql("UPDATE ai_processing_consents SET withdrawn_by = 'author@example.test', withdrawn_at = $1 WHERE purpose = 'EMBEDDING'", [new Date().toISOString()]);
  assert.equal((await index(h)).body.embeddingsAllowed, false);
  assert.equal(h.agentCalls.at(-1).body.embeddingsAllowed, false);
});

test('indexing HTTP / roles, archive, rate limit and the agents service\'s answers; nobody without access causes a request', async t => {
  const h = await ready(t);
  await h.sql("INSERT INTO application_roles SELECT $1, id, 'VIEWER', 'operator@example.test', $2 FROM workspace_users WHERE email = $3", [h.appId, new Date().toISOString(), viewer.email]);
  const before = h.agentCalls.length;
  assert.equal((await index(h, {}, await h.login(viewer))).status, 403);
  assert.equal((await index(h, {}, await h.login(author2))).status, 403);
  assert.equal((await h.call(`/api/applications/${randomUUID()}/index`, { method: 'POST', session: h.session, data: {} })).status, 404);
  assert.equal(h.agentCalls.length, before);
  h.answer(() => json(409, { error: 'INDEX_ALREADY_RUNNING' }));
  assert.deepEqual([(await index(h)).status, (await index(h)).body.error], [409, 'INDEX_ALREADY_RUNNING']);
  h.answer(() => json(500, { error: 'INTERNAL_ERROR' }));
  assert.equal((await index(h)).body.error, 'AGENTS_UNAVAILABLE');
  h.answer(() => new Response('', { status: 302, headers: { location: 'http://evil.example/' } }));
  assert.equal((await index(h)).status, 503);
  h.answer(() => json(401, { error: 'SERVICE_TOKEN_REQUIRED' }));
  const refused = await index(h);
  assert.equal(refused.status, 503); assert.equal(refused.text.includes(AGENTS.token), false);
  // Ten requests per window for one person (this test has made some already).
  h.answer(() => json(202, { accepted: true }));
  let limited;
  for (let i = 0; i < 12 && !limited; i++) { const r = await index(h); if (r.status === 429) limited = r; }
  assert.equal(limited?.body.error, 'RATE_LIMITED');
});

test('indexing HTTP / an archived application cannot be indexed, and that is checked before any request', async t => {
  const h = await ready(t);
  await h.workflow.archiveApplication(h.appId, { reason: 'Retired' }, author);
  const before = h.agentCalls.length;
  const archived = await index(h);
  assert.deepEqual([archived.status, archived.body.error], [409, 'APPLICATION_ARCHIVED']);
  assert.match(archived.body.message, /start indexing/);
  assert.equal(h.agentCalls.length, before);
});

test('indexing HTTP / without an agents service: Index now says so, status still reads', async t => {
  const h = await ready(t, { agents: false });
  assert.equal(h.agentCalls.length, 0, 'registration asks for nothing when there is no agents service');
  const response = await index(h);
  assert.deepEqual([response.status, response.body.error], [503, 'AGENTS_NOT_CONFIGURED']);
  const status = await h.call(`/api/applications/${h.appId}/index-status`, { session: h.session });
  assert.equal(status.body.agentsConfigured, false);
  assert.deepEqual(status.body.targets.map(r => [r.target, r.status]), ['CODE_GRAPH', 'POLICY_GRAPH', 'API_DOCS', 'JIRA', 'XRAY', 'AUTOMATION_GRAPH'].map(x => [x, 'NEVER']));
});

test('indexing HTTP / index status: each source\'s latest run however old, the last runs, for any role only', async t => {
  const h = await ready(t);
  const run = (target, status, at, extra = {}) => h.sql(`INSERT INTO index_runs (id, application_id, trigger, target, status, failure_code, note, started_at, finished_at, items_added)
    VALUES ($1, $2, 'MANUAL', $3, $4, $5, $6, $7, $8, $9)`, [randomUUID(), h.appId, target, status, extra.code ?? null, extra.note ?? null, at, status === 'RUNNING' ? null : at, extra.added ?? 0]);
  await run('CODE_GRAPH', 'DONE', '2026-11-01T00:00:00.000Z', { added: 42, note: 'Base graph.' });
  for (let i = 0; i < 25; i++) await run('JIRA', 'DONE', `2026-12-0${1 + (i % 5)}T00:00:${String(10 + i).padStart(2, '0')}.000Z`);
  await run('API_DOCS', 'SKIPPED', '2026-12-06T00:00:00.000Z', { code: 'API_SPEC_PATH_NOT_SET', note: 'No API description file is configured.' });
  const status = (await h.call(`/api/applications/${h.appId}/index-status`, { session: h.session })).body;
  const byTarget = Object.fromEntries(status.targets.map(r => [r.target, r]));
  assert.deepEqual([byTarget.CODE_GRAPH.status, byTarget.CODE_GRAPH.added], ['DONE', 42], 'an old run is still the latest of its source');
  assert.deepEqual([byTarget.API_DOCS.status, byTarget.API_DOCS.failureCode], ['SKIPPED', 'API_SPEC_PATH_NOT_SET']);
  assert.equal(byTarget.XRAY.status, 'NEVER');
  assert.equal(status.runs.length, 20);
  assert.equal((await h.call(`/api/applications/${h.appId}/index-status`, { session: await h.login(author2) })).status, 403);
});
