/**
 * Verification of a frozen set, step 1 (spec/verification-workflow/SPEC-policy-mapping.md, Task 3): starting round 1 and
 * reading the rounds. The tenant and the person come from the session only; the cross-tenant negative is in
 * evaluation-http.test.mjs, with the real entry point and two tenants.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inReview } from './evaluation-agents-fixture.mjs';
import { AGENTS, author, author2 } from './evaluation-http-fixture.mjs';
import { SECRETS, json, leaks } from './evaluation-fakes.mjs';
import { openEvaluationService } from '../server/evaluation/service.mjs';

const POLICIES_COMMIT = 'e408884988ad27d6e0776700c4e268d4bf86ad9d';
const key = () => randomUUID().replaceAll('-', '');

/**
 * A frozen set of one accepted obligation (or rejected), after an evaluation whose policy index read POLICIES_COMMIT (or
 * recorded no commit), with a stand-in agents service that records every verification request.
 */
async function frozen(t, { policyRun = 'DONE', decision = 'ACCEPT' } = {}) {
  const h = await inReview(t);
  let [o] = (await h.view()).body.obligations;
  await h.act(o, { action: 'SUBMIT', version: o.version }, h.session);
  [o] = (await h.view()).body.obligations;
  if (policyRun) {
    const at = new Date().toISOString(), done = policyRun === 'DONE';
    await h.sql(`INSERT INTO index_runs (id, application_id, evaluation_id, trigger, target, status, to_version, failure_code, started_at, finished_at)
      VALUES ($1, $2, $3, 'EVALUATE', 'POLICY_GRAPH', $4, $5, $6, $7, $7)`, [randomUUID(), h.appId, h.evaluationId, policyRun, done ? POLICIES_COMMIT : null,
      done ? null : 'GRAPH_STORE_NOT_CONFIGURED', at]);
  }
  const decided = await h.act(o, { action: decision, version: o.version, rationale: 'Checked against VP-1 and FIN-001.', ...(decision === 'ACCEPT' ? { criticality: 'HIGH' } : {}) },
    h.sessions.authority);
  assert.equal(decided.status, 200, decided.text);
  [o] = (await h.view(h.sessions.authority)).body.obligations;
  const freeze = await h.call(`/api/evaluations/${h.evaluationId}/freeze`, { method: 'POST', session: h.sessions.authority,
    data: { rationale: 'All reviewed and decided.', expected: [{ id: o.id, version: o.version }] } });
  assert.equal(freeze.status, 201, freeze.text);
  const set = freeze.body;
  const requests = [];
  let answer = () => json(202, { accepted: true });
  h.setNet({ '*': (url, init) => {
    if (url.startsWith(AGENTS.url + '/v1/policy-mapping-rounds/')) { requests.push({ url, init, body: JSON.parse(init.body) }); return answer(); }
    return json(599, { message: 'unexpected ' + url });
  } });
  const path = `/api/frozen-sets/${set.id}/verification`;
  const start = (data, session = h.session, extra = {}) => h.call(path, { method: 'POST', session, data, ...extra });
  const read = (session = h.session) => h.call(path, { session });
  const rounds = () => h.sql('SELECT * FROM policy_mapping_rounds WHERE frozen_set_id = $1 ORDER BY round', [set.id]);
  return { ...h, o, set, path, start, read, rounds, requests, answerWith: f => { answer = f; } };
}
const input = (h, over = {}) => ({ requestKey: key(), digest: h.set.digest, aiConfirmed: true, ...over });

