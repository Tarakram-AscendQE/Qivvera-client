/**
 * One test run, from the two commits to the facts (spec/verification-workflow/SPEC-execution-worker.md). It decides nothing about the
 * result, and touches no database: the worker gives it a job and stores what it returns.
 *
 * Ends in one of three ways: the text of the facts; a RunProblem, whose message a person can act on; or RunStopped.
 * Whatever happens, its containers, networks, volumes and folder are gone afterwards.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { RunProblem, RunStopped } from './commands.mjs';
import { NODE_IMAGES, DATABASE_IMAGES, filledIn } from './start-steps.mjs';

const RUNNER = fileURLToPath(new URL('./runner/', import.meta.url));
const MINUTE = 60_000;
/** The tests end themselves after 12 minutes (runner/tests.mjs); the container gets a little longer to write down what ran. */
const LIMIT = { install: 5 * MINUTE, check: 3 * MINUTE, prepare: 3 * MINUTE, database: MINUTE, start: MINUTE, tests: 14 * MINUTE };
const LOG_FILE = '/qivvera/log/app.log';
/** Prints what an address of the application answers; ends with 1 when it does not answer with success. */
const ASK = 'fetch(process.argv[1],{redirect:"error",signal:AbortSignal.timeout(4000)}).then(async r=>{process.stdout.write((await r.text()).slice(0,10000));process.exitCode=r.ok?0:1},()=>{process.exitCode=1})';

/** The Playwright version the tests are locked to: its image holds exactly the browsers that version needs. */
async function playwrightImage(folder) {
    const problem = 'The test repository has no package-lock.json with an exact version of @playwright/test.';
    let version;
    try { version = JSON.parse(await readFile(join(folder, 'package-lock.json'), 'utf8')).packages?.['node_modules/@playwright/test']?.version; } catch { throw new RunProblem(problem); }
    if (typeof version !== 'string' || !/^1\.\d{1,3}\.\d{1,3}$/.test(version)) throw new RunProblem(problem);
    return `mcr.microsoft.com/playwright:v${version}-noble`;
}

/**
 * `job`: { runId, tenant, applicationId, headSha, automationCommit, tests: [{ path, line }], steps, development: { repository, token },
 * automation: { repository, repositoryId, branch, token } }. `report` is told each stage as it starts, and `log` what the programs print.
 */
