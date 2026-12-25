/**
 * A real backend with one RUNNING verification round, for the agents service's end-to-end test
 * (agents/tests/test_mapping_end_to_end.py, spec/verification-workflow/SPEC-policy-mapping.md). The round is started through
 * the real start route, and the request the backend sent to the agents service is captured, so the agents service can run the
 * round's job and answer through the backend's real internal routes, which check every rule again.
 *
 * Run under `node scripts/with-postgres.mjs`, after `npm run build`. Argument: `ai` (the Author confirmed the model), `no-ai`,
 * or `two` (the model confirmed, and a second accepted obligation, so a round can end STOPPED).
 * Prints one line, `ROUND_SERVER ` and JSON: { backendUrl, token, tenant, roundId, request }. Then answers one command per line
 * with one such line: `view` is the frozen set's verification as its Author reads it; `notices` is every notification, oldest
 * first; `again` submits the latest round, confirming the first obligation's links and removing the others, uses Check again, and answers
 * { roundId, request } with what the backend then sent. (The prefix keeps its lines apart from anything else on stdout.) It cleans up and ends when stdin closes. Everything
 * it made goes with the container when with-postgres stops it.
 */
import { createInterface } from 'node:readline';
import { AGENTS } from './evaluation-http-fixture.mjs';
import { running, key } from './policy-mapping-fixture.mjs';

const say = value => console.log('ROUND_SERVER ' + JSON.stringify(value));
const cleanups = [];
const mode = process.argv[2];
const h = await running({ after: cleanup => cleanups.push(cleanup) }, { aiConfirmed: mode !== 'no-ai', extra: mode === 'two' ? ['Account numbers are masked'] : [] });
const [sent] = h.requests;
say({ backendUrl: h.base, token: AGENTS.token, tenant: sent.body.tenant, roundId: h.roundId, request: sent.body });
async function again() {
  const post = async (path, data) => {
    const res = await h.call(path, { method: 'POST', session: h.session, data });
    if (res.status >= 300) throw new Error(`${path}: ${res.status} ${res.text}`);
    return res.body;
  };
  const round = (await h.read()).body.rounds.at(-1);
  await post(`/api/policy-mapping-rounds/${round.id}/submit`, { requestKey: key(), proposalsDigest: round.proposalsDigest,
    decisions: round.proposals.map(p => ({ proposalId: p.id, action: p.obligationId === sent.body.obligations[0].id ? 'CONFIRM' : 'REMOVE' })), added: [] });
  const next = await post(`${h.path}/check-again`, { requestKey: key(), aiConfirmed: true });
  return { roundId: next.round.id, request: h.requests.at(-1).body };
}

for await (const command of createInterface({ input: process.stdin })) {
  if (command === 'view') say((await h.read()).body);
  else if (command === 'again') say(await again());
  else if (command === 'notices') say(await h.sql('SELECT kind, ref, message FROM notifications ORDER BY created_at, id'));
  else say({ error: `unknown command ${command.slice(0, 20)}` });
}
for (const cleanup of cleanups) await cleanup();
process.exit(0);