test('verification HTTP / an Author starts round 1 once: the same key is the same round, another key while it is open is refused', async t => {
  const h = await frozen(t);
  const first = input(h);
  const started = await h.start(first);
  assert.equal(started.status, 202, started.text);
  const { round } = started.body;
  assert.deepEqual([round.round, round.status, round.policiesRef, round.policiesCommit, round.policiesRepository, round.aiConfirmed, round.startedBy, round.model],
    [1, 'RUNNING', 'FROZEN_SET', POLICIES_COMMIT, 'acme/policies', true, 'author@example.test', null]);
  // The agents service was asked once, for this round, with the frozen obligation and its facts, the pinned commit and the keys.
  assert.equal(h.requests.length, 1);
  const [request] = h.requests;
  assert.equal(request.url, `${AGENTS.url}/v1/policy-mapping-rounds/${round.id}/run`);
  assert.equal(request.init.headers.Authorization, `Bearer ${AGENTS.token}`);
  assert.equal(request.init.redirect, 'manual');
  const { secrets, obligations, ...rest } = request.body;
  assert.deepEqual(rest, { tenant: 'test', applicationId: h.appId, frozenSetId: h.set.id, roundId: round.id, round: 1,
    policies: { repository: 'acme/policies', defaultBranch: 'main', ref: 'COMMIT', commit: POLICIES_COMMIT }, model: 'anthropic/claude-sonnet-4.5' });
  assert.deepEqual(secrets, { githubPolicies: SECRETS.pol, openrouterApiKey: SECRETS.or });
  assert.deepEqual(obligations.map(o => [o.id, o.version, o.statement, o.facts]), [[h.o.id, h.o.version, h.o.statement,
    [{ id: h.fact, statement: 'Approval needs another person.', step: 'agent.business_analyst' }]]]);
  // The Author's AI confirmation is recorded for this round, with the frozen set's model.
  const [stored] = await h.rounds();
  const [consent] = await h.sql('SELECT purpose, provider, model, confirmed_by FROM ai_processing_consents WHERE id = $1', [stored.ai_consent_id]);
  assert.deepEqual(consent, { purpose: 'AGENTS', provider: 'openrouter', model: 'anthropic/claude-sonnet-4.5', confirmed_by: 'author@example.test' });

  const again = await h.start(first);
  assert.deepEqual([again.status, again.body.replayed, again.body.round.id], [200, true, round.id]);
  assert.equal(h.requests.length, 1, 'the same key never asks the agents service again');
  assert.equal((await h.sql("SELECT count(*)::int AS n FROM ai_processing_consents WHERE purpose = 'AGENTS' AND id = $1", [stored.ai_consent_id]))[0].n, 1);
  const other = await h.start(input(h));
  assert.deepEqual([other.status, other.body.error], [409, 'ROUND_OPEN']);
  // Another Author on the application who sends the first Author's key is not given their round.
  await h.grant(author2, 'AUTHOR');
  const reused = await h.start(first, h.sessions.other);
  assert.deepEqual([reused.status, reused.body.error], [409, 'REQUEST_KEY_REUSED']);
  assert.equal(reused.text.includes(round.id), false);
  assert.equal((await h.rounds()).length, 1);
  assert.deepEqual(leaks(started.text + again.text + other.text), []);
});

test('verification HTTP / any role on the application reads every round; a person with no role does not, and an unknown set is not found', async t => {
  const h = await frozen(t);
  const before = await h.read();
  assert.equal(before.status, 200, before.text);
  assert.deepEqual([before.body.frozenSetId, before.body.digest, before.body.canStart, before.body.rounds, before.body.ai, before.body.agentsConfigured,
    before.body.policiesConfigured], [h.set.id, h.set.digest, true, [], { available: true, model: 'anthropic/claude-sonnet-4.5' }, true, true]);
  await h.start(input(h));
  for (const session of [h.session, h.sessions.authority, h.sessions.viewer]) {
    const seen = await h.read(session);
    assert.equal(seen.status, 200);
    assert.deepEqual(seen.body.rounds.map(r => [r.round, r.status, r.policies, r.proposals, r.decisions, r.items, r.suggestions]),
      [[1, 'RUNNING', [], [], [], [], []]]);
    assert.equal(seen.body.canStart, false);
    assert.deepEqual(leaks(seen.text), []);
  }
  assert.equal((await h.read(h.sessions.authority)).body.myRoles.includes('POLICY_AUTHORITY'), true);
  const outsider = await h.read(h.sessions.other);
  assert.equal(outsider.status, 403);
  assert.equal(outsider.text.includes(h.set.digest), false, 'a person with no role learns nothing about the set');
  const unknown = await h.call(`/api/frozen-sets/${randomUUID()}/verification`, { session: h.session });
  assert.deepEqual([unknown.status, unknown.body.error], [404, 'FROZEN_SET_NOT_FOUND']);
  assert.equal((await h.call('/api/frozen-sets/not-an-id/verification', { session: h.session })).status, 404, 'a malformed id is not found, as elsewhere');
});

