/**
 * Operator command for a tenant's store bindings (spec §5): where its graph store (one Neo4j per tenant, P-17) is.
 * Explicitly invoked; never run by the web runtime, build or tests' servers.
 *
 *   npm run stores -- list [--tenant <slug>]
 *   npm run stores -- bind-graph --uri bolt://host:7687 --user neo4j [--database neo4j] [--tenant <slug>]
 *   npm run stores -- unbind-graph [--tenant <slug>]
 *   npm run stores -- bind-vector --role <reader login> [--tenant <slug>]
 *
 * bind-vector names the tenant's read-only login for agent-written SQL (agents-permissions.sql, P-29); the backend
 * runs the agents' queries with it (P-32), so its password never leaves the backend.
 *
 * The password is read from QIVVERA_STORE_PASSWORD, never from the command line (which other users can see), and is
 * stored encrypted with QIVVERA_CREDENTIAL_KEY for that tenant only. Output never shows it. DATABASE_URL is required.
 */
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import { openDatabase } from '../server/workflow-store.mjs';
import { loadIntegrationSealer } from '../server/evaluation/credentials.mjs';
import { storeSecretScope } from '../server/evaluation/indexing.mjs';
import { resolveScriptTenant, takeTenantArgument } from '../server/tenancy/script-tenant.mjs';

const USAGE = `Store bindings (obligation workflow)
  npm run stores -- list [--tenant <slug>]
  npm run stores -- bind-graph --uri bolt://host:7687 --user <user> [--database neo4j] [--tenant <slug>]
  npm run stores -- unbind-graph [--tenant <slug>]
  npm run stores -- bind-vector --role <reader login> [--tenant <slug>]
The Neo4j (or reader login) password comes from QIVVERA_STORE_PASSWORD. DATABASE_URL and QIVVERA_CREDENTIAL_KEY must be set.`;
const GRAPH_URI = /^(?:bolt|neo4j)(?:\+s)?:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252})(?::[0-9]{1,5})?$/;
class UsageError extends Error {}

function options(args) {
    const out = {};
    for (let i = 0; i < args.length; i++) {
        const name = { '--uri': 'uri', '--user': 'user', '--database': 'database', '--role': 'role' }[args[i]];
        if (!name || i + 1 >= args.length) throw new UsageError(`Unexpected argument ${args[i]}.`);
        out[name] = args[++i];
    }
    return out;
}

