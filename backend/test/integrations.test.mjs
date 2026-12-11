import test from 'node:test';
import assert from 'node:assert/strict';
import { integrationsInput, checkIntegrations, jiraSite, KINDS, publicDetails, apiSpecVersion, apiSpecBlobSha } from '../server/evaluation/integrations.mjs';

import { SHA, SECRETS, body, json, fakeNet, leaks } from './evaluation-fakes.mjs';


test('integrations / all six pass: results name each integration, configs and results never contain a secret', async () => {
  const net = fakeNet();
  const out = await checkIntegrations(integrationsInput(body()), { fetchFn: net.fetchFn });
  assert.equal(out.ok, true);
  assert.deepEqual(out.results.map(r => [r.kind, r.ok]), KINDS.map(k => [k, true]));
  assert.equal(out.results.find(r => r.kind === 'GITHUB_POLICIES').details.rulesSnapshot, 'NOT_FOUND');
  assert.match(out.results.find(r => r.kind === 'GITHUB_AUTOMATION').note, /Actions write/);
  assert.equal(out.checked.JIRA.config.email, 'reader@acme.example');
  assert.deepEqual(out.checked.JIRA.config.mapping.storyTypes, ['Story']);
  assert.deepEqual(leaks(JSON.stringify(out.results)), []);
  // Stored configs hold no secret; the Xray client ID is kept (it is needed to authenticate) but shown only as its ending.
  assert.deepEqual(leaks(JSON.stringify(Object.values(out.checked).map(c => c.config))), [SECRETS.xid]);
  assert.equal(out.results.find(r => r.kind === 'XRAY').details.clientIdEnding, '89AB');
  assert.equal(out.checked.XRAY.secret, SECRETS.xsecret); // secrets only in `checked`, for encryption
  // Every request: fixed https host, redirects refused, a timeout signal, and credentials only for their own host.
  for (const { url, init } of net.calls) {
    const host = new URL(url).hostname;
    assert.ok(['api.github.com', 'acme-team.atlassian.net', 'eu.xray.cloud.getxray.app', 'openrouter.ai'].includes(host), host);
    assert.equal(init.redirect, 'manual'); assert.ok(init.signal);
    const auth = init.headers.Authorization ?? '';
    if (host === 'openrouter.ai') assert.equal(auth, `Bearer ${SECRETS.or}`);
    if (host === 'api.github.com') assert.ok([SECRETS.dev, SECRETS.pol, SECRETS.aut].some(s => auth === `Bearer ${s}`));
    if (host !== 'openrouter.ai') assert.equal(auth.includes(SECRETS.or), false);
  }
  // Each repository is read with its own token.
  const tokenFor = path => net.calls.find(c => c.url === `https://api.github.com/repos/acme/${path}`).init.headers.Authorization;
  assert.equal(tokenFor('app'), `Bearer ${SECRETS.dev}`); assert.equal(tokenFor('policies'), `Bearer ${SECRETS.pol}`); assert.equal(tokenFor('verifiers'), `Bearer ${SECRETS.aut}`);
});

test('integrations / one failing integration is reported precisely while the others still pass', async () => {
  const net = fakeNet({
    'GET https://api.github.com/repos/acme/policies': () => json(401, { message: 'Bad credentials' }),
    'GET https://acme-team.atlassian.net/rest/api/3/project/INC': () => json(404, { errorMessages: ['No project'] }),
  });
  const out = await checkIntegrations(integrationsInput(body()), { fetchFn: net.fetchFn });
  assert.equal(out.ok, false);
  const by = Object.fromEntries(out.results.map(r => [r.kind, r]));
  assert.equal(by.GITHUB_POLICIES.code, 'GITHUB_TOKEN_REJECTED'); assert.match(by.GITHUB_POLICIES.message, /^Policies repository: /);
  assert.equal(by.JIRA.code, 'JIRA_PROJECT_INACCESSIBLE'); assert.match(by.JIRA.message, /project INC/);
  assert.equal(by.GITHUB_DEVELOPMENT.ok, true); assert.equal(by.OPENROUTER.ok, true);
  assert.equal(out.checked.GITHUB_POLICIES, undefined); assert.equal(out.checked.JIRA, undefined);
  assert.deepEqual(leaks(JSON.stringify(out.results)), []);
});

