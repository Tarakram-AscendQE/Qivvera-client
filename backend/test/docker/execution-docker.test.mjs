/**
 * Whole test runs in real containers, against a small made-up application and test repository: npm run test:execution (needs Docker).
 * What the containers can reach, what they are given, and what is left behind.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRepositories } from '../../server/execution/repositories.mjs';
import { createContainers, sweep, WORKER_LABEL } from '../../server/execution/containers.mjs';
import { runTests } from '../../server/execution/run-tests.mjs';
import { startSteps } from '../../server/execution/start-steps.mjs';

const RUNNER = new URL('../playwright-runner/', import.meta.url), TOKEN = 'a-secret-github-token', workerId = `docker-test-${process.pid}`;
const APP = {
    'package.json': JSON.stringify({ name: 'made-up-app', version: '1.0.0', private: true }),
    'package-lock.json': JSON.stringify({ name: 'made-up-app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'made-up-app', version: '1.0.0' } } }),
    // Connects to its database by hand, so that this application needs no package.
    'prepare.js': `const u = new URL(process.env.DATABASE_URL), s = require('node:net').connect(+u.port, u.hostname, () => { console.log('database reached'); process.exit(0); }); s.on('error', e => { console.error(e.message); process.exit(1); });`,
    'server.js': `require('node:fs').writeFileSync(process.env.LOG_FILE, 'started');
        require('node:http').createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(q.url === '/version' ? { gitSha: process.env.GIT_SHA } : { ok: true })); }).listen(+process.env.PORT);`,
};
const PROBE = hostPort => `import { expect, test } from '@playwright/test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const reach = (url: string) => fetch(url, { signal: AbortSignal.timeout(4000) }).then(() => 'reached', () => 'no way');
test('V1/qe-runs-head-commit', async ({ request }) => { expect((await (await request.get('/version')).json()).gitSha).toBe(process.env.EXPECTED_SHA); });
test('no way out', async () => {
  for (const url of ['https://registry.npmjs.org/', 'http://1.1.1.1/', 'http://host.docker.internal:${hostPort}/', 'http://192.168.65.254:${hostPort}/', 'http://172.17.0.1:${hostPort}/']) expect(await reach(url), url).toBe('no way');
});
test('no rights and no secrets', async () => {
  expect(process.getuid!()).toBe(1000);
  expect(readFileSync('/proc/self/status', 'utf8')).toMatch(/CapEff:\\t0+\\n[\\s\\S]*NoNewPrivs:\\t1/);
  expect(existsSync('/var/run/docker.sock')).toBe(false);
  expect(existsSync('/work/.git')).toBe(false);
  expect(Object.values(process.env).filter(v => v!.includes('${TOKEN}'))).toEqual([]);
  expect(() => writeFileSync('/qivvera/runner/facts-reporter.mjs', '')).toThrow();
  expect(readFileSync(process.env.LOG_PATH!, 'utf8')).toBe('started');
  expect(() => writeFileSync(process.env.LOG_PATH!, '')).toThrow();
});
test('a page', async ({ page }) => { await page.goto('/'); await expect(page.locator('body')).toContainText('ok'); });
test('takes long', async () => { await new Promise(done => setTimeout(done, 50_000)); });
`;

const base = mkdtempSync(join(tmpdir(), 'qivvera-docker-')), github = join(base, 'github'), root = join(base, 'worker');
const host = createServer((_, response) => response.end('this computer'));
await new Promise(done => host.listen(0, '0.0.0.0', done));
const probe = PROBE(host.address().port), lineOf = title => probe.split('\n').findIndex(l => l.includes(`test('${title}'`)) + 1;
function repository(name, write) {
    const work = join(base, name), bare = join(github, 'made-up', `${name}.git`);
    mkdirSync(work, { recursive: true }); mkdirSync(bare, { recursive: true }); mkdirSync(root, { recursive: true });
    const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.test', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.test' } }).trim();
    git('init', '-q', '-b', 'main'); git('init', '-q', '--bare', bare); git('--git-dir', bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    write(work); git('add', '-A'); git('commit', '-q', '-m', 'one'); git('push', '-q', bare, 'HEAD:refs/heads/main');
    return git('rev-parse', 'HEAD');
}
const headSha = repository('app', work => { for (const [file, content] of Object.entries(APP)) writeFileSync(join(work, file), content); });
const automationCommit = repository('tests', work => {
    for (const file of ['package.json', 'package-lock.json']) cpSync(new URL(file, RUNNER), join(work, file));
    mkdirSync(join(work, 'tests')); writeFileSync(join(work, 'tests/probe.spec.ts'), probe);
    writeFileSync(join(work, 'playwright.config.ts'), `import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: './tests', timeout: 60_000, use: { baseURL: process.env.BASE_URL } });\n`);
});
const steps = startSteps({ format: 'qivvera.start-steps/1',
    application: { node: 22, install: ['npm ci'], database: 'postgres:16', prepare: ['node prepare.js'], start: 'node server.js', port: 3000, healthPath: '/health', versionPath: '/version',
        environment: { DATABASE_URL: '{{database_url}}', GIT_SHA: '{{commit_short}}', PORT: '3000', LOG_FILE: '{{log_file}}' } },
    tests: { install: ['npm ci'], environment: { BASE_URL: '{{app_url}}', EXPECTED_SHA: '{{commit_short}}', LOG_PATH: '{{log_file}}' } } });

test.after(async () => { host.close(); await sweep(workerId); rmSync(base, { recursive: true, force: true }); });

async function run(titles, { change = {}, signal, onStage } = {}) {
    const runId = randomUUID(), folder = join(root, 'runs', runId), stages = [];
    let log = '';
    const job = { runId, tenant: 'made_up', applicationId: 'app-1', headSha, automationCommit, tests: titles.map(title => ({ path: 'tests/probe.spec.ts', line: lineOf(title) })), steps: { ...steps, application: { ...steps.application, ...change } },
        development: { repository: 'made-up/app', token: TOKEN }, automation: { repository: 'made-up/tests', repositoryId: 7, branch: 'main', token: TOKEN } };
    let ended;
    try {
        ended = await runTests(job, { repositories: createRepositories({ root, origin: github }), containers: createContainers({ workerId, runId, signal }), folder, signal, log: text => { log += text; }, report: async s => { stages.push(s); onStage?.(s); } });
    } catch (error) { ended = { error }; }
    const left = [['ps', '--all'], ['network', 'ls'], ['volume', 'ls']].map(args => execFileSync('docker', [...args, '--quiet', '--filter', `label=com.qivvera.execution.run=${runId}`], { encoding: 'utf8' }).trim()).join('');
    assert.deepEqual({ left, folder: existsSync(folder) }, { left: '', folder: false }, 'nothing is left behind');
    assert.ok(!log.includes(TOKEN));
    return { ...ended, log, stages, facts: ended.facts && JSON.parse(ended.facts) };
}

test('whole runs in real containers', { concurrency: 3 }, async t => {
    await Promise.all([
        t.test('the asked tests run, with no way out, no rights and no secret', async () => {
            const { error, facts, stages, images } = await run(['V1/qe-runs-head-commit', 'no way out', 'no rights and no secrets', 'a page']);
            assert.equal(error, undefined, error && `${error.message}\n${error.log ?? ''}`);
            assert.deepEqual(facts.tests.map(x => [x.title, x.status, x.errors.map(e => e.message)]), ['V1/qe-runs-head-commit', 'no way out', 'no rights and no secrets', 'a page'].map(x => [x, 'passed', []]));
            assert.deepEqual([facts.appCommit, facts.automationCommit, facts.appVersion.same], [headSha, automationCommit, true]);
            assert.deepEqual(stages, ['Getting the code', 'Installing the tests', 'Checking the list of tests', 'Installing the application', 'Starting the application', 'Running the tests', 'Saving the results']);
            assert.ok(Object.values(images).every(image => /@?sha256:[0-9a-f]{64}$/.test(image)), JSON.stringify(images));
        }),
        t.test('an application that stops, or says another commit, gives no facts and says why', async () => {
            const stops = await run(['a page'], { change: { start: 'node -e "console.error(\'no licence\');process.exit(3)"' } });
            assert.match(stops.error.message, /stopped right after it was started/);
            assert.match(stops.log, /no licence/);
            const other = await run(['a page'], { change: { environment: { ...steps.application.environment, GIT_SHA: 'other' } } });
            assert.match(other.error.message, /another commit is running than/);
        }),
        t.test('stopping a run in the middle of its tests removes everything', async () => {
            const stop = new AbortController();
            const stopped = await run(['takes long'], { signal: stop.signal, onStage: s => { if (s === 'Running the tests') setTimeout(() => stop.abort(), 1500); } });
            assert.equal(stopped.error?.constructor.name, 'RunStopped', stopped.error?.message);
        }),
    ]);
    assert.equal(execFileSync('docker', ['ps', '--all', '--quiet', '--filter', `label=${WORKER_LABEL}=${workerId}`], { encoding: 'utf8' }).trim(), '');
});