test('verification HTTP / only an Author on the application can start; nobody else causes a round, a consent or a request', async t => {
  const h = await frozen(t);
  const consents = async () => (await h.sql("SELECT count(*)::int AS n FROM ai_processing_consents WHERE purpose = 'AGENTS'"))[0].n;
  const before = await consents();
  for (const [session, label] of [[h.sessions.authority, 'a Policy Authority'], [h.sessions.viewer, 'a Viewer'], [h.sessions.other, 'an Author with no role on it']]) {
    const refused = await h.start(input(h), session);
    assert.equal(refused.status, 403, label);
  }
  const anonymous = await h.call(h.path, { method: 'POST', data: input(h) });
  assert.equal(anonymous.status, 401);
  const forged = await h.start(input(h), h.session, { csrf: 'not-the-token' });
  assert.equal(forged.status, 403, 'a request without the session\'s CSRF token is refused');
  const elsewhere = await h.start(input(h), h.session, { from: 'https://evil.example' });
  assert.equal(elsewhere.status, 403, 'a request from another origin is refused');
  assert.deepEqual([(await h.rounds()).length, h.requests.length, await consents()], [0, 0, before]);
  // An archived application is read, not verified: restore it first.
  await h.workflow.archiveApplication(h.appId, { reason: 'Paused for the test.' }, author);
  const archived = await h.start(input(h));
  assert.deepEqual([archived.status, archived.body.error], [409, 'APPLICATION_ARCHIVED']);
  const read = await h.read();
  assert.deepEqual([read.status, read.body.canStart], [200, false]);
  assert.deepEqual([(await h.rounds()).length, h.requests.length, await consents()], [0, 0, before]);
});

test('verification HTTP / the start is bound to the exact set the page showed, and names nothing but what the session gives', async t => {
  const h = await frozen(t);
  const refused = async (data, status, error, label) => {
    const r = await h.start(data);
    assert.deepEqual([r.status, r.body.error], [status, error], label);
  };
  await refused(input(h, { digest: 'sha256:' + '0'.repeat(64) }), 409, 'SET_DIGEST_MISMATCH', 'another digest');
  await refused(input(h, { digest: 'abc' }), 400, 'INVALID_FIELD', 'not a digest');
  await refused(input(h, { requestKey: 'short' }), 400, 'INVALID_FIELD', 'a short key');
  await refused({ requestKey: key(), digest: h.set.digest }, 400, 'INVALID_FIELD', 'aiConfirmed is required');
  await refused(input(h, { aiConfirmed: 'yes' }), 400, 'INVALID_FIELD', 'aiConfirmed is a boolean');
  for (const extra of [{ setId: randomUUID() }, { applicationId: h.appId }, { tenant: 'beta' }, { startedBy: 'someone@example.test' }, { commit: '0'.repeat(40) }])
    await refused(input(h, extra), 400, 'UNKNOWN_FIELD', JSON.stringify(extra));
  // A stored set whose body no longer matches its digest is never verified.
  const forgedId = randomUUID(), digest = 'sha256:' + '1'.repeat(64);
  await h.sql(`INSERT INTO frozen_obligation_sets (id, evaluation_id, version, change_id, revision_id, head_sha, index_versions, body, digest, approved_by, rationale, approved_at)
    VALUES ($1, $2, 2, $3, $4, $5, '{}', $6, $7, 'authority@example.test', 'A body that was changed.', $8)`,
  [forgedId, h.evaluationId, h.set.changeId, h.set.revisionId, '1'.repeat(40), JSON.stringify({ ...h.set.body, rationale: 'changed' }), digest, new Date().toISOString()]);
  const forged = await h.call(`/api/frozen-sets/${forgedId}/verification`, { method: 'POST', session: h.session, data: input(h, { digest }) });
  assert.deepEqual([forged.status, forged.body.error], [409, 'SET_INTEGRITY_FAILED']);
  assert.deepEqual([(await h.sql('SELECT count(*)::int AS n FROM policy_mapping_rounds'))[0].n, h.requests.length], [0, 0]);
  // The round records the session's person, whatever else is true.
  const started = await h.start(input(h));
  assert.equal(started.body.round.startedBy, 'author@example.test');
});