test('integrations / every service: rejected credentials, missing access, redirects, timeouts and oversized answers', async () => {
  const cases = [
    ['GET https://api.github.com/repos/acme/app', () => json(404, {}), 'GITHUB_DEVELOPMENT', 'GITHUB_REPOSITORY_INACCESSIBLE'],
    ['GET https://api.github.com/repos/acme/app', () => json(200, { id: 9, full_name: 'other/app', default_branch: 'main' }), 'GITHUB_DEVELOPMENT', 'GITHUB_REPOSITORY_MISMATCH'],
    ['GET https://api.github.com/repos/acme/app', () => new Response('', { status: 301, headers: { location: 'https://evil.example' } }), 'GITHUB_DEVELOPMENT', 'GITHUB_REDIRECT_REFUSED'],
    ['GET https://api.github.com/repos/acme/app/pulls?state=open&per_page=1', () => json(403, {}), 'GITHUB_DEVELOPMENT', 'GITHUB_PERMISSION_MISSING'],
    ['GET https://api.github.com/repos/acme/verifiers/git/ref/heads/main', () => json(404, {}), 'GITHUB_AUTOMATION', 'GITHUB_REPOSITORY_EMPTY'],
    ['GET https://acme-team.atlassian.net/rest/api/3/myself', () => json(401, {}), 'JIRA', 'JIRA_CREDENTIALS_REJECTED'],
    ['GET https://acme-team.atlassian.net/rest/api/3/myself', () => json(403, {}), 'JIRA', 'JIRA_ACCESS_REFUSED'],
    ['GET https://acme-team.atlassian.net/rest/api/3/myself', () => json(200, { accountId: 'x', active: false }), 'JIRA', 'JIRA_ACCOUNT_INACTIVE'],
    ['GET https://acme-team.atlassian.net/rest/api/3/myself', () => new Response('', { status: 302, headers: { location: 'https://login.example' } }), 'JIRA', 'JIRA_REDIRECT_REFUSED'],
    ['GET https://acme-team.atlassian.net/rest/api/3/myself', () => json(429, {}), 'JIRA', 'JIRA_RATE_LIMITED'],
    ['GET https://acme-team.atlassian.net/rest/api/3/myself', () => new Response('x'.repeat(1024 * 1024 + 1), { status: 200 }), 'JIRA', 'JIRA_RESPONSE_TOO_LARGE'],
    ['GET https://acme-team.atlassian.net/rest/api/3/project/INC', () => json(200, { issueTypes: [{ name: 'Bug' }] }), 'JIRA', 'JIRA_ISSUE_TYPE_UNKNOWN'],
    ['GET https://acme-team.atlassian.net/rest/api/3/field', () => json(200, [{ id: 'priority' }]), 'JIRA', 'JIRA_FIELD_UNKNOWN'],
    ['POST https://eu.xray.cloud.getxray.app/api/v2/authenticate', () => json(401, { error: 'bad' }), 'XRAY', 'XRAY_CREDENTIALS_REJECTED'],
    ['POST https://eu.xray.cloud.getxray.app/api/v2/graphql', () => json(200, { errors: [{ message: 'no permission\n to project' }] }), 'XRAY', 'XRAY_QUERY_FAILED'],
    ['GET https://openrouter.ai/api/v1/key', () => json(401, { error: { code: 401 } }), 'OPENROUTER', 'OPENROUTER_KEY_REJECTED'],
    ['GET https://openrouter.ai/api/v1/key', () => json(200, { data: { limit: 5, limit_remaining: 0 } }), 'OPENROUTER', 'OPENROUTER_LIMIT_REACHED'],
    ['GET https://openrouter.ai/api/v1/key', () => { throw new DOMException('timed out', 'TimeoutError'); }, 'OPENROUTER', 'OPENROUTER_UNAVAILABLE'],
    ['GET https://openrouter.ai/api/v1/key', () => json(500, {}), 'OPENROUTER', 'OPENROUTER_UNAVAILABLE'],
  ];
  for (const [route, answer, kind, code] of cases) {
    const out = await checkIntegrations(integrationsInput(body()), { fetchFn: fakeNet({ [route]: answer }).fetchFn });
    const result = out.results.find(r => r.kind === kind);
    assert.equal(result.code, code, route);
    assert.equal(result.ok, false); assert.equal(out.ok, false);
    assert.deepEqual(leaks(JSON.stringify(out.results)), [], route);
    assert.doesNotMatch(result.message, /\n/);
  }
});

