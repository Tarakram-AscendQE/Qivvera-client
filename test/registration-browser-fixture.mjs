/**
 * Disposable native-browser harness for application registration (obligation workflow): real HTTP,
 * authentication, PostgreSQL and service code. Only GitHub, Jira, Xray and OpenRouter are stand-ins
 * (test/evaluation-fakes.mjs). A Jira API token ending in WRONG is rejected, so the suite can show a failed check.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { openDatabase } from '../backend/server/workflow-store.mjs';
import { migrateTenantSchema } from '../backend/server/tenancy/tenant-schema.mjs';
import { openWorkflowRepository } from '../backend/server/workflow-repository.mjs';
import { openEvaluationService } from '../backend/server/evaluation/service.mjs';
import { createApplicationServer } from '../dist/api/server.js';
import { hashPassword } from '../backend/server/auth.mjs';
import { testDatabase } from './postgres-test-database.mjs';
import { fakeNet, json } from './evaluation-fakes.mjs';

const password = process.env.REG_TEST_PASSWORD;
if (typeof password !== 'string' || password.length < 24) throw new Error('Supply a generated password through REG_TEST_PASSWORD.');
const port = Number(process.env.REG_TEST_PORT ?? 3197);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Use an explicit unprivileged test port.');

const author = { email: 'author@example.test', roles: ['AUTHOR'] };
const viewer = { email: 'viewer@example.test', roles: ['VIEWER'] };
const ISSUE = { key: 'VP-184', fields: { project: { key: 'VP' }, summary: 'Supplier bank-account changes need independent approval', issuetype: { name: 'Story' },
  components: [{ name: 'Payments' }], updated: '2026-11-28T10:00:00.000+0000', issuelinks: [{ outwardIssue: { key: 'VP-170' } }],
  description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A bank-account change must be approved by someone other than its requester.' }] }] },
  customfield_10034: "- The requester can't approve their own change.\n- Every approval is audited." } };
// Pull request #6 of acme/app, pinned at one head commit, for the pulls → Evaluate journey.
const HEAD = 'c0ffee1'.padEnd(40, '0');
const PULL = { number: 6, state: 'open', merged: false, draft: false, title: 'Independent approval for bank-account changes', user: { login: 'dev' },
  updated_at: '2026-12-01T10:00:00Z', head: { sha: HEAD, ref: 'feature/approval' }, base: { sha: 'b'.repeat(40), ref: 'main', repo: { id: 1, full_name: 'acme/app' } } };
const net = fakeNet({ '*': url => {
  const { pathname, searchParams } = new URL(url);
  if (pathname === '/repos/acme/app/pulls' && searchParams.get('state') === 'open') return json(200, [PULL]);
  if (pathname === '/repos/acme/app/pulls/6') return json(200, PULL);
  if (pathname === '/rest/api/3/search/jql') return json(200, { issues: [{ key: ISSUE.key, fields: { summary: ISSUE.fields.summary, issuetype: { name: 'Story' }, status: { name: 'Open' }, updated: ISSUE.fields.updated } }] });
  if (pathname === '/rest/api/3/issue/VP-184') return json(200, ISSUE);
  return json(599, { message: 'unexpected request' });
} });
async function fetchFn(url, init) {
  if (url.endsWith('/rest/api/3/myself')) {
    const token = Buffer.from(String(init.headers.Authorization).replace('Basic ', ''), 'base64').toString().split(':').slice(1).join(':');
    if (token.endsWith('WRONG')) return json(401, { message: 'Unauthorized' });
  }
  return net.fetchFn(url, init);
}

const database = await testDatabase();
const db = await openDatabase(database);
await migrateTenantSchema(db);
const stamp = new Date().toISOString();
for (const account of [author, viewer])
  await db.transaction(c => c.query(`INSERT INTO workspace_users (id, email, password_hash, status, created_by, created_at, updated_at, password_changed_at)
    VALUES ($1, $2, 'scrypt:a:b', 'ACTIVE', 'operator@example.test', $3, $3, $3)`, [randomUUID(), account.email, stamp]));
const repository = await openWorkflowRepository({ ...database, migrate: false });
const evaluation = await openEvaluationService({ database, fetchFn, secretEnv: { QIVVERA_CREDENTIAL_KEY: randomBytes(32).toString('base64') } });
const origin = `http://127.0.0.1:${port}`, passwordHash = hashPassword(password);
const server = createApplicationServer({ repository, evaluation, publicOrigin: origin, releaseRevision: '9'.repeat(40),
  accounts: [author, viewer].map(actor => ({ ...actor, passwordHash })) });
server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ origin })));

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
