/**
 * Shared setup for the agents-workflow HTTP tests (obligation workflow, T26-T31): a registered application, a captured
 * change and an evaluation of PR #6, with a stand-in agents service on the fake internet; and what the agents service
 * would have written by the time it publishes.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { fixture, author, author2, authority, viewer, registration, AGENTS } from './evaluation-http-fixture.mjs';
import { json } from './evaluation-fakes.mjs';

export const H1 = '1'.repeat(40), BASE = 'b'.repeat(40);

export async function ready(t, options = { agents: true }) {
  const h = await fixture(t, options), session = await h.login(author);
  const runs = [];
  const pull = { number: 6, state: 'open', merged: false, draft: false, title: 'Approval', user: { login: 'dev' }, head: { sha: H1, ref: 'f' }, base: { sha: BASE, ref: 'main', repo: { id: 1, full_name: 'acme/app' } } };
  h.setNet({ '*': (url, init) => {
    if (url.startsWith(AGENTS.url + '/v1/evaluations/')) { runs.push({ url, init, body: JSON.parse(init.body) }); return json(202, { accepted: true }); }
    if (url.startsWith(AGENTS.url + '/v1/applications/')) return json(202, { accepted: true });
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/repos/acme/app/pulls/6') return json(200, pull);
    if (pathname === '/repos/acme/app/pulls' && searchParams.get('state') === 'open') return json(200, [pull]);
    return json(599, { message: 'unexpected ' + url });
  } });
  const app = await h.call('/api/registrations', { method: 'POST', session, data: registration() });
  assert.equal(app.status, 201, app.text);
  const appId = app.body.application.id;
  const change = await h.call(`/api/applications/${appId}/changes`, { method: 'POST', session, data: { form: { title: 'Bank-account approval', changeType: 'FEATURE',
    acceptanceCriteria: ['The requester cannot approve'] } } });
  assert.equal(change.status, 201, change.text);
  const evaluation = await h.call(`/api/changes/${change.body.change.id}/evaluations`, { method: 'POST', session,
    data: { pullNumber: 6, expectedHeadSha: H1, aiConfirmed: true, requestKey: randomUUID().replaceAll('-', '') } });
  assert.equal(evaluation.status, 201, evaluation.text);
  await new Promise(r => setTimeout(r, 50)); // the best-effort run request after Evaluate
  /** The internal route as the agents service calls it: no session, no Origin, the service token only. */
  const publish = async (data = { tenant: 'test' }, token = AGENTS.token, id = evaluation.body.id) => {
    const response = await fetch(`${h.base}/internal/evaluations/${id}/publish`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(data) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, text };
  };
  return { ...h, session, appId, evaluationId: evaluation.body.id, changeId: change.body.change.id, runs, publish };
}

/** What the agents service would have written by the time it publishes: one fact, two candidates (one dropped). */
export async function proposed(h, { covers = [], extra = [] } = {}) {
  const at = new Date().toISOString(), evidence = randomUUID(), fact = randomUUID();
  await h.sql("UPDATE evaluations SET status = 'ANALYSING', updated_at = $1 WHERE id = $2", [at, h.evaluationId]);
  await h.sql(`INSERT INTO evidence_items (id, evaluation_id, label, kind, external_ref, source_version, title, content, content_digest, first_seen_at)
    VALUES ($1, $2, 'E1', 'JIRA_ISSUE', 'VP-1', 'live', 'VP-1', 'The requester cannot approve.', $3, $4)`, [evidence, h.evaluationId, 'd'.repeat(64), at]);
  await h.sql("INSERT INTO facts VALUES ($1, $2, 'agent.business_analyst', 'Approval needs another person.', 'REQUIREMENT', 0.9, $3)", [fact, h.evaluationId, at]);
  await h.sql('INSERT INTO fact_citations VALUES ($1, $2, $3)', [fact, evidence, 'The requester cannot approve.']);
  const candidate = (title, status, reason, names = []) => h.sql(`INSERT INTO obligation_candidates (id, evaluation_id, title, statement, category, suggested_severity, verification_intent,
    acceptance_criteria, affected_components, fact_ids, confidence, status, drop_reason, created_at, covers) VALUES ($1, $2, $3, $4, 'SECURITY', 'CRITICAL', 'Approve as the requester.',
    $5, $6, $7, 0.8, $8, $9, $10, $11)`, [randomUUID(), h.evaluationId, title, `${title}: the requester of a bank-account change cannot approve it.`, ['Refused'], ['Payments'], [fact], status, reason, at, names]);
  await candidate('Self-approval refused', 'PROPOSED', null, covers);
  for (const title of extra) await candidate(title, 'PROPOSED', null);
  await candidate('Duplicate', 'DROPPED', 'Duplicate of C1.');
  return { fact };
}

/** One speculated idea as the agents service posts it: the idea, why it was raised, and the Critic's verdict on it (KEEP unless `over` says otherwise). */
export const idea = (factId, title, over = {}) => ({
  title, statement: `${title}: an approval link stops working after 24 hours.`, category: 'SECURITY', suggestedSeverity: 'LOW',
  verificationIntent: 'Open an approval link after 25 hours; expect a refusal.', acceptanceCriteria: ['The link is refused after 24 hours'],
  affectedComponents: ['Payments'], affectedApis: [], reasoning: 'Changes that add approval links usually need a lifetime for them.',
  toConfirm: 'A policy that sets how long an approval link lives.', basisFactIds: [factId], verdict: 'KEEP',
  criticReason: 'Plausible here: the change adds links, and nothing says how long they last.', criticConcern: 'The 24 hours is a guess.',
  criticChecked: 'Searched the policies and tickets for link lifetimes and found none.', ...over });

