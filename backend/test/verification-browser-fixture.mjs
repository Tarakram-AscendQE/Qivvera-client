/**
 * Disposable native-browser harness for verification of a frozen set (spec/verification-workflow/SPEC-policy-mapping.md):
 * real HTTP, authentication, PostgreSQL and service code, over a frozen set of two accepted obligations made through the
 * same routes the tests use. Only the agents service is a stand-in: it answers each round a moment later, through the real
 * internal save route. Round 1 proposes a link for the first obligation and only suggests a policy for the second, so the
 * round can stop; round 2 proposes nothing new, so the earlier confirmed link comes back and the Author adds the other.
 * The coverage check after it (SPEC-test-coverage.md) is answered the same way, through its own internal save route. GitHub is
 * a stand-in too: approving the plan (SPEC-verification-plan.md) reads the two commits the plan was made for.
 */
import { createApplicationServer } from '../dist/server.js';
import { hashPassword } from '../server/auth.mjs';
import { openEvaluationService } from '../server/evaluation/service.mjs';
import { AGENTS, author, viewer } from './evaluation-http-fixture.mjs';
import { json } from './evaluation-fakes.mjs';
import { H1 } from './evaluation-agents-fixture.mjs';
import { frozen, internal, saved, suggestion, PINNED, POLICIES_COMMIT, MODEL } from './policy-mapping-fixture.mjs';

const password = process.env.VER_TEST_PASSWORD;
if (typeof password !== 'string' || password.length < 24) throw new Error('Supply a generated password through VER_TEST_PASSWORD.');
const port = Number(process.env.VER_TEST_PORT ?? 3199);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Use an explicit unprivileged test port.');
const origin = `http://127.0.0.1:${port}`;
/** Long enough for the page to show the running round and ask again. */
const ANSWER_AFTER_MS = 2500;
const YAML = '# SUGGESTED-1: replace this id with the next free policy id before adding the file.\nid: SUGGESTED-1\ntitle: Masking of "account" numbers\n';

const cleanups = [];
const h = await frozen({ after: cleanup => cleanups.push(cleanup) }, { extra: ['Account numbers are masked'] });
const [masked] = h.others;

async function answer(request) {
  const offered = suggestion(h, { obligationId: masked.id, title: 'Masking of account numbers', rule: 'Screens show only the last four digits of an account number.',
    yamlText: YAML });
  const data = saved(h, { commit: POLICIES_COMMIT, model: request.model ? MODEL : null, policies: PINNED, suggestions: [offered],
    ...(request.round === 1 ? {} : { proposals: [] }) });
  const stored = await internal({ base: origin }, request.roundId, 'save', data);
  if (stored.status !== 200) console.error(`save ${request.round}: ${stored.status} ${stored.text}`);
}
/** A long path, so the narrow screen is tried with a link that has nowhere to break by itself. */
const SPEC = 'tests/e2e/suppliers/bank-change-requests/requester-cannot-approve-own-request.spec.ts';
const COVERAGE_MS = 2500;
const AUTOMATION_COMMIT = 'c'.repeat(40);
const LISTED = ['requester cannot approve', 'V1/qe-runs-head-commit', 'a Finance Approver can approve'];

/** The coverage stand-in: a test script covers the first obligation and none covers the second. Xray is never read here. */
async function judge(request) {
  const match = { source: 'SCRIPT', path: SPEC, title: 'requester cannot approve', startLine: 3, endLine: 9, modifier: '',
    candidate: ['Calls POST /api/bank-change-requests/:id/approve'], verdict: 'COVERS', quote: 'expect(res.status()).toBe(403)',
    reason: 'It refuses self-approval.' };
  const items = request.obligations.map(o => ({ obligationId: o.id, obligationVersion: o.version, scriptStatus: o.id === h.o.id ? 'COVERED' : 'MISSING',
    scriptReason: o.id === h.o.id ? '' : 'No test calls its endpoints or names its Jira issue.', caseStatus: 'NOT_CHECKED', caseReason: request.caseNote,
    matches: o.id === h.o.id ? [match] : [] }));
  const stored = await fetch(`${origin}/internal/coverage-checks/${request.checkId}/save`, { method: 'POST',
    headers: { authorization: `Bearer ${AGENTS.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ tenant: request.tenant, commit: AUTOMATION_COMMIT, model: request.model, note: null, tests: LISTED.length,
      testList: LISTED.map((title, n) => ({ path: SPEC, title, fullTitle: title, startLine: 3 + n * 8, endLine: 9 + n * 8, modifier: '' })), items }) });
  if (stored.status !== 200) console.error(`coverage: ${stored.status} ${await stored.text()}`);
}

async function fetchFn(url, init) {
  if (url === 'https://api.github.com/repos/acme/app/pulls/6') return json(200, { head: { sha: H1 } });
  if (url === 'https://api.github.com/repos/acme/verifiers/git/ref/heads/main') return json(200, { object: { sha: AUTOMATION_COMMIT } });
  if (url.startsWith(AGENTS.url + '/v1/coverage-checks/')) {
    const request = JSON.parse(init.body);
    setTimeout(() => void judge(request).catch(error => console.error(error)), COVERAGE_MS);
    return json(202, { accepted: true });
  }
  if (!url.startsWith(AGENTS.url + '/v1/policy-mapping-rounds/')) return json(599, { message: 'unexpected request' });
  const request = JSON.parse(init.body);
  setTimeout(() => void answer(request).catch(error => console.error(error)), ANSWER_AFTER_MS);
  return json(202, { accepted: true });
}

const evaluation = await openEvaluationService({ database: h.database, fetchFn, secretEnv: { QIVVERA_CREDENTIAL_KEY: h.credentialKey,
  QIVVERA_AGENTS_URL: AGENTS.url, QIVVERA_AGENTS_SERVICE_TOKEN: AGENTS.token } });
const passwordHash = hashPassword(password);
const server = createApplicationServer({ repository: h.workflow, evaluation, publicOrigin: origin, releaseRevision: '9'.repeat(40),
  accounts: [author, viewer].map(actor => ({ ...actor, passwordHash })) });
server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ origin, setId: h.set.id, yaml: YAML })));

let closing = false;
async function stop() {
  if (closing) return;
  closing = true;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await evaluation.close();
  for (const cleanup of cleanups.reverse()) await cleanup();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
