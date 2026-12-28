/**
 * A real backend with one RUNNING comparison of a failed test, for the agents service's end-to-end test
 * (agents/tests/test_coverage_end_to_end.py, spec/verification-workflow/SPEC-disposition.md): an approved plan, a finished run in which its
 * test failed, and the comparison asked for through the real route, so the agents service gets exactly what the backend sends and answers
 * through the backend's real internal routes. Run under `node scripts/with-postgres.mjs`, after a build. As coverage-round-server.mjs:
 * prints `ROUND_SERVER ` and JSON { backendUrl, token, request }; the command `view` answers with the set's results as its Author reads them;
 * it cleans up and ends when stdin closes.
 */
import { createInterface } from 'node:readline';
import { AGENTS } from './evaluation-http-fixture.mjs';
import { key } from './policy-mapping-fixture.mjs';
import { ran } from './github-actions-fixture.mjs';
import { PLANNED, ENVIRONMENT, SUGGESTED, approved, brokenRule } from './verification-run-fixture.mjs';

const say = value => console.log('ROUND_SERVER ' + JSON.stringify(value));
const cleanups = [];
const h = await approved({ after: cleanup => cleanups.push(cleanup) });
const run = await h.finished([ran(PLANNED, 'failed', [brokenRule]), ran(ENVIRONMENT), ran(SUGGESTED)]);
const results = async () => (await h.call(`/api/frozen-sets/${h.set.id}/results`, { session: h.session })).body;
const asked = await h.post(`/api/verification-results/${(await results()).latest.id}/conflict-checks`,
  { requestKey: key(), obligationId: h.o.id, runId: run.id, path: PLANNED.path, line: PLANNED.startLine, aiConfirmed: true });
if (asked.status !== 202) throw new Error(`${asked.status} ${asked.text}`);
const sent = h.net().calls.find(c => c.url.startsWith(`${AGENTS.url}/v1/conflict-checks/`));
say({ backendUrl: h.base, token: AGENTS.token, request: JSON.parse(sent.init.body) });

for await (const command of createInterface({ input: process.stdin })) {
  if (command === 'view') say(await results());
  else say({ error: `unknown command ${command.slice(0, 20)}` });
}
for (const cleanup of cleanups) await cleanup();
process.exit(0);
