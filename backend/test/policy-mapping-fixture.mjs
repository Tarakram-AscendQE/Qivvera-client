/**
 * Shared setup for the verification HTTP tests (spec/verification-workflow/SPEC-policy-mapping.md): a frozen set of one
 * accepted obligation, a stand-in agents service that records every verification request, and the agents service's two
 * internal calls for a round (save, fail) as it makes them: no session, no Origin, the service token only.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inReview } from './evaluation-agents-fixture.mjs';
import { AGENTS } from './evaluation-http-fixture.mjs';
import { json } from './evaluation-fakes.mjs';

export const POLICIES_COMMIT = 'e408884988ad27d6e0776700c4e268d4bf86ad9d';
export const MODEL = 'anthropic/claude-sonnet-4.5';
export const key = () => randomUUID().replaceAll('-', '');

/**
 * A frozen set of one accepted obligation (or rejected), after an evaluation whose policy index read POLICIES_COMMIT (or
 * recorded no commit), with a stand-in agents service that records every verification request. `extra` adds accepted
 * obligations beside the first, by title; `h.o` is the first and `h.others` are the added ones, in the order given.
 */
export async function frozen(t, { policyRun = 'DONE', decision = 'ACCEPT', extra = [], service } = {}) {
  const h = await inReview(t, { extra, service });
  for (const item of (await h.view()).body.obligations) await h.act(item, { action: 'SUBMIT', version: item.version }, h.session);
  if (policyRun) {
    const at = new Date().toISOString(), done = policyRun === 'DONE';
    await h.sql(`INSERT INTO index_runs (id, application_id, evaluation_id, trigger, target, status, to_version, failure_code, started_at, finished_at)
      VALUES ($1, $2, $3, 'EVALUATE', 'POLICY_GRAPH', $4, $5, $6, $7, $7)`, [randomUUID(), h.appId, h.evaluationId, policyRun, done ? POLICIES_COMMIT : null,
      done ? null : 'GRAPH_STORE_NOT_CONFIGURED', at]);
  }
  for (const item of (await h.view()).body.obligations) {
    const decided = await h.act(item, { action: decision, version: item.version, rationale: 'Checked against VP-1 and FIN-001.', ...(decision === 'ACCEPT' ? { criticality: 'HIGH' } : {}) },
      h.sessions.authority);
    assert.equal(decided.status, 200, decided.text);
  }
  const all = (await h.view(h.sessions.authority)).body.obligations;
  const byTitle = title => all.find(x => x.title === title);
  const o = byTitle('Self-approval refused'), others = extra.map(byTitle);
  const freeze = await h.call(`/api/evaluations/${h.evaluationId}/freeze`, { method: 'POST', session: h.sessions.authority,
    data: { rationale: 'All reviewed and decided.', expected: all.map(x => ({ id: x.id, version: x.version })) } });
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
  return { ...h, o, others, set, path, start, read, rounds, requests, answerWith: f => { answer = f; } };
}
export const input = (h, over = {}) => ({ requestKey: key(), digest: h.set.digest, aiConfirmed: true, ...over });

/** One of the agents service's internal calls for a round, as it makes it. */
export async function internal(h, roundId, action, data, { token = AGENTS.token, cookie } = {}) {
  const response = await fetch(`${h.base}/internal/policy-mapping-rounds/${roundId}/${action}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(data) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, text };
}

/** Round 1 started and RUNNING (with or without the AI confirmation), with save and fail bound to it. */
export async function running(t, { aiConfirmed = true, extra = [], service } = {}) {
  const h = await frozen(t, { extra, service });
  const started = await h.start(input(h, { aiConfirmed }));
  assert.equal(started.status, 202, started.text);
  const roundId = started.body.round.id;
  return { ...h, roundId, save: (data, options) => internal(h, roundId, 'save', data, options), fail: (data, options) => internal(h, roundId, 'fail', data, options) };
}

/** The policies repository at POLICIES_COMMIT, as the reader pins it: P1, P2, P3. */
export const PINNED = [
  { policyId: 'FIN-001', policyTitle: 'Bank account changes', policyObligationId: 'FIN-001.1', statement: 'The person who requested a bank account change cannot approve it.',
    file: 'policies/finance/fin-001.yaml', blobSha: '1a'.repeat(20) },
  { policyId: 'FIN-001', policyTitle: 'Bank account changes', policyObligationId: 'FIN-001.2', statement: 'Every approval of a bank account change records the approver and the time.',
    file: 'policies/finance/fin-001.yaml', blobSha: '1a'.repeat(20) },
  { policyId: 'SEC-004', policyTitle: 'Approval links', policyObligationId: 'SEC-004.1', statement: 'An approval link stops working 24 hours after it is sent.',
    file: 'policies/security/sec-004.yaml', blobSha: '2b'.repeat(20) },
].map((p, i) => ({ label: `P${i + 1}`, ...p, commitSha: POLICIES_COMMIT }));

/** A save for round 1 of `h`: the pinned list, and one link from the accepted obligation to P1 (unless `over` says otherwise). */
export const saved = (h, over = {}) => ({ tenant: 'test', commit: POLICIES_COMMIT, model: MODEL, note: null, policies: PINNED,
  proposals: [{ obligationId: h.o.id, obligationVersion: h.o.version, policyLabel: 'P1', quote: 'who requested a bank account change cannot approve it',
    reason: 'The obligation refuses self-approval of a bank-account change; FIN-001.1 says exactly that.' }],
  suggestions: [], ...over });

/** A suggested policy for the accepted obligation, citing its fact. */
export const suggestion = (h, over = {}) => ({ obligationId: h.o.id, label: 'SUGGESTED-1', title: 'Second approver for bank account changes',
  rule: 'A bank account change is approved by a person other than its requester.', shownSeverity: 'high',
  reasons: [{ text: 'The change adds an approval step that nothing in the policies covers.', factIds: [h.fact] }],
  yamlText: '# SUGGESTED-1: replace this id with the next free policy id before adding the file.\nid: SUGGESTED-1\ntitle: Second approver for bank account changes\n', ...over });
