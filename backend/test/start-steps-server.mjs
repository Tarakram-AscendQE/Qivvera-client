/**
 * A real backend with one RUNNING proposal of the Execution Agent, for the agents service's end-to-end test
 * (agents/tests/test_start_steps_end_to_end.py, spec/verification-workflow/SPEC-execution-worker.md): asked for through the real route,
 * before the first run, or with the argument `failed` after a run that could not start. So the agents service gets exactly what the backend
 * sends and answers through the backend's real internal routes. Run under `node scripts/with-postgres.mjs`, after a build. As
 * coverage-round-server.mjs: prints `ROUND_SERVER ` and JSON { backendUrl, token, request }; the command `view` answers with the proposal and
 * the application's start steps as the Author reads them; it cleans up and ends when stdin closes.
 */
import { createInterface } from 'node:readline';
import { AGENTS } from './evaluation-http-fixture.mjs';
import { key } from './policy-mapping-fixture.mjs';
import { approved } from './verification-run-fixture.mjs';

const say = value => console.log('ROUND_SERVER ' + JSON.stringify(value));
const failed = process.argv[2] === 'failed', cleanups = [];
const h = await approved({ after: cleanup => cleanups.push(cleanup) }, { steps: failed }), path = `/api/frozen-sets/${h.set.id}/start-steps-proposals`;
let afterRunId = null;
if (failed) {
  const { run } = (await h.run()).body, held = await h.take(), log = '== Preparing the database ==\n$ npm run db:seed\nnpm error Missing script: "db:seed"';
  await h.queue.renew({ ...held, step: 'Preparing the database', log });
  await h.queue.fail({ ...held, message: 'The application\'s database could not be prepared at this commit.', log });
  afterRunId = run.id;
}
const asked = await h.post(path, { requestKey: key(), afterRunId, aiConfirmed: true });
if (asked.status !== 202) throw new Error(`${asked.status} ${asked.text}`);
const sent = h.net().calls.find(c => c.url.startsWith(`${AGENTS.url}/v1/start-steps-proposals/`));
say({ backendUrl: h.base, token: AGENTS.token, request: JSON.parse(sent.init.body) });

for await (const command of createInterface({ input: process.stdin })) {
  if (command === 'view') say({ proposals: (await h.call(path, { session: h.session })).body, startSteps: (await h.call(`/api/applications/${h.appId}/start-steps`, { session: h.session })).body });
  else say({ error: `unknown command ${command.slice(0, 20)}` });
}
for (const cleanup of cleanups) await cleanup();
process.exit(0);
