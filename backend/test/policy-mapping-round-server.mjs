/**
 * A real backend with one RUNNING verification round, for the agents service's end-to-end test
 * (agents/tests/test_mapping_end_to_end.py, spec/verification-workflow/SPEC-policy-mapping.md). The round is started through
 * the real start route, and the request the backend sent to the agents service is captured, so the agents service can run the
 * round's job and answer through the backend's real internal routes, which check every rule again.
 *
 * Run under `node scripts/with-postgres.mjs`, after `npm run build`. Argument: `ai` (the Author confirmed the model) or `no-ai`.
 * Prints one line, `ROUND_SERVER ` and JSON: { backendUrl, token, tenant, roundId, request }. Then answers one command per line
 * with one such line: `view` is the frozen set's verification as its Author reads it; `notices` is every notification, oldest
 * first. (The prefix keeps its lines apart from anything else on stdout.) It cleans up and ends when stdin closes. Everything
 * it made goes with the container when with-postgres stops it.
 */
import { createInterface } from 'node:readline';
import { AGENTS } from './evaluation-http-fixture.mjs';
import { running } from './policy-mapping-fixture.mjs';

const say = value => console.log('ROUND_SERVER ' + JSON.stringify(value));
const cleanups = [];
const h = await running({ after: cleanup => cleanups.push(cleanup) }, { aiConfirmed: process.argv[2] !== 'no-ai' });
const [sent] = h.requests;
say({ backendUrl: h.base, token: AGENTS.token, tenant: sent.body.tenant, roundId: h.roundId, request: sent.body });
for await (const command of createInterface({ input: process.stdin })) {
  if (command === 'view') say((await h.read()).body);
  else if (command === 'notices') say(await h.sql('SELECT kind, ref, message FROM notifications ORDER BY created_at, id'));
  else say({ error: `unknown command ${command.slice(0, 20)}` });
}
for (const cleanup of cleanups) await cleanup();
process.exit(0);
