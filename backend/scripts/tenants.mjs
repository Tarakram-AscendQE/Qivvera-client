/**
 * Operator command for tenants:
 *
 *   npm run tenants -- list
 *   npm run tenants -- create <slug> --name "<display name>"
 *   npm run tenants -- adopt-public <slug> [--name "<display name>"]
 *   npm run tenants -- release-public <slug>
 *
 * DATABASE_URL must be set in the environment for this command. Unlike `npm run migrate`, it never reads
 * .env, so a forgotten .env cannot point adopt-public at the wrong database. Output is JSON; errors print a
 * code only, never a connection string or a secret.
 */
import { userInfo } from 'node:os';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { openTenantRegistry } from '../server/tenancy/registry.mjs';
import { adoptPublic, releasePublic } from '../server/tenancy/adopt.mjs';
import { provisionTenant } from '../server/tenancy/provision.mjs';

// As in migrate.mjs: a remote database can take longer than Node's default 250 ms per address.
setDefaultAutoSelectFamilyAttemptTimeout(1000);

const USAGE = `Usage:
  npm run tenants -- list
  npm run tenants -- create <slug> --name "<display name>"
  npm run tenants -- adopt-public <slug> [--name "<display name>"]
  npm run tenants -- release-public <slug>`;
class UsageError extends Error {}

function parse(argv) {
    const [command, ...rest] = argv, positional = [], options = {};
    for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--name') {
            if (i + 1 >= rest.length) throw new UsageError('--name needs a value.');
            options.name = rest[++i];
        } else if (rest[i].startsWith('--')) throw new UsageError(`Unknown option ${rest[i]}.`);
        else positional.push(rest[i]);
    }
    const expected = { list: 0, create: 1, 'adopt-public': 1, 'release-public': 1 }[command];
    const named = { create: 'required', 'adopt-public': 'optional' }[command];
    if (expected === undefined || positional.length !== expected || (options.name !== undefined && !named) ||
        (named === 'required' && options.name === undefined)) throw new UsageError(USAGE);
    return { command, slug: positional[0], name: options.name };
}

async function main(argv) {
    const { command, slug, name } = parse(argv);
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL_REQUIRED');
    const database = { connectionString: process.env.DATABASE_URL, sslMode: process.env.DATABASE_SSL_MODE ?? 'verify-full', ca: process.env.DATABASE_CA };
    const createdBy = process.env.QIVVERA_OPERATOR || `operator:${userInfo().username}`;
    // Running create again finishes a tenant left PENDING, SCHEMA_READY or FAILED.
    if (command === 'create') return provisionTenant(database, { slug, displayName: name, createdBy });
    if (command === 'adopt-public') return adoptPublic(database, { slug, displayName: name ?? slug, createdBy });
    if (command === 'release-public') return releasePublic(database, slug);
    const registry = await openTenantRegistry(database);
    try { return await registry.list(); } finally { await registry.close(); }
}

try {
    console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2));
} catch (error) {
    if (error instanceof UsageError) { console.error(error.message); process.exitCode = 2; }
    else {
        // Only fixed codes are printed. A driver message could contain connection details.
        console.error(/^[A-Z][A-Z0-9_]+$/.test(error?.message ?? '') ? error.message : 'TENANTS_COMMAND_FAILED');
        process.exitCode = 1;
    }
}