test('integrations / malformed input is refused before any request, naming the field and never echoing a secret', async () => {
  const net = fakeNet();
  const refused = (over, code) => assert.throws(() => integrationsInput(body(over)), e => {
    assert.equal(e.code, code, JSON.stringify(over).slice(0, 80));
    assert.deepEqual(leaks(e.message), []);
    return true;
  });
  // Jira: the one host an author types. Only https://<name>.atlassian.net.
  for (const siteUrl of ['http://acme.atlassian.net', 'https://acme.atlassian.net.evil.example', 'https://evil.example', 'https://user:pw@acme.atlassian.net',
    'https://acme.atlassian.net:8443', 'https://acme.atlassian.net/rest', 'https://127.0.0.1', 'https://-bad.atlassian.net', 'https://a_b.atlassian.net'])
    refused({ jira: { ...body().jira, siteUrl } }, 'INVALID_JIRA_SITE');
  assert.equal(jiraSite('HTTPS://Acme-Team.Atlassian.NET/'), 'https://acme-team.atlassian.net');
  refused({ development: { repositoryUrl: 'https://gitlab.com/acme/app', token: SECRETS.dev } }, 'INVALID_URL');
  refused({ development: { repositoryUrl: 'https://github.com/acme/app', token: 'not a token' } }, 'INVALID_GITHUB_TOKEN');
  refused({ development: { repositoryUrl: 'https://github.com/acme/app', token: SECRETS.dev, extra: 1 } }, 'UNKNOWN_FIELD');
  refused({ jira: { ...body().jira, projectKeys: ['vp'] } }, 'INVALID_FIELD');
  refused({ jira: { ...body().jira, projectKeys: ['VP', 'VP'] } }, 'INVALID_FIELD');
  refused({ jira: { ...body().jira, projectKeys: [] } }, 'INVALID_FIELD');
  refused({ jira: { ...body().jira, apiToken: 'has a space in it 12345' } }, 'INVALID_SECRET');
  refused({ jira: { ...body().jira, mapping: { acceptanceCriteriaField: 'customfield_x; DROP' } } }, 'INVALID_FIELD');
  refused({ jira: { ...body().jira, email: 'not-an-email' } }, 'INVALID_FIELD');
  refused({ xray: { ...body().xray, region: 'mars' } }, 'INVALID_FIELD');
  refused({ xray: { ...body().xray, clientSecret: 'x' } }, 'INVALID_SECRET');
  refused({ openrouter: { apiKey: 'sk-ant-wrongprovider000000', defaultModel: 'anthropic/claude' } }, 'INVALID_SECRET');
  refused({ openrouter: { apiKey: SECRETS.or, defaultModel: '../../etc' } }, 'INVALID_FIELD');
  refused({ slack: {} }, 'UNKNOWN_FIELD');
  assert.throws(() => integrationsInput({ development: body().development }), e => e.code === 'INTEGRATIONS_INCOMPLETE');
  // Xray is optional at registration (not every team has Xray Cloud); every other section is still required.
  const { xray: _xray, ...withoutXray } = body();
  assert.deepEqual(Object.keys(integrationsInput(withoutXray)), ['GITHUB_DEVELOPMENT', 'GITHUB_POLICIES', 'GITHUB_AUTOMATION', 'JIRA', 'OPENROUTER']);
  const { openrouter: _openrouter, ...withoutOpenRouter } = body();
  assert.throws(() => integrationsInput(withoutOpenRouter), e => e.code === 'INTEGRATIONS_INCOMPLETE' && /Xray Cloud is optional/.test(e.message) && !/Xray Cloud,/.test(e.message));
  // Sent at all, it is checked in full: half an Xray key is refused, never dropped.
  refused({ xray: { region: 'eu', clientId: SECRETS.xid, clientSecret: '' } }, 'INVALID_SECRET');
  assert.throws(() => integrationsInput({}, { partial: true }), e => e.code === 'INTEGRATIONS_INCOMPLETE');
  assert.equal(Object.keys(integrationsInput({ jira: body().jira }, { partial: true })).join(), 'JIRA');
  assert.equal(net.calls.length, 0);
});

