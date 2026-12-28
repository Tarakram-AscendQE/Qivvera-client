/**
 * Shared setup for the coverage and plan HTTP tests: a frozen set whose policy check was submitted, with the coverage calls,
 * and what the agents service saves for a check. The first obligation is covered by one test unless a test says otherwise.
 */
import assert from 'node:assert/strict';
import { AGENTS } from './evaluation-http-fixture.mjs';
import { json } from './evaluation-fakes.mjs';
import { running, saved, key, MODEL } from './policy-mapping-fixture.mjs';

export const COMMIT = 'c'.repeat(40);

/** A frozen set whose policy check was submitted (PASSED, or STOPPED when the one link is removed), with the coverage calls. */
export async function submitted(t, { action = 'CONFIRM', before, service } = {}) {
  const h = await running(t, { service });
  assert.equal((await h.save(saved(h))).status, 200);
  const shown = (await h.read()).body.rounds[0];
  const done = await h.call(`/api/policy-mapping-rounds/${h.roundId}/submit`, { method: 'POST', session: h.session, data: {
    requestKey: key(), proposalsDigest: shown.proposalsDigest, decisions: shown.proposals.map(p => ({ proposalId: p.id, action })), added: [] } });
  assert.equal(done.status, 200, done.text);
  if (before) await before(h);
  const asked = [];
  h.setNet({ '*': (url, init) => {
    if (url.startsWith(AGENTS.url + '/v1/coverage-checks/')) { asked.push({ url, body: JSON.parse(init.body) }); return json(202, { accepted: true }); }
    return json(599, { message: 'unexpected ' + url });
  } });
  const path = `/api/frozen-sets/${h.set.id}/coverage`;
  const input = (over = {}) => ({ requestKey: key(), roundId: h.roundId, aiConfirmed: true, trial: action !== 'CONFIRM', ...over });
  const start = (data = input(), session = h.session) => h.call(path, { method: 'POST', session, data });
  const read = async (session = h.session) => (await h.call(path, { session })).body;
  const internal = async (checkId, what, data, token = AGENTS.token) => {
    const res = await fetch(`${h.base}/internal/coverage-checks/${checkId}/${what}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
    return { status: res.status, body: await res.json() };
  };
  return { ...h, asked, path, input, start, read, internal };
}

export const script = (over = {}) => ({ source: 'SCRIPT', path: 'tests/bank.spec.ts', title: 'requester cannot approve', startLine: 3, endLine: 9, modifier: '',
  candidate: ['Calls POST /api/x'], verdict: 'COVERS', quote: 'expect(res.status()).toBe(403)', reason: 'It refuses self-approval.', ...over });
export const item = (h, over = {}) => ({ obligationId: h.o.id, obligationVersion: h.o.version, scriptStatus: 'COVERED', scriptReason: '',
  caseStatus: 'NOT_CHECKED', caseReason: 'The Xray tests have not been indexed yet. Use Index now.', matches: [script()], ...over });
export const listed = (startLine, endLine, title, over = {}) => ({ path: 'tests/bank.spec.ts', title, fullTitle: title, startLine, endLine, modifier: '', ...over });
export const TESTS = [listed(3, 9, 'requester cannot approve'), listed(11, 14, 'V1/qe-runs-head-commit'), listed(16, 18, 'masks the account'),
  listed(20, 22, 'old check', { fullTitle: 'bank changes > old check', modifier: 'skip' })];
export const result = (h, over = {}) => ({ tenant: 'test', commit: COMMIT, model: MODEL, note: null, tests: 4, testList: TESTS, items: [item(h)], ...over });