export async function runStores(argv, env = process.env, print = console.log) {
    const { slug, rest } = takeTenantArgument(argv);
    const [command, ...args] = rest;
    if (!['list', 'bind-graph', 'unbind-graph', 'bind-vector'].includes(command)) throw new UsageError(USAGE);
    if (!env.DATABASE_URL) throw new UsageError('Set DATABASE_URL.');
    const database = { driver: 'postgres', connectionString: env.DATABASE_URL, sslMode: env.DATABASE_SSL_MODE ?? 'verify-full', ca: env.DATABASE_CA };
    const tenant = await resolveScriptTenant(database, slug);
    const db = await openDatabase({ ...database, schema: tenant.schemaName });
    const actor = env.QIVVERA_OPERATOR || `operator:${userInfo().username}`;
    try {
        if (command === 'list') {
            if (args.length) throw new UsageError('list takes no arguments.');
            const rows = (await db.transaction(c => c.query('SELECT scope, application_id, kind, provider, config, created_by, created_at FROM store_bindings ORDER BY kind'), true)).rows;
            print(JSON.stringify({ tenant: tenant.slug, bindings: rows.map(r => ({ scope: r.scope, applicationId: r.application_id, kind: r.kind, provider: r.provider,
                config: JSON.parse(r.config), createdBy: r.created_by, createdAt: r.created_at })) }, null, 2));
            return;
        }
        if (command === 'unbind-graph') {
            if (args.length) throw new UsageError('unbind-graph takes no arguments.');
            const removed = (await db.transaction(c => c.query("DELETE FROM store_bindings WHERE scope = 'TENANT' AND kind = 'GRAPH'"))).rowCount;
            print(JSON.stringify({ tenant: tenant.slug, removed }));
            return;
        }
        if (command === 'bind-vector') {
            const { role, ...extra } = options(args);
            if (Object.keys(extra).length || !role || !/^[a-z][a-z0-9_]{2,62}$/.test(role)) throw new UsageError('--role: the reader login name (lower case, letters, digits, _).');
            const secret = env.QIVVERA_STORE_PASSWORD ?? '';
            if (secret.length < 8) throw new UsageError('Set QIVVERA_STORE_PASSWORD to the reader login\'s password (at least 8 characters).');
            const vectorSealer = loadIntegrationSealer(env);
            if (!vectorSealer) throw new UsageError('Set QIVVERA_CREDENTIAL_KEY: the password is stored encrypted.');
            const sealedReader = vectorSealer.seal(secret, ...storeSecretScope(tenant.slug, 'VECTOR'));
            await db.transaction(c => c.query(`INSERT INTO store_bindings (id, scope, application_id, kind, provider, config, secret_ciphertext, key_id, created_by, created_at)
                VALUES ($1, 'TENANT', NULL, 'VECTOR', 'pgvector', $2, $3, $4, $5, $6)
                ON CONFLICT (scope, application_id, kind) DO UPDATE SET provider = EXCLUDED.provider, config = EXCLUDED.config, secret_ciphertext = EXCLUDED.secret_ciphertext,
                  key_id = EXCLUDED.key_id, created_by = EXCLUDED.created_by, created_at = EXCLUDED.created_at`,
            [randomUUID(), JSON.stringify({ role }), sealedReader.ciphertext, sealedReader.keyId, actor, new Date().toISOString()]));
            print(JSON.stringify({ tenant: tenant.slug, bound: { kind: 'VECTOR', provider: 'pgvector', role } }));
            return;
        }
        const { uri, user, database: graphDatabase = 'neo4j' } = options(args);
        if (!uri || !GRAPH_URI.test(uri)) throw new UsageError('--uri: bolt://host:port, neo4j://host:port, or with +s for TLS such as neo4j+s://abcd1234.databases.neo4j.io (Aura). No path, trailing slash or credentials.');
        if (!user || !/^[A-Za-z0-9_.-]{1,64}$/.test(user)) throw new UsageError('--user: the Neo4j user name.');
        // Neo4j Aura names the database after its instance ID, which may start with a digit (e.g. 1a2b3c4d).
        if (!/^[a-z0-9][a-z0-9.-]{0,62}$/.test(graphDatabase)) throw new UsageError('--database: a Neo4j database name (lower case letters, digits, . or -).');
        const password = env.QIVVERA_STORE_PASSWORD ?? '';
        if (password.length < 8) throw new UsageError('Set QIVVERA_STORE_PASSWORD to the Neo4j password (at least 8 characters).');
        const sealer = loadIntegrationSealer(env);
        if (!sealer) throw new UsageError('Set QIVVERA_CREDENTIAL_KEY: the password is stored encrypted.');
        const sealed = sealer.seal(password, ...storeSecretScope(tenant.slug, 'GRAPH'));
        const config = JSON.stringify({ uri, user, database: graphDatabase });
        await db.transaction(c => c.query(`INSERT INTO store_bindings (id, scope, application_id, kind, provider, config, secret_ciphertext, key_id, created_by, created_at)
            VALUES ($1, 'TENANT', NULL, 'GRAPH', 'neo4j', $2, $3, $4, $5, $6)
            ON CONFLICT (scope, application_id, kind) DO UPDATE SET provider = EXCLUDED.provider, config = EXCLUDED.config, secret_ciphertext = EXCLUDED.secret_ciphertext,
              key_id = EXCLUDED.key_id, created_by = EXCLUDED.created_by, created_at = EXCLUDED.created_at`,
        [randomUUID(), config, sealed.ciphertext, sealed.keyId, actor, new Date().toISOString()]));
        print(JSON.stringify({ tenant: tenant.slug, bound: { kind: 'GRAPH', provider: 'neo4j', uri, user, database: graphDatabase } }));
    } finally { await db.close(); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
    runStores(process.argv.slice(2)).catch(error => {
        console.error(error instanceof UsageError ? error.message : `STORES_FAILED: ${String(error?.message ?? error).split('\n')[0].replace(/postgres(ql)?:\/\/\S+/g, '<database>')}`);
        process.exitCode = 1;
    });
}
