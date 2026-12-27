/**
 * A real backend with one RUNNING coverage check, for the agents service's end-to-end test
 * (agents/tests/test_coverage_end_to_end.py, spec/verification-workflow/SPEC-test-coverage.md): a passed policy check, one
 * indexed Xray test, and the check started through the real start route, so the agents service gets exactly what the backend
 * sends and answers through the backend's real internal routes. Run under `node scripts/with-postgres.mjs`, after a build.
 * Prints `ROUND_SERVER ` and JSON: { backendUrl, token, request }. The command `view` answers with the set's coverage as its
 * Author reads it. It cleans up and ends when stdin closes.
 */
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { AGENTS } from './evaluation-http-fixture.mjs';
import { json } from './evaluation-fakes.mjs';
import { running, saved, key } from './policy-mapping-fixture.mjs';

const say = value => console.log('ROUND_SERVER ' + JSON.stringify(value));
const cleanups = [];
const h = await running({ after: cleanup => cleanups.push(cleanup) });
const check = res => { if (res.status >= 300) throw new Error(`${res.status} ${res.text ?? JSON.stringify(res.body)}`); return res; };
check(await h.save(saved(h)));
const round = (await h.read()).body.rounds[0];
check(await h.call(`/api/policy-mapping-rounds/${h.roundId}/submit`, { method: 'POST', session: h.session, data: {
  requestKey: key(), proposalsDigest: round.proposalsDigest, decisions: round.proposals.map(p => ({ proposalId: p.id, action: 'CONFIRM' })), added: [] } }));
const at = new Date().toISOString();
await h.sql("INSERT INTO index_runs (id, application_id, trigger, target, status, started_at, finished_at) VALUES ($1, $2, 'MANUAL', 'XRAY', 'DONE', $3, $3)",
  [randomUUID(), h.appId, at]);
await h.sql(`INSERT INTO rag_xray_tests (id, application_id, test_key, test_type, summary, steps, linked_issue_keys, test_updated, content, content_digest,
  embedding, embedding_model, indexed_at) VALUES ($1, $2, 'VP-30', 'Manual', 'Requester cannot approve', 'Approve your own change. Expect 403.', '{VP-1}', $3,
  'text', $4, $5, 'm', $3)`, [randomUUID(), h.appId, at, 'a'.repeat(64), JSON.stringify(Array(1536).fill(0))]);
let sent;
h.setNet({ '*': (url, init) => {
  if (url.startsWith(AGENTS.url + '/v1/coverage-checks/')) { sent = JSON.parse(init.body); return json(202, { accepted: true }); }
  return json(599, { message: 'unexpected ' + url });
} });
check(await h.call(`/api/frozen-sets/${h.set.id}/coverage`, { method: 'POST', session: h.session,
  data: { requestKey: key(), roundId: h.roundId, aiConfirmed: process.argv[2] !== 'no-ai', trial: false } }));
say({ backendUrl: h.base, token: AGENTS.token, request: sent });

for await (const command of createInterface({ input: process.stdin })) {
  if (command === 'view') say((await h.call(`/api/frozen-sets/${h.set.id}/coverage`, { session: h.session })).body);
  else say({ error: `unknown command ${command.slice(0, 20)}` });
}
for (const cleanup of cleanups) await cleanup();
process.exit(0);