test('verification HTTP / with no recorded policies commit, round 1 is created FAILED with POLICY_COMMIT_UNKNOWN and nothing is sent', async t => {
  const h = await frozen(t, { policyRun: 'SKIPPED' });
  const started = await h.start(input(h));
  assert.equal(started.status, 202, started.text);
  assert.deepEqual([started.body.round.status, started.body.round.failureCode, started.body.round.policiesCommit], ['FAILED', 'POLICY_COMMIT_UNKNOWN', null]);
  assert.match(started.body.round.failureMessage, /Check again/);
  assert.equal(h.requests.length, 0);
  const second = await h.start(input(h));
  assert.deepEqual([second.status, second.body.error], [409, 'VERIFICATION_STARTED'], 'Start makes round 1 only; Check again makes the next');
});

test('verification HTTP / an agents service that refuses or cannot be reached ends the round FAILED with the reason, asked once', async t => {
  const h = await frozen(t);
  h.answerWith(() => json(500, { error: 'INTERNAL <script>' }));
  const refused = await h.start(input(h));
  assert.equal(refused.status, 202);
  assert.deepEqual([refused.body.round.status, refused.body.round.failureCode], ['FAILED', 'AGENTS_UNAVAILABLE']);
  assert.match(refused.body.round.failureMessage, /did not start the verification round \(INTERNALscript\)/);
  assert.equal(h.requests.length, 1, 'never retried');
  assert.deepEqual(leaks(refused.text), []);

  const h2 = await frozen(t);
  h2.answerWith(() => { throw new TypeError('fetch failed'); });
  const unreachable = await h2.start(input(h2));
  assert.deepEqual([unreachable.body.round.status, unreachable.body.round.failureCode, unreachable.body.round.failureMessage],
    ['FAILED', 'AGENTS_UNAVAILABLE', 'The agents service could not be reached. Try again shortly.']);
  const [stored] = await h2.rounds();
  assert.deepEqual([stored.status, typeof stored.finished_at], ['FAILED', 'string']);
});

test('verification HTTP / without the AI confirmation no consent is recorded and no model or key is sent, even with a model configured', async t => {
  const h = await frozen(t);
  const consents = async () => (await h.sql("SELECT count(*)::int AS n FROM ai_processing_consents WHERE purpose = 'AGENTS'"))[0].n;
  const before = await consents();
  assert.equal((await h.read()).body.ai.available, true, 'the model is there, and still not used without the tick');
  const byHand = await h.start(input(h, { aiConfirmed: false }));
  assert.equal(byHand.status, 202, byHand.text);
  assert.deepEqual([byHand.body.round.aiConfirmed, (await h.rounds())[0].ai_consent_id, await consents()], [false, null, before]);
  const [request] = h.requests;
  assert.equal(request.body.model, null);
  assert.deepEqual(Object.keys(request.body.secrets), ['githubPolicies']);
  assert.equal(JSON.stringify(request.body).includes(SECRETS.or), false);
});

test('verification HTTP / with the AI confirmation but no model configured, the start is refused; without it the round still runs', async t => {
  const h = await frozen(t);
  await h.sql("DELETE FROM application_integrations WHERE application_id = $1 AND kind = 'OPENROUTER'", [h.appId]);
  const refused = await h.start(input(h));
  assert.deepEqual([refused.status, refused.body.error], [409, 'OPENROUTER_NOT_CONFIGURED']);
  assert.deepEqual([(await h.read()).body.ai, (await h.rounds()).length, h.requests.length], [{ available: false, model: 'anthropic/claude-sonnet-4.5' }, 0, 0]);
  const byHand = await h.start(input(h, { aiConfirmed: false }));
  assert.equal(byHand.status, 202, byHand.text);
  assert.equal(h.requests[0].body.model, null);
});

test('verification HTTP / a set with nothing accepted, or an application with no policies repository, is refused before anything is written', async t => {
  const rejected = await frozen(t, { decision: 'REJECT' });
  const none = await rejected.start(input(rejected));
  assert.deepEqual([none.status, none.body.error], [409, 'NOTHING_TO_VERIFY']);
  const h = await frozen(t);
  await h.sql("DELETE FROM application_integrations WHERE application_id = $1 AND kind = 'GITHUB_POLICIES'", [h.appId]);
  const unconfigured = await h.start(input(h));
  assert.deepEqual([unconfigured.status, unconfigured.body.error], [409, 'POLICIES_NOT_CONFIGURED']);
  assert.equal((await h.read()).body.policiesConfigured, false);
  assert.deepEqual([(await rejected.rounds()).length, (await h.rounds()).length, rejected.requests.length + h.requests.length], [0, 0, 0]);
});