test('integrations / an optional API description path on the development repository: checked on the default branch', async () => {
  const dev = apiSpecPath => ({ development: { ...body().development, apiSpecPath } });
  for (const bad of ['../openapi.yaml', 'a/../b.yaml', '/abs.yaml', 'docs/api.txt', 'a//b.yaml', 'a/./b.yaml', 'x'.repeat(301) + '.yaml', 7])
    assert.throws(() => integrationsInput(body(dev(bad))), e => e.code === 'INVALID_FIELD', String(bad));
  assert.throws(() => integrationsInput(body({ policies: { ...body().policies, apiSpecPath: 'openapi.yaml' } })), e => e.code === 'UNKNOWN_FIELD');
  assert.equal(integrationsInput(body(dev(''))).GITHUB_DEVELOPMENT.apiSpecPath, undefined);
  const route = `GET https://api.github.com/repos/acme/app/contents/docs/openapi.yaml?ref=${SHA}`;
  const found = await checkIntegrations(integrationsInput(body(dev('docs/openapi.yaml'))), { fetchFn: fakeNet({ [route]: () => json(200, { type: 'file', path: 'docs/openapi.yaml' }) }).fetchFn });
  assert.equal(found.ok, true);
  assert.equal(found.checked.GITHUB_DEVELOPMENT.config.apiSpecPath, 'docs/openapi.yaml');
  const missing = await checkIntegrations(integrationsInput(body(dev('docs/openapi.yaml'))), { fetchFn: fakeNet({ [route]: () => json(404, { message: 'Not Found' }) }).fetchFn });
  const result = missing.results.find(r => r.kind === 'GITHUB_DEVELOPMENT');
  assert.deepEqual([result.ok, result.code], [false, 'API_SPEC_NOT_FOUND']);
  const folder = await checkIntegrations(integrationsInput(body(dev('docs/openapi.yaml'))), { fetchFn: fakeNet({ [route]: () => json(200, [{ type: 'file' }]) }).fetchFn });
  assert.equal(folder.results.find(r => r.kind === 'GITHUB_DEVELOPMENT').code, 'API_SPEC_NOT_FOUND');
});