/** The agents service's speculation save, as it calls the internal route (service token only). */
export async function saveSpeculations(h, speculations, { notKept = [], token = AGENTS.token, id = h.evaluationId, extra = {} } = {}) {
  const response = await fetch(`${h.base}/internal/evaluations/${id}/speculations`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ tenant: 'test', speculations, notKept, ...extra }) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, text };
}

/** Published and ready for review: the authority holds POLICY_AUTHORITY on the application, the viewer VIEWER. */
/**
 * `speculations(fact)` (optional) is what the agents saved through the real route before publishing; `steps` (optional) are speculation step
 * rows as [step_key, status, failure_code] the agents recorded, for the states where nothing was saved (failed, switched off).
 */
export async function inReview(t, { speculations, steps = [], stepOutputs = {}, covers = [], extra = [], service } = {}) {
  const h = await ready(t, { agents: true, service });
  const { fact } = await proposed(h, { covers, extra });
  const at = new Date().toISOString();
  for (const [key, status, code] of steps)
    await h.sql(`INSERT INTO evaluation_steps (evaluation_id, step_key, attempt, status, failure_code, started_at, finished_at) VALUES ($1, $2, 1, $3, $4, $5, $5)`,
      [h.evaluationId, key, status, code, at]);
  // Finished steps with the answer they saved, as the agents service would have left them (for the change-coverage figure).
  for (const [key, output] of Object.entries(stepOutputs))
    await h.sql(`INSERT INTO evaluation_steps (evaluation_id, step_key, attempt, status, output, started_at, finished_at) VALUES ($1, $2, 1, 'DONE', $3, $4, $4)`,
      [h.evaluationId, key, JSON.stringify(output), at]);
  if (speculations) { const saved = await saveSpeculations(h, speculations(fact)); assert.equal(saved.status, 201, saved.text); }
  assert.equal((await h.publish()).status, 200);
  const grant = async (account, role) => {
    const [row] = await h.sql('SELECT id FROM workspace_users WHERE email = $1', [account.email]);
    await h.sql("INSERT INTO application_roles VALUES ($1, $2, $3, 'operator@example.test', $4)", [h.appId, row.id, role, new Date().toISOString()]);
  };
  await grant(authority, 'POLICY_AUTHORITY');
  await grant(viewer, 'VIEWER');
  const sessions = { author: h.session, authority: await h.login(authority), viewer: await h.login(viewer), other: await h.login(author2) };
  const view = (s = sessions.author) => h.call(`/api/evaluations/${h.evaluationId}/review`, { session: s });
  const act = (obligation, data, s) => h.call(`/api/evaluations/${h.evaluationId}/obligations/${obligation.id}/review`, { method: 'POST', session: s, data });
  const notes = async s => (await h.call('/api/notifications', { session: s })).body;
  return { ...h, sessions, view, act, notes, grant, fact };
}

/**
 * The tenant's read-only login for agent queries (P-29, P-32), as an operator sets it up: a login role with
 * agents-permissions.sql applied for tenant_test, and the store binding VECTOR holding its password encrypted for this
 * tenant (as `npm run stores -- bind-vector` does). Roles are cluster-wide, so they are dropped after the test.
 */
export async function readerLogin(t, h) {
  const suffix = randomBytes(6).toString('hex'), password = randomBytes(18).toString('hex');
  const reader = `qivvera_rag_reader_${suffix}`;
  const owner = new pg.Client({ connectionString: h.database.connectionString });
  await owner.connect();
  t.after(async () => {
    await owner.query(`DROP OWNED BY ${reader}`).catch(() => {});
    await owner.query(`DROP ROLE IF EXISTS ${reader}`).catch(() => {});
    await owner.end();
  });
  await owner.query(`CREATE ROLE ${reader} LOGIN PASSWORD '${password}'`);
  await owner.query('BEGIN');
  await owner.query(`SET LOCAL search_path = ${h.database.schema}`);
  await owner.query(`GRANT USAGE ON SCHEMA ${h.database.schema} TO ${reader}`);
  await owner.query(readFileSync(new URL('../server/evaluation/agents-permissions.sql', import.meta.url), 'utf8')
    .replaceAll('qivvera_rag_reader', reader));
  await owner.query('COMMIT');
  const sealed = h.sealer.seal(password, 'tenant:test', 'STORE_VECTOR');
  await h.sql(`INSERT INTO store_bindings (id, scope, application_id, kind, provider, config, secret_ciphertext, key_id, created_by, created_at)
    VALUES ($1, 'TENANT', NULL, 'VECTOR', 'pgvector', $2, $3, $4, 'operator@example.test', $5)`,
  [randomUUID(), JSON.stringify({ role: reader }), sealed.ciphertext, sealed.keyId, new Date().toISOString()]);
  return { reader, password, owner: new URL(h.database.connectionString).username };
}