export async function runTests(job, { repositories, containers, folder, report = async () => {}, log = () => {}, signal }) {
    const { application, tests } = job.steps, at = { app: join(folder, 'app'), tests: join(folder, 'tests') }, short = job.headSha.slice(0, 7);
    const password = randomBytes(18).toString('hex');
    const values = { commit: job.headSha, commit_short: short, database_url: `postgres://qivvera:${password}@database:5432/qivvera`, log_file: LOG_FILE, app_url: `http://localhost:${application.port}` };
    const stage = async name => { signal?.throwIfAborted(); log(`\n== ${name} ==\n`); await report(name); };

    /** Runs commands one after another; the first one that fails ends the run with `problem`. */
    async function each(commands, problem, timeoutMs, container) {
        for (const command of commands) {
            log(`$ ${command}\n`);
            const done = await containers.once({ ...container, command: ['sh', '-c', command], timeoutMs, onOutput: chunk => log(chunk.toString('utf8')) });
            if (done.timedOut) throw new RunProblem(`${problem} "${command}" was still running after ${timeoutMs / MINUTE} minutes.`);
            if (done.code !== 0) throw new RunProblem(`${problem} "${command}" ended with an error.`);
        }
    }
    const ask = path => containers.inside('app', ['node', '-e', ASK, `${values.app_url}${path}`]);

    try {
        await stage('Getting the code');
        await mkdir(folder, { recursive: true, mode: 0o700 });
        const { development, automation } = job, common = { tenant: job.tenant, applicationId: job.applicationId, signal };
        await repositories.testRepository({ ...common, ...automation, commit: job.automationCommit, target: at.tests });
        await repositories.application({ ...development, commit: job.headSha, target: at.app, signal });
        const images = { tests: await playwrightImage(at.tests), app: NODE_IMAGES[application.node], ...(application.database ? { database: DATABASE_IMAGES[application.database] } : {}) }, used = {};
        for (const [role, reference] of Object.entries(images)) used[role] = await containers.image(reference);
        for (const volume of ['app-files', 'test-files', 'runner', 'out', 'app-log']) await containers.volume(volume);
        const empty = join(folder, 'empty');
        await mkdir(empty);
        await Promise.all([['app-files', at.app], ['test-files', at.tests], ['runner', RUNNER], ['out', empty], ['app-log', empty]].map(([volume, from]) => containers.fill(volume, from, images.app)));
        await rm(folder, { recursive: true, force: true });
        await containers.network('install', { internal: false });
        await containers.network('run', { internal: true });

        const forTests = { image: images.tests, workdir: '/work', memory: '2g', volumes: { 'test-files': '/work' }, values: { HOME: '/tmp', CI: '1' } };
        await stage('Installing the tests');
        await each(tests.install, 'The tests could not be installed.', LIMIT.install, { ...forTests, role: 'tests-install', network: 'install' });

        /** Qivvera's own script in the test container. What it refuses, it writes down. */
        const runner = async (command, limit, network) => {
            const done = await containers.once({ ...forTests, role: `tests-${command}`, ...network, volumes: { ...forTests.volumes, runner: '/qivvera/runner:ro', out: '/qivvera/out', 'app-log': '/qivvera/log:ro' },
                values: { ...forTests.values, ...filledIn(tests.environment, values), QIVVERA_RUN_ID: job.runId, QIVVERA_APP_SHA: job.headSha, QIVVERA_AUTOMATION_SHA: job.automationCommit, QIVVERA_OUT: '/qivvera/out',
                    QIVVERA_VERSION_URL: `${values.app_url}${application.versionPath}`, QIVVERA_TESTS: JSON.stringify(job.tests.map(({ path, line }) => ({ path, line }))) },
                command: ['node', '/qivvera/runner/tests.mjs', command], timeoutMs: limit, onOutput: chunk => log(chunk.toString('utf8')) });
            const refused = await containers.read('out', 'problem.json', images.app);
            let why = null;
            if (refused !== null) try { why = JSON.parse(refused).problem; } catch { /* said below */ }
            if (typeof why === 'string' && why) throw new RunProblem(why.slice(0, 1500));
            if (done.timedOut) throw new RunProblem('The tests were still running when their time was over, and reported nothing.');
            if (done.code !== 0) throw new RunProblem('The tests stopped before they could report anything.');
        };
        // Before the application is built, so that a wrong list is reported early.
        await stage('Checking the list of tests');
        await runner('check', LIMIT.check, {});

        const forApp = { image: images.app, workdir: '/work', memory: '1536m', volumes: { 'app-files': '/work', 'app-log': '/qivvera/log' }, values: { HOME: '/tmp', ...filledIn(application.environment, values) } };
        await stage('Installing the application');
        await each(application.install, 'The application could not be installed or built at this commit.', LIMIT.install, { ...forApp, role: 'app-install', network: 'install' });

        await stage('Starting the application');
        if (application.database) {
            await containers.start({ role: 'database', image: images.database, network: 'run', alias: 'database', memory: '768m', user: null, capabilities: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'],
                tmpfs: ['/var/lib/postgresql/data:size=512m'], values: { POSTGRES_USER: 'qivvera', POSTGRES_PASSWORD: password, POSTGRES_DB: 'qivvera' } });
            // Over the network: while the database is being created, it answers only inside its own container.
            await until(LIMIT.database, async () => (await containers.inside('database', ['pg_isready', '--host', 'database', '--username', 'qivvera'])).code === 0, 'The database for the run did not start.');
        }
        await each(application.prepare, 'The application\'s database could not be prepared at this commit.', LIMIT.prepare, { ...forApp, role: 'app-prepare', network: 'run' });
        log(`$ ${application.start}\n`);
        await containers.start({ ...forApp, role: 'app', network: 'run', command: ['sh', '-c', `exec ${application.start}`] });
        try {
            await until(LIMIT.start, async () => {
                if ((await ask(application.healthPath)).code === 0) return true;
                if (!await containers.isRunning('app')) throw new RunProblem('The application stopped right after it was started at this commit.');
                return false;
            }, `The application did not answer at ${application.healthPath} within ${LIMIT.start / 1000} seconds.`);
            const version = await ask(application.versionPath);
            if (version.code !== 0) throw new RunProblem(`The application does not say which commit is running: ${application.versionPath} did not answer.`);
            if (!version.stdout.includes(short)) throw new RunProblem(`The application says at ${application.versionPath} that another commit is running than ${short}.`);
        } catch (error) { if (error instanceof RunProblem) log(await containers.printed('app')); throw error; }

        await stage('Running the tests');
        await runner('run', LIMIT.tests, { shareNetworkOf: 'app' });
        await stage('Saving the results');
        const facts = await containers.read('out', 'facts.json', images.app);
        if (facts === null) throw new RunProblem('The tests ended without results.');
        return { facts, images: used };
    } catch (error) {
        throw signal?.aborted ? new RunStopped('stopped') : error;
    } finally {
        await containers.remove();
        if (existsSync(folder)) await rm(folder, { recursive: true, force: true });
    }

    async function until(limit, ready, problem) {
        for (const end = Date.now() + limit; Date.now() < end; await sleep(500, undefined, { signal })) if (await ready()) return;
        throw new RunProblem(problem);
    }
}
