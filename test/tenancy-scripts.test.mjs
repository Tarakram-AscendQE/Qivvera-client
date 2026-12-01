/**
 * Mandatory: the operator scripts (accounts, pr-assurance-reset, migrate-pr-assurance) work on one tenant:
 * `--tenant <slug>`, optional while exactly one tenant exists, required when there are more.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { emptyTestDatabase } from './postgres-test-database.mjs';
import { openDatabase } from '../backend/server/workflow-store.mjs';
import { provisionTenant } from '../backend/server/tenancy/provision.mjs';
import { openAccountRepository } from '../backend/server/accounts/repository.mjs';

const password = 'synthetic-script-password-1';
const tenant = (database, slug) => provisionTenant(database, { slug, displayName: slug, createdBy: 'operator:test' });

async function setup(t) {
    const database = await emptyTestDatabase();
    const platform = await openDatabase({ ...database, schema: 'platform' });
    t.after(() => platform.close());
    const run = (script, args, extra = {}) => spawnSync(process.execPath, [`backend/scripts/${script}`, ...args], { encoding: 'utf8', timeout: 60000,
        env: { PATH: process.env.PATH, DATABASE_URL: database.connectionString, DATABASE_SSL_MODE: 'disable', QIVVERA_OPERATOR: 'operator:test', ...extra } });
    const accounts = (...args) => run('accounts.mjs', args, { QIVVERA_ACCOUNT_PASSWORD: password });
    const count = async slug => {
        const repository = await openAccountRepository({ ...database, schema: 'tenant_' + slug });
        try { return await repository.countAll(); } finally { await repository.close(); }
    };
    const sql = (text, params = []) => platform.transaction(async c => (await c.query(text, params)).rows);
    return { database, run, accounts, count, sql };
}

test('tenancy scripts / with one tenant --tenant is optional; with two it is required; an unknown tenant is refused', async (t) => {
    const { database, accounts, count } = await setup(t);
    await tenant(database, 'acme');
    const added = accounts('add', 'person@example.test', '--roles', 'AUTHOR');
    assert.equal(added.status, 0, added.stderr);
    assert.equal(await count('acme'), 1);
    await tenant(database, 'beta');
    const ambiguous = accounts('list');
    assert.equal(ambiguous.status, 1); assert.match(ambiguous.stderr, /TENANT_REQUIRED/);
    const listed = accounts('list', '--tenant', 'beta');
    assert.equal(listed.status, 0, listed.stderr); assert.match(listed.stdout, /No accounts\./);
    const named = accounts('add', 'other@example.test', '--roles', 'VIEWER', '--tenant', 'beta');
    assert.equal(named.status, 0, named.stderr);
    assert.deepEqual([await count('acme'), await count('beta')], [1, 1]);
    for (const [args, code] of [[['list', '--tenant', 'gamma'], 'TENANT_NOT_FOUND'], [['list', '--tenant', 'Bad'], 'TENANT_SLUG_INVALID'],
        [['list', '--tenant'], 'TENANT_ARGUMENT_INVALID']]) {
        const refused = accounts(...args);
        assert.equal(refused.status, 1, args.join(' ')); assert.match(refused.stderr, new RegExp(code), args.join(' '));
    }
});

test('tenancy scripts / printed account SQL needs --tenant and changes only that tenant', async (t) => {
    const { database, accounts, count } = await setup(t);
    await tenant(database, 'acme'); await tenant(database, 'beta');
    const unnamed = accounts('sql', 'add', 'console@example.test', '--roles', 'AUTHOR');
    assert.equal(unnamed.status, 1); assert.match(unnamed.stderr, /--tenant/);
    const printed = accounts('--tenant', 'beta', 'sql', 'add', 'console@example.test', '--roles', 'AUTHOR');
    assert.equal(printed.status, 0, printed.stderr);
    assert.match(printed.stdout, /^BEGIN;\nSET LOCAL search_path = tenant_beta;\n/);
    const { default: pg } = await import('pg');
    const client = new pg.Client({ connectionString: database.connectionString });
    await client.connect();
    try { await client.query(printed.stdout); } finally { await client.end(); }
    assert.deepEqual([await count('acme'), await count('beta')], [0, 1]);
});

test('tenancy scripts / the PR-assurance reset and migration scripts work on the named tenant only', async (t) => {
    const { database, run, sql } = await setup(t);
    await tenant(database, 'acme'); await tenant(database, 'beta');
    const applicationId = randomUUID();
    for (const slug of ['acme', 'beta'])
        await sql(`INSERT INTO tenant_${slug}.pr_assurance_pulls (application_id, pull_number, repository, head_sha, base_sha, head_ref, base_ref, title, url, fingerprint, imported_by, imported_at)
            VALUES ($1, 6, 'example/app', $2, $3, 'feature', 'main', 'Change', 'https://github.com/example/app/pull/6', 'f', 'author@example.test', 'now')`,
        [applicationId, 'a'.repeat(40), 'b'.repeat(40)]);
    const ambiguous = run('pr-assurance-reset.mjs', ['--yes']);
    assert.equal(ambiguous.status, 1); assert.match(ambiguous.stderr, /TENANT_REQUIRED/);
    const reset = run('pr-assurance-reset.mjs', ['--tenant', 'beta', '--yes']);
    assert.equal(reset.status, 0, reset.stderr); assert.match(reset.stdout, /tenant beta: removed 1 imported pull requests/);
    assert.deepEqual(await sql('SELECT (SELECT count(*)::int FROM tenant_acme.pr_assurance_pulls) AS acme, (SELECT count(*)::int FROM tenant_beta.pr_assurance_pulls) AS beta'), [{ acme: 1, beta: 0 }]);
    const migrate = run('migrate-pr-assurance.mjs', ['--tenant', 'acme']);
    assert.equal(migrate.status, 0, migrate.stderr); assert.match(migrate.stdout, /tenant acme: PR assurance add-on versions applied: 1, 2/);
    assert.equal(run('migrate-pr-assurance.mjs', []).status, 1, 'two tenants and none named');
});
