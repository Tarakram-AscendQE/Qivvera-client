/**
 * Disposable native-browser harness for authority review and the frozen set (obligation workflow): real HTTP,
 * authentication, PostgreSQL and service code. The application and a change are registered up front through the
 * real service; GitHub, Jira, Xray and OpenRouter are stand-ins, and so is the agents service: asked to run an
 * evaluation, it records what the real one would (a checked fact quoting its evidence, three candidates, and the ideas the
 * Critic kept and dropped, saved through the real agents-store route code) and publishes through the real publish code.
 * Prints one JSON line: { origin, applicationId }.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { openDatabase } from '../server/workflow-store.mjs';
import { migrateTenantSchema } from '../server/tenancy/tenant-schema.mjs';
import { openWorkflowRepository } from '../server/workflow-repository.mjs';
import { openEvaluationService } from '../server/evaluation/service.mjs';
import { createApplicationServer } from '../dist/server.js';
import { hashPassword } from '../server/auth.mjs';
import { testDatabase } from './postgres-test-database.mjs';
import { body, fakeNet, json } from './evaluation-fakes.mjs';

const password = process.env.REVIEW_TEST_PASSWORD;
if (typeof password !== 'string' || password.length < 24) throw new Error('Supply a generated password through REVIEW_TEST_PASSWORD.');
const port = Number(process.env.REVIEW_TEST_PORT ?? 3198);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Use an explicit unprivileged test port.');

const author = { email: 'author@example.test', roles: ['AUTHOR'] };
const authority = { email: 'authority@example.test', roles: ['POLICY_AUTHORITY'] };
const HEAD = 'c0ffee1'.padEnd(40, '0');
const PULL = { number: 6, state: 'open', merged: false, draft: false, title: 'Independent approval for bank-account changes', user: { login: 'dev' },
  updated_at: '2026-12-01T10:00:00Z', head: { sha: HEAD, ref: 'feature/approval' }, base: { sha: 'b'.repeat(40), ref: 'main', repo: { id: 1, full_name: 'acme/app' } } };
const AGENTS = { url: 'http://agents.test:8700', token: randomBytes(24).toString('hex') };

let evaluation, repository, db;
const net = fakeNet({ '*': url => {
  const { pathname, searchParams } = new URL(url);
  if (pathname === '/repos/acme/app/pulls' && searchParams.get('state') === 'open') return json(200, [PULL]);
  if (pathname === '/repos/acme/app/pulls/6') return json(200, PULL);
  return json(599, { message: 'unexpected request' });
} });

/** What the agents service would have written for an evaluation, then its publish call (through the real code). */
async function standInRun(evaluationId) {
  const at = () => new Date().toISOString(), evidence = randomUUID(), fact = randomUUID();
  await db.transaction(async c => {
    await c.query("UPDATE evaluations SET status = 'ANALYSING', heartbeat_at = $1, updated_at = $1 WHERE id = $2", [at(), evaluationId]);
    await c.query(`INSERT INTO evidence_items (id, evaluation_id, label, kind, external_ref, source_version, title, content, content_digest, first_seen_at)
      VALUES ($1, $2, 'E1', 'JIRA_ISSUE', 'VP-184', '2026-11-28T10:00:00.000Z', 'VP-184', 'The requester can''t approve their own change.', $3, $4)`, [evidence, evaluationId, 'e'.repeat(64), at()]);
    await c.query("INSERT INTO facts VALUES ($1, $2, 'agent.business_analyst', 'A bank-account change needs a second person to approve it.', 'REQUIREMENT', 0.9, $3)", [fact, evaluationId, at()]);
    await c.query("INSERT INTO fact_citations VALUES ($1, $2, 'The requester can''t approve their own change.')", [fact, evidence]);
    await c.query(`INSERT INTO obligation_candidates (id, evaluation_id, title, statement, category, suggested_severity, verification_intent, acceptance_criteria, fact_ids, confidence, status, created_at, covers)
      VALUES ($1, $2, 'Self-approval refused', 'The requester of a bank-account change cannot approve it.', 'SECURITY', 'CRITICAL', 'Approve as the requester; expect a refusal.',
      $3, $4, 0.85, 'PROPOSED', $5, $6)`, [randomUUID(), evaluationId, ['The approval is refused with 403'], [fact], at(), ['POST /api/payments/approve']]);
    // Two more, so one review can show an acceptance, a rejection and a withdrawal (each with its own notice).
    for (const [title, statement, severity, intent, criteria, covers] of [
      ['Bank details stay unchanged until approved', 'A changed bank account takes effect only after a second person approves it.', 'MEDIUM', 'Change the account; expect the old one to stay in use.', ['The old account is used until approval'], ['approvePayment']],
      ['Approval links expire', 'An approval link stops working after 24 hours.', 'LOW', 'Open an approval link after 25 hours; expect a refusal.', ['The link is refused after 24 hours'], []]])
      await c.query(`INSERT INTO obligation_candidates (id, evaluation_id, title, statement, category, suggested_severity, verification_intent, acceptance_criteria, fact_ids, confidence, status, created_at, covers)
        VALUES ($1, $2, $3, $4, 'SECURITY', $5, $6, $7, $8, 0.8, 'PROPOSED', $9, $10)`, [randomUUID(), evaluationId, title, statement, severity, intent, criteria, [fact], at(), covers]);
    // What the Change Analyst found, and that the Writer was shown it: three changed items, two of them named by an obligation above.
    for (const [key, output] of [['agent.change_analyst', { summary: 'Approval of a bank-account change now needs a second person.', changedRoutes: ['POST /api/payments/approve', 'POST /api/payments/cancel'], changedFunctions: ['approvePayment'] }],
      ['agent.obligation_writer', { candidates: 3, notKept: 0, changeItemsShown: 3 }]])
      await c.query("INSERT INTO evaluation_steps (evaluation_id, step_key, attempt, status, output, started_at, finished_at) VALUES ($1, $2, 1, 'DONE', $3, $4, $4)", [evaluationId, key, JSON.stringify(output), at()]);
  });
  // The ideas the agents could not back with evidence: three the Critic kept (an Author will submit one, dismiss one and leave one) and
  // one it dropped. Saved through the real save (the same validation the internal route runs), before publish, as the real run does.
  const idea = (title, over = {}) => ({ title, statement: `${title}: this is the rule the agents guessed at.`, category: 'SECURITY', suggestedSeverity: 'LOW',
    verificationIntent: 'Try it; expect a refusal.', acceptanceCriteria: ['The attempt is refused'], affectedComponents: ['Payments'], affectedApis: [],
    reasoning: 'Changes that add approval links usually need rules like this one.', toConfirm: 'A policy that sets this rule.', basisFactIds: [fact], verdict: 'KEEP',
    criticReason: 'Plausible here: the change adds links, and nothing says how they behave.', criticConcern: 'The exact limit is a guess.',
    criticChecked: 'Searched the policies and tickets for this rule and found none.', ...over });
  await evaluation.agentsStore.saveSpeculations(evaluationId, { tenant: 'test', notKept: [], speculations: [
    idea('Approval links are single-use'), idea('Approval attempts are rate-limited'), idea('The supplier is told when their account changes'),
    idea('Vague idea', { verdict: 'DROP', droppedBy: 'CRITIC', dropReason: 'Too vague to check.' })] });
  await evaluation.publish(evaluationId, { tenant: 'test' }, repository.addGeneratedObligations.bind(repository));
}
async function fetchFn(url, init) {
  if (url.startsWith(AGENTS.url + '/v1/evaluations/')) {
    setTimeout(() => standInRun(new URL(url).pathname.split('/')[3]).catch(error => console.error('STAND_IN_FAILED', error?.message)), 300);
    return json(202, { accepted: true });
  }
  if (url.startsWith(AGENTS.url + '/')) return json(202, { accepted: true });
  return net.fetchFn(url, init);
}

