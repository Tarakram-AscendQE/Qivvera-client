import { openDatabase } from '../server/workflow-store.mjs';
import { migrateTenantSchema } from '../server/tenancy/tenant-schema.mjs';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

// As in scripts/dev.mjs: a remote database (for example Neon in the US) can take longer than Node's
// default 250 ms per address to accept a connection, so every address fails with ETIMEDOUT.
setDefaultAutoSelectFamilyAttemptTimeout(1000);

try { process.loadEnvFile('.env'); } catch {}

if (!process.env.DATABASE_URL)
    throw new Error('DATABASE_URL_REQUIRED');
const db = await openDatabase({ driver: 'postgres', connectionString: process.env.DATABASE_URL, sslMode: process.env.DATABASE_SSL_MODE ?? 'verify-full', ca: process.env.DATABASE_CA });
try {
    // The shared tenant list: schema 2 → 9, then the PR assurance add-on, which keeps its own ledger.
    await migrateTenantSchema(db);
    console.log('Schema 9 is current, and so are the PR assurance add-on tables. Existing evidence, resolution history, source receipts, drafting records, accounts and webhook receipts retained.');
}
catch {
    console.error('MIGRATION_FAILED: no secrets logged. Ask the database owner to inspect the failure.');
    process.exitCode = 1;
}
finally {
    await db.close();
}
