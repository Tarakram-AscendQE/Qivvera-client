/**
 * The agents workflow from the backend's side (obligation workflow, T26): Evaluate starts the run on the agents
 * service, and the agents service publishes back through the internal route. The agents service is a stand-in on
 * the fake internet; the cross-tenant negative is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, author, authority, registration, AGENTS } from './evaluation-http-fixture.mjs';
import { SECRETS, json } from './evaluation-fakes.mjs';
import { ready, proposed, H1, BASE } from './evaluation-agents-fixture.mjs';

test('agents HTTP / Evaluate starts the run with the confirmed model and this request\'s secrets only', async t => {
  const h = await ready(t);
  assert.equal(h.runs.length, 1);
  const { url, init, body } = h.runs[0];
  assert.equal(url, `${AGENTS.url}/v1/evaluations/${h.evaluationId}/run`);
  assert.deepEqual([init.redirect, init.headers.Authorization], ['manual', `Bearer ${AGENTS.token}`]);
  assert.deepEqual([body.tenant, body.applicationId, body.pullNumber, body.headSha, body.model], ['test', h.appId, 6, H1, 'anthropic/claude-sonnet-4.5']);
  assert.deepEqual(body.change, { title: 'Bank-account approval', intent: '', acceptanceCriteria: ['The requester cannot approve'], components: [] });
  assert.deepEqual(Object.keys(body.secrets).sort(), ['githubDevelopment', 'githubPolicies', 'jiraApiToken', 'openrouterApiKey', 'xrayClientSecret']);
  assert.equal(body.secrets.openrouterApiKey, SECRETS.or);
  assert.equal(body.trigger, undefined);
  // The tenant's read-only login stays in the backend, which runs the agents' queries itself (P-32).
  assert.equal(body.queryDb, false); assert.equal(body.vectorStore, undefined);
});

test('agents HTTP / publish: proposed candidates become DRAFT obligations once, by today\'s rules, and the author cannot approve them', async t => {
  const h = await ready(t);
  const { fact } = await proposed(h);
  for (const [token, status] of [[null, 401], ['wrong-token', 401], [AGENTS.token + 'x', 401]]) assert.equal((await h.publish(undefined, token)).status, status);
  assert.deepEqual([(await h.publish({ tenant: 'beta' })).status, (await h.publish({ tenant: 'beta' })).body.error], [409, 'TENANT_MISMATCH']);
  assert.equal((await h.publish({ tenant: 'test', extra: 1 })).body.error, 'UNKNOWN_FIELD');
  assert.equal((await h.publish(undefined, AGENTS.token, randomUUID())).status, 404);
  const [first, second] = await Promise.all([h.publish(), h.publish()]);   // twice at once: one set of obligations
  assert.deepEqual([first.status, second.status], [200, 200], first.text + second.text);
  assert.deepEqual([first.body.published + second.body.published, first.body.status], [1, 'AWAITING_REVIEW']);
  assert.deepEqual((await h.publish()).body, { published: 0, skipped: 1, status: 'AWAITING_REVIEW' });
  const obligations = await h.sql(`SELECT o.id, o.statement, o.criticality, o.source_reference, w.source_version, w.review_state, w.proposed_by, w.revision_id
    FROM obligations o JOIN obligation_workflow w ON w.obligation_id = o.id WHERE o.change_id = $1`, [h.changeId]);
  assert.equal(obligations.length, 1);
  const [o] = obligations;
  assert.deepEqual([o.criticality, o.review_state, o.proposed_by, o.source_reference, o.source_version],
    ['MEDIUM', 'DRAFT', author.email, `qivvera-evaluation:${h.evaluationId}`, H1], 'model severity (CRITICAL) never sets criticality');
  const [details] = await h.sql('SELECT origin, suggested_severity, title, acceptance_criteria FROM obligation_details WHERE obligation_id = $1', [o.id]);
  assert.deepEqual([details.origin, details.suggested_severity, details.title, details.acceptance_criteria], ['GENERATED', 'CRITICAL', 'Self-approval refused', ['Refused']]);
  assert.deepEqual((await h.sql('SELECT fact_id FROM obligation_facts WHERE obligation_id = $1', [o.id])).map(r => r.fact_id), [fact]);
  assert.deepEqual((await h.sql('SELECT title, status FROM obligation_candidates WHERE evaluation_id = $1 ORDER BY title', [h.evaluationId])).map(r => [r.title, r.status]),
    [['Duplicate', 'DROPPED'], ['Self-approval refused', 'PUBLISHED']]);
  const [evaluation] = await h.sql('SELECT status FROM evaluations WHERE id = $1', [h.evaluationId]);
  assert.equal(evaluation.status, 'AWAITING_REVIEW');
  assert.equal((await h.sql("SELECT count(*) AS n FROM evaluation_events WHERE evaluation_id = $1 AND kind = 'PUBLISHED'", [h.evaluationId]))[0].n, '1');
  // Independent review holds for generated drafts: the author who asked for the evaluation can submit but not accept.
  const submitted = await h.workflow.transitionObligation(o.id, { action: 'SUBMIT', version: 1, revisionId: o.revision_id, rationale: '' }, author);
  await assert.rejects(h.workflow.transitionObligation(o.id, { action: 'ACCEPT', version: submitted.version, revisionId: o.revision_id, rationale: 'Approving my own generated obligation.' },
    { ...author, roles: ['AUTHOR', 'POLICY_AUTHORITY'] }), e => e.code === 'INDEPENDENT_REVIEW_REQUIRED');
  const accepted = await h.workflow.transitionObligation(o.id, { action: 'ACCEPT', version: submitted.version, revisionId: o.revision_id, rationale: 'Checked against VP-1 and the policy.' }, authority);
  assert.equal(accepted.authority, 'AUTHORITATIVE', 'a different authorized person accepted it');
});

test('agents HTTP / publish refuses a cancelled or unfinished evaluation; without an agents service the route does not exist', async t => {
  const h = await ready(t);
  const queued = await h.publish();
  assert.deepEqual([queued.status, queued.body.error], [409, 'EVALUATION_NOT_ANALYSING']);
  await h.call(`/api/evaluations/${h.evaluationId}/cancel`, { method: 'POST', session: h.session, data: {} });
  assert.equal((await h.publish()).body.error, 'EVALUATION_FINAL');
  const none = await ready(t, { agents: false });
  assert.equal(none.runs.length, 0, 'no run is asked for without an agents service');
  // Not served at all: the request falls through to the browser routes, which refuse it (no Origin) before anything.
  assert.equal((await none.publish()).status, 403);
  assert.equal((await none.sql('SELECT count(*) AS n FROM obligation_details'))[0].n, '0');
});

test('agents HTTP / when the agents service cannot be reached after Evaluate, the evaluation says so instead of waiting', async t => {
  const h = await fixture(t, { agents: true }), session = await h.login(author);
  const pull = { number: 6, state: 'open', merged: false, draft: false, title: 'Approval', user: { login: 'dev' }, head: { sha: H1, ref: 'f' }, base: { sha: BASE, ref: 'main', repo: { id: 1, full_name: 'acme/app' } } };
  h.setNet({ '*': url => {
    if (url.startsWith(AGENTS.url + '/v1/evaluations/')) throw new TypeError('connect ECONNREFUSED');
    if (url.startsWith(AGENTS.url)) return json(202, { accepted: true });
    if (new URL(url).pathname === '/repos/acme/app/pulls/6') return json(200, pull);
    return json(599, {});
  } });
  const app = (await h.call('/api/registrations', { method: 'POST', session, data: registration() })).body.application;
  const change = (await h.call(`/api/applications/${app.id}/changes`, { method: 'POST', session, data: { form: { title: 'C', changeType: 'FEATURE' } } })).body.change;
  const evaluation = await h.call(`/api/changes/${change.id}/evaluations`, { method: 'POST', session, data: { pullNumber: 6, expectedHeadSha: H1, aiConfirmed: true, requestKey: randomUUID().replaceAll('-', '') } });
  assert.equal(evaluation.status, 201);
  await new Promise(r => setTimeout(r, 100));
  const read = (await h.call(`/api/evaluations/${evaluation.body.id}`, { session })).body;
  assert.deepEqual([read.status, read.failureCode], ['INTERRUPTED', 'RUN_NOT_STARTED']);
});
