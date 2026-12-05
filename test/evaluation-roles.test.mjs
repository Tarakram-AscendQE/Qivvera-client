/**
 * Application roles (P-13, P-25): granted and revoked only by the operator command line, never for oneself,
 * always signing the person out, always recorded. Tenant-scoped like every account command.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { emptyTestDatabase } from './postgres-test-database.mjs';
import { openDatabase } from '../backend/server/workflow-store.mjs';
import { provisionTenant } from '../backend/server/tenancy/provision.mjs';
import { openAccountRepository } from '../backend/server/accounts/repository.mjs';
import { openWorkflowRepository } from '../backend/server/workflow-repository.mjs';
import { openApplicationRoles } from '../backend/server/evaluation/roles.mjs';

const password = 'synthetic-roles-password-1';
const author = { email: 'author@example.test', roles: ['AUTHOR'] };

async function setup(t, slugs = ['acme']) {
  const database = await emptyTestDatabase();
  const apps = {};
  for (const slug of slugs) {
    await provisionTenant(database, { slug, displayName: slug, createdBy: 'operator:test' });
    const options = { ...database, schema: 'tenant_' + slug };
    const accounts = await openAccountRepository(options), workflow = await openWorkflowRepository(options);
    try {
      for (const email of [author.email, 'reviewer@example.test', 'reader@example.test'])
        await accounts.create({ email, roles: ['AUTHOR'], password }, 'operator:test');
      apps[slug] = (await workflow.createApplication({ name: 'VendorPay in ' + slug }, author)).id;
    } finally { await accounts.close(); await workflow.close(); }
  }
  const tenantDb = slug => openDatabase({ ...database, schema: 'tenant_' + slug });
  const run = (...args) => spawnSync(process.execPath, ['backend/scripts/accounts.mjs', ...args], { encoding: 'utf8', timeout: 60000,
    env: { PATH: process.env.PATH, DATABASE_URL: database.connectionString, DATABASE_SSL_MODE: 'disable', QIVVERA_OPERATOR: 'operator:test' } });
  return { database, apps, tenantDb, run };
}

test('POSTGRES app roles / grant, list and revoke: recorded, signed out, and refused for oneself or unknown people', async t => {
  const h = await setup(t), app = h.apps.acme;
  const roles = await openApplicationRoles({ ...h.database, schema: 'tenant_acme' });
  t.after(() => roles.close());
  const db = await h.tenantDb('acme');
  t.after(() => db.close());
  const sql = async (text, params = []) => (await db.transaction(c => c.query(text, params))).rows;
  await sql("INSERT INTO workspace_sessions VALUES ('h1', 'reviewer@example.test', 'c', $1, 'v')", [Date.now() + 60000]);

  assert.deepEqual(await roles.grant(app, 'Reviewer@Example.test', 'POLICY_AUTHORITY', 'operator:test'), { application: 'VendorPay in acme', email: 'reviewer@example.test', role: 'POLICY_AUTHORITY' });
  assert.equal((await sql("SELECT count(*) AS n FROM workspace_sessions WHERE email = 'reviewer@example.test'"))[0].n, '0'); // signed out
  assert.deepEqual((await roles.list(app)).map(r => [r.email, r.role, r.granted_by]), [['reviewer@example.test', 'POLICY_AUTHORITY', 'operator:test']]);
  const activity = await sql("SELECT actor, detail FROM activity WHERE action = 'APPLICATION_ROLE_GRANTED' AND entity_id = $1", [app]);
  assert.deepEqual(activity.map(a => [a.actor, a.detail]), [['operator:test', 'reviewer@example.test POLICY_AUTHORITY on VendorPay in acme']]);

  await assert.rejects(roles.grant(app, 'reviewer@example.test', 'POLICY_AUTHORITY', 'operator:test'), e => e.code === 'ROLE_ALREADY_HELD');
  await assert.rejects(roles.grant(app, 'reviewer@example.test', 'POLICY_AUTHORITY', 'reviewer@example.test'), e => e.code === 'SELF_GRANT_REFUSED');
  await assert.rejects(roles.grant(app, 'reader@example.test', 'VIEWER', 'operator:reader@example.test'), e => e.code === 'SELF_GRANT_REFUSED');
  await assert.rejects(roles.grant(app, 'nobody@example.test', 'VIEWER', 'operator:test'), e => e.code === 'ACCOUNT_NOT_FOUND');
  await assert.rejects(roles.grant(randomUUID(), 'reader@example.test', 'VIEWER', 'operator:test'), e => e.code === 'APPLICATION_NOT_FOUND');
  await assert.rejects(roles.grant(app, 'reader@example.test', 'ADMIN', 'operator:test'), e => e.code === 'INVALID_ROLE');
  await assert.rejects(roles.grant(app, 'not-an-email', 'VIEWER', 'operator:test'), e => e.code === 'INVALID_EMAIL');
  await assert.rejects(roles.grant(app, 'reader@example.test', 'VIEWER', ''), e => e.code === 'OPERATOR_REQUIRED');
  await sql("UPDATE workspace_users SET status = 'DISABLED' WHERE email = 'reader@example.test'");
  await assert.rejects(roles.grant(app, 'reader@example.test', 'VIEWER', 'operator:test'), e => e.code === 'ACCOUNT_DISABLED');

  await roles.revoke(app, 'reviewer@example.test', 'POLICY_AUTHORITY', 'operator:test');
  assert.deepEqual(await roles.list(app), []);
  await assert.rejects(roles.revoke(app, 'reviewer@example.test', 'POLICY_AUTHORITY', 'operator:test'), e => e.code === 'ROLE_NOT_HELD');
  assert.equal((await sql("SELECT count(*) AS n FROM activity WHERE action = 'APPLICATION_ROLE_REVOKED'"))[0].n, '1');
});

test('POSTGRES app roles / the command line grants in one tenant only, and never another tenant\'s application', async t => {
  const h = await setup(t, ['acme', 'beta']);
  const granted = h.run('grant-app-role', 'reviewer@example.test', '--application', h.apps.acme, '--role', 'policy_authority', '--tenant', 'acme');
  assert.equal(granted.status, 0, granted.stderr);
  assert.match(granted.stdout, /Granted POLICY_AUTHORITY on VendorPay in acme for reviewer@example.test; their sessions are signed out\./);
  const listed = h.run('app-roles', '--tenant', 'acme');
  assert.equal(listed.status, 0, listed.stderr); assert.match(listed.stdout, /reviewer@example\.test\s+POLICY_AUTHORITY/);
  // beta's application id through acme: not found. And no tenant chosen while two exist: refused.
  const cross = h.run('grant-app-role', 'reader@example.test', '--application', h.apps.beta, '--role', 'VIEWER', '--tenant', 'acme');
  assert.equal(cross.status, 1); assert.match(cross.stderr, /APPLICATION_NOT_FOUND/);
  const ambiguous = h.run('app-roles');
  assert.equal(ambiguous.status, 1); assert.match(ambiguous.stderr, /TENANT_REQUIRED/);
  const missing = h.run('grant-app-role', 'reader@example.test', '--tenant', 'acme');
  assert.equal(missing.status, 1); assert.match(missing.stderr, /Expected: grant-app-role <email> --application ID --role R/);
  const beta = await h.tenantDb('beta');
  t.after(() => beta.close());
  assert.equal((await beta.transaction(c => c.query('SELECT count(*) AS n FROM application_roles'))).rows[0].n, '0');
  const revoked = h.run('revoke-app-role', 'reviewer@example.test', '--application', h.apps.acme, '--role', 'POLICY_AUTHORITY', '--tenant', 'acme');
  assert.equal(revoked.status, 0, revoked.stderr);
});