test('verification HTTP / two starts at once make one round: the database lets one through', async t => {
  const h = await frozen(t);
  const results = await Promise.all([h.start(input(h)), h.start(input(h))]);
  assert.deepEqual(results.map(r => r.status).sort(), [202, 409], results.map(r => r.text).join(' | '));
  assert.equal(results.find(r => r.status === 409).body.error, 'ROUND_OPEN');
  assert.deepEqual([(await h.rounds()).length, h.requests.length], [1, 1]);
  // A double click: the same key twice at once is the same round, and the agents service is asked once.
  const h2 = await frozen(t);
  const same = input(h2);
  const twins = await Promise.all([h2.start(same), h2.start(same)]);
  assert.deepEqual(twins.map(r => r.status).sort(), [200, 202], twins.map(r => r.text).join(' | '));
  assert.equal(twins[0].body.round.id, twins[1].body.round.id);
  assert.equal(twins.find(r => r.status === 200).body.replayed, true);
  assert.deepEqual([(await h2.rounds()).length, h2.requests.length], [1, 1]);
});

/**
 * Another connection inserts round 1 and holds its transaction open, so a start that read "no round yet" waits on the
 * unique index; once that commits, the start's insert fails with 23505 and is answered from the round that won.
 */
async function raced(t, h, requestKey) {
  const other = new pg.Client({ connectionString: h.database.connectionString });
  await other.connect();
  t.after(() => other.end().catch(() => {}));
  await other.query('BEGIN');
  await other.query(`SET LOCAL search_path = ${h.database.schema}`);
  const won = randomUUID();
  await other.query(`INSERT INTO policy_mapping_rounds (id, frozen_set_id, frozen_set_digest, round, policies_repository, policies_ref, policies_commit, status,
    request_key, started_by, started_at) VALUES ($1, $2, $3, 1, 'acme/policies', 'FROZEN_SET', $4, 'RUNNING', 'heldroundkey1', 'author@example.test', $5)`,
  [won, h.set.id, h.set.digest, POLICIES_COMMIT, new Date().toISOString()]);
  const pending = h.start(input(h, { requestKey }));
  for (let i = 0; ; i++) {
    const [{ n }] = await h.sql("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    if (n > 0) break;
    assert.ok(i < 200, 'the start never waited on the held round');
    await new Promise(r => setTimeout(r, 25));
  }
  await other.query('COMMIT');
  return { won, result: await pending };
}

test('verification HTTP / a start that loses the race to another key is refused ROUND_OPEN; its consent is rolled back and nothing is sent', async t => {
  const h = await frozen(t);
  const consents = async () => (await h.sql("SELECT count(*)::int AS n FROM ai_processing_consents WHERE purpose = 'AGENTS'"))[0].n;
  const before = await consents();
  const { won, result } = await raced(t, h, key());
  assert.deepEqual([result.status, result.body.error], [409, 'ROUND_OPEN'], result.text);
  assert.deepEqual([(await h.rounds()).map(r => r.id), h.requests.length, await consents()], [[won], 0, before]);
});

test('verification HTTP / a start that loses the race to its own key is the round that won, replayed', async t => {
  const h = await frozen(t);
  const { won, result } = await raced(t, h, 'heldroundkey1');
  assert.deepEqual([result.status, result.body.replayed, result.body.round.id], [200, true, won], result.text);
  assert.deepEqual([(await h.rounds()).length, h.requests.length], [1, 0]);
});

test('verification HTTP / a deployment with no agents service refuses with 503 and writes nothing', async t => {
  const h = await frozen(t);
  const service = await openEvaluationService({ database: h.database, secretEnv: { QIVVERA_CREDENTIAL_KEY: h.credentialKey } });
  t.after(() => service.close());
  await assert.rejects(service.startVerification(h.set.id, input(h), author), e => e.code === 'AGENTS_NOT_CONFIGURED' && e.status === 503);
  assert.equal((await service.verification(h.set.id, author)).agentsConfigured, false);
  assert.deepEqual([(await h.rounds()).length, (await h.sql("SELECT count(*)::int AS n FROM ai_processing_consents WHERE purpose = 'AGENTS' AND confirmed_at > $1",
    [h.set.approvedAt]))[0].n], [0, 0]);
});