test('integrations / an uploaded or pasted API description: checked locally, kept for indexing, never shown back', async () => {
  const SPEC = 'openapi: 3.0.3\ninfo:\n  title: VendorPay API\n  version: 1.0.0\npaths:\n  /payments:\n    post:\n      summary: Create a payment\n';
  const dev = (extra) => ({ development: { ...body().development, ...extra } });
  const upload = { source: 'UPLOAD', name: 'openapi.yaml', text: SPEC };
  assert.equal(apiSpecVersion(SPEC), 'OpenAPI 3.0.3');
  assert.equal(apiSpecVersion('{"swagger":"2.0","paths":{}}'), 'Swagger 2.0');
  assert.equal(apiSpecBlobSha(''), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'); // git's empty blob

  const refused = (extra, code, why) => assert.throws(() => integrationsInput(body(dev(extra))), e => {
    assert.equal(e.code, code, why);
    assert.deepEqual(leaks(e.message), []);
    return true;
  });
  refused({ apiSpecPath: 'docs/openapi.yaml', apiSpec: upload }, 'INVALID_FIELD', 'path and document together');
  refused({ apiSpec: { ...upload, source: 'URL' } }, 'INVALID_FIELD', 'unknown source');
  refused({ apiSpec: { ...upload, name: 'notes.txt' } }, 'INVALID_FIELD', 'wrong extension');
  refused({ apiSpec: { ...upload, name: '../openapi.yaml' } }, 'INVALID_FIELD', 'a path, not a file name');
  refused({ apiSpec: { source: 'UPLOAD', text: SPEC } }, 'INVALID_FIELD', 'upload without a name');
  refused({ apiSpec: { source: 'TEXT', name: 'openapi.yaml', text: SPEC } }, 'INVALID_FIELD', 'pasted text with a name');
  refused({ apiSpec: { ...upload, extra: 1 } }, 'UNKNOWN_FIELD', 'extra field');
  refused({ apiSpec: { ...upload, text: '   \n' } }, 'INVALID_FIELD', 'empty');
  refused({ apiSpec: { ...upload, text: 'openapi: 3.0.0\n' + 'x'.repeat(512 * 1024) } }, 'API_SPEC_TOO_LARGE', 'over 512 KB');
  refused({ apiSpec: { ...upload, text: 'openapi: 3.0.0\n' + '"'.repeat(400 * 1024) } }, 'API_SPEC_TOO_LARGE', 'escapes beyond the body limit');
  refused({ apiSpec: { ...upload, text: 'openapi: 3.0.0\n\0' } }, 'INVALID_FIELD', 'NUL byte');
  refused({ apiSpec: { ...upload, text: 'openapi: 3.0.0\n�' } }, 'INVALID_FIELD', 'not UTF-8');
  refused({ apiSpec: { ...upload, text: 'title: not an API\n' } }, 'API_SPEC_NOT_OPENAPI', 'no openapi: key');
  assert.throws(() => integrationsInput(body({ policies: { ...body().policies, apiSpec: upload } })), e => e.code === 'UNKNOWN_FIELD');

  for (const apiSpec of [upload, { source: 'TEXT', text: SPEC }]) {
    const net = fakeNet();
    const out = await checkIntegrations(integrationsInput(body(dev({ apiSpec }))), { fetchFn: net.fetchFn });
    assert.equal(out.ok, true, apiSpec.source);
    // No request for the document: only the repository and pull-request checks every development repository gets.
    assert.deepEqual(net.calls.filter(c => c.url.startsWith('https://api.github.com/repos/acme/app')).map(c => new URL(c.url).pathname),
      ['/repos/acme/app', '/repos/acme/app/git/ref/heads/main', '/repos/acme/app/pulls']);
    const stored = out.checked.GITHUB_DEVELOPMENT.config.apiSpec;
    assert.deepEqual(stored, { source: apiSpec.source, name: apiSpec.source === 'UPLOAD' ? 'openapi.yaml' : null, version: 'OpenAPI 3.0.3',
      bytes: Buffer.byteLength(SPEC), blobSha: apiSpecBlobSha(SPEC), text: SPEC });
    const shown = out.results.find(r => r.kind === 'GITHUB_DEVELOPMENT').details;
    assert.equal(shown.apiSpec.text, undefined);
    assert.equal(JSON.stringify(out.results).includes('Create a payment'), false);
    assert.equal(JSON.stringify(publicDetails('GITHUB_DEVELOPMENT', out.checked.GITHUB_DEVELOPMENT.config)).includes('Create a payment'), false);
  }
});