const database = await testDatabase();
db = await openDatabase(database);
await migrateTenantSchema(db);
const stamp = new Date().toISOString();
for (const account of [author, authority])
  await db.transaction(c => c.query(`INSERT INTO workspace_users (id, email, password_hash, status, created_by, created_at, updated_at, password_changed_at)
    VALUES ($1, $2, 'scrypt:a:b', 'ACTIVE', 'operator@example.test', $3, $3, $3)`, [randomUUID(), account.email, stamp]));
repository = await openWorkflowRepository({ ...database, migrate: false });
evaluation = await openEvaluationService({ database, fetchFn, secretEnv: { QIVVERA_CREDENTIAL_KEY: randomBytes(32).toString('base64'),
  QIVVERA_AGENTS_URL: AGENTS.url, QIVVERA_AGENTS_SERVICE_TOKEN: AGENTS.token } });
// The application and its change, registered through the real service; the authority's role granted as an operator would.
const saved = await evaluation.register({ application: { name: 'VendorPay', description: 'Supplier payments' }, integrations: body(), embeddingConsent: true },
  author, repository.createApplication.bind(repository));
const applicationId = saved.application.id;
await evaluation.captureChange(applicationId, { form: { title: 'Supplier bank-account changes need independent approval', changeType: 'FEATURE' } }, author,
  repository.createChange.bind(repository));
await db.transaction(c => c.query("INSERT INTO application_roles SELECT $1, id, 'POLICY_AUTHORITY', 'operator@example.test', $2 FROM workspace_users WHERE email = $3",
  [applicationId, stamp, authority.email]));

const origin = `http://127.0.0.1:${port}`, passwordHash = hashPassword(password);
const server = createApplicationServer({ repository, evaluation, publicOrigin: origin, releaseRevision: '9'.repeat(40),
  accounts: [author, authority].map(actor => ({ ...actor, passwordHash })) });
server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ origin, applicationId })));

let closing = false;
async function stop() {
  if (closing) return;
  closing = true;
  await new Promise(resolve => server.close(resolve));
  await evaluation.close(); await repository.close(); await db.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
