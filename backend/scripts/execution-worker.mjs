/**
 * The execution worker: runs the tests of approved plans in containers on this computer (npm run worker:tests in backend/).
 * Spec: spec/verification-workflow/SPEC-execution-worker.md. Never run in the web server. No secret is printed.
 *
 * Each round visits every ACTIVE + READY tenant and takes at most one waiting run inside that tenant's context, so a run is only ever claimed,
 * worked on and ended in its own tenant's schema. One run at a time. A tenant whose schema is out of date is skipped and named.
 *
 *   QIVVERA_EXECUTION_DATABASE_URL   its own database login (server/evaluation/execution-permissions.sql); without it, DATABASE_URL
 *   QIVVERA_CREDENTIAL_KEY           the backend's key, to read the repositories' tokens
 *   QIVVERA_EXECUTION_FOLDER         where the clones are kept; default ~/.qivvera/execution
 *   QIVVERA_EXECUTION_WORKER_ID      default local-worker; a second worker on this computer needs another one
 *
 * Docker on one computer is for our own demo repositories. Customers' code needs a separate machine for each run.
 */
import { mkdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openEvaluationService, loadEvaluationConfig } from '../server/evaluation/service.mjs';
import { requireEvaluation } from '../server/evaluation/migration.mjs';
import { dockerProblem, sweep } from '../server/execution/containers.mjs';
import { onlyWorkerFor } from '../server/execution/one-worker.mjs';
import { createRepositories } from '../server/execution/repositories.mjs';
import { workOnce } from '../server/execution/worker.mjs';
import { withTenant } from '../server/tenancy/context.mjs';
import { createTenantGate } from '../server/tenancy/gate.mjs';
import { openTenantRegistry } from '../server/tenancy/registry.mjs';
import { openDatabase } from '../server/workflow-store.mjs';

// As in dev.mjs: a remote database can take longer than Node's default 250 ms per address to accept a connection.
setDefaultAutoSelectFamilyAttemptTimeout(1000);
const REPOSITORY = fileURLToPath(new URL('../../', import.meta.url));
const say = message => console.log(`${new Date().toISOString()} ${message}`);
const complain = message => console.error(`${new Date().toISOString()} ${message}`);
/** Only what the operator can act on; never the values. */
class Setup extends Error {}

const stopping = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
    if (stopping.signal.aborted) process.exit(1);
    say('Stopping. A run that is going is ended first; press again to leave at once.');
    stopping.abort();
});

function settings(env = process.env) {
    const connectionString = env.QIVVERA_EXECUTION_DATABASE_URL || env.DATABASE_URL;
    if (!connectionString) throw new Setup('Set QIVVERA_EXECUTION_DATABASE_URL (or DATABASE_URL) to the backend\'s database.');
    if (!env.QIVVERA_CREDENTIAL_KEY) throw new Setup('Set QIVVERA_CREDENTIAL_KEY to the backend\'s key, or the repositories\' tokens cannot be read.');
    const workerId = env.QIVVERA_EXECUTION_WORKER_ID || 'local-worker';
    if (!/^[A-Za-z0-9-]{8,64}$/.test(workerId)) throw new Setup('QIVVERA_EXECUTION_WORKER_ID: 8 to 64 letters, digits or -.');
    const root = env.QIVVERA_EXECUTION_FOLDER || join(homedir(), '.qivvera', 'execution');
    if (!isAbsolute(root)) throw new Setup('QIVVERA_EXECUTION_FOLDER must be a whole path.');
    const inside = relative(REPOSITORY, resolve(root));
    if (!inside.startsWith('..') && !isAbsolute(inside)) throw new Setup('QIVVERA_EXECUTION_FOLDER must be outside Qivvera\'s own repository.');
    const every = Number(env.QIVVERA_EXECUTION_POLL_MS ?? 3000);
    if (!Number.isInteger(every) || every < 1000 || every > 60_000) throw new Setup('QIVVERA_EXECUTION_POLL_MS: 1000 to 60000.');
    return { workerId, every, folder: join(resolve(root), workerId), ownLogin: !!env.QIVVERA_EXECUTION_DATABASE_URL,
        database: { driver: 'postgres', connectionString, sslMode: env.DATABASE_SSL_MODE ?? 'verify-full', ca: env.DATABASE_CA } };
}

async function outOfDate(db) {
    try { await requireEvaluation(db); }
    catch (error) { throw /^EVALUATION_/.test(error?.message ?? '') || error?.code === '42P01' ? new Error('TENANT_SCHEMA_OUT_OF_DATE') : error; }
}

const open = [];
let release;
try {
    const { workerId, every, folder, database, ownLogin } = settings();
    const docker = await dockerProblem();
    if (docker) throw new Setup(`${docker} Start Docker, then start the worker again.`);
    release = await onlyWorkerFor(folder);
    if (!release) throw new Setup(`Another worker with the id ${workerId} is already running on this computer.`);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const left = await sweep(workerId);
    if (left.length) complain(`Some containers of an earlier run could not be removed: ${left.join(' ')}`);
    await rm(join(folder, 'runs'), { recursive: true, force: true });

    const config = loadEvaluationConfig();
    // One shared handle per purpose; the tenant comes from withTenant in each step, never from a run.
    const evaluation = await openEvaluationService({ database, worker: true, deferSchemaCheck: true, githubWrite: config.githubWrite, publicOrigin: process.env.PUBLIC_ORIGIN || null });
    open.push(evaluation);
    const registry = await openTenantRegistry(database), gateDb = await openDatabase(database);
    open.push(registry, gateDb);
    const gate = createTenantGate(gateDb, outOfDate), repositories = createRepositories({ root: folder }), skipped = new Set();
    say(`The execution worker ${workerId} is ready${ownLogin ? '' : ' (with the backend\'s own database login: for local use only)'}. It waits for test runs.`);

    let trouble = null;
    while (!stopping.signal.aborted) {
        let worked = false;
        try {
            for (const tenant of await registry.listReady()) {
                if (stopping.signal.aborted) break;
                try { await gate.check(tenant); skipped.delete(tenant.slug); }
                catch (error) {
                    if (error?.message !== 'TENANT_SCHEMA_OUT_OF_DATE') throw error;
                    if (!skipped.has(tenant.slug)) complain(`Tenant ${tenant.slug} is skipped: its database schema is out of date (npm run migrate).`);
                    skipped.add(tenant.slug);
                    continue;
                }
                const report = (what, error) => complain(`${what} tenant=${tenant.slug} ${error?.code ?? ''} ${error?.message ?? ''}`.trim());
                const done = await withTenant(tenant, () => workOnce({ queue: evaluation.runQueue, workerId, folder, repositories, stopping: stopping.signal, report }));
                if (!done.worked) continue;
                worked = true;
                say(`tenant=${tenant.slug} run=${done.runId} ${done.status}`);
                // Whatever a run could not remove itself, for example because Docker was restarted.
                await sweep(workerId);
            }
            if (trouble) say('Working again.');
            trouble = null;
        } catch (error) {
            // The database may be away for a while, for example after this computer slept. Said once, then tried again.
            const now = `${error?.code ?? ''} ${error?.message ?? error}`.trim();
            if (now !== trouble) complain(`Trying again: ${now}`);
            trouble = now;
        }
        if (!worked) await sleep(every, undefined, { signal: stopping.signal }).catch(() => {});
    }
    say('Stopped.');
} catch (error) {
    complain(error instanceof Setup ? error.message : `The execution worker could not start: ${error?.code ?? ''} ${error?.message ?? error}`);
    process.exitCode = 1;
} finally {
    for (const each of open.reverse()) await each.close();
    await release?.();
}
