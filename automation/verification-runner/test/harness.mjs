/** Runs the real scripts against the made-up repository, a small application and a stand-in for GitHub's API. */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCRIPTS = fileURLToPath(new URL('../files/qivvera/', import.meta.url));
const REPO = fileURLToPath(new URL('./repo/', import.meta.url));
export const APP_SHA = 'a'.repeat(40), AUTOMATION_SHA = 'b'.repeat(40), RUN_ID = '3f0c1b2a-0000-4000-8000-123456789012';

/** A test of the made-up repository, by its file and title, as a plan names it. */
export function place(file, title) {
  const path = `tests/${file}.spec.ts`, line = readFileSync(join(REPO, path), 'utf8').split('\n').findIndex(l => l.includes(`test('${title}'`)) + 1;
  if (!line) throw new Error(`No test "${title}" in ${path}`);
  return { path, line };
}
export const ENVIRONMENT = place('environment', 'V1/qe-runs-head-commit');

async function serve(t, answer) {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', part => { body += part; }).on('end', () => {
      const { status = 200, json = {} } = answer({ method: request.method, url: request.url, headers: request.headers, body });
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(json));
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

/** The application: reports `versions` one after another, the last one from then on. */
export const application = (t, versions = [{ gitSha: 'aaaaaaa' }]) => {
  let asked = 0;
  return serve(t, () => ({ json: versions[Math.min(asked++, versions.length - 1)] }));
};
/** GitHub's API: answers with `statuses` one after another (201 at the end) and keeps what it was sent. */
export const github = async (t, statuses = []) => {
  const sent = [];
  const url = await serve(t, request => { sent.push({ ...request, body: JSON.parse(request.body) }); return { status: statuses[sent.length - 1] ?? 201 }; });
  return { url, sent };
};

export async function workspace(t, { base, tests, env = {} }) {
  const out = mkdtempSync(join(tmpdir(), 'qivvera-runner-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const all = { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_SHA: AUTOMATION_SHA, QIVVERA_AUTOMATION_SHA: AUTOMATION_SHA, QIVVERA_APP_SHA: APP_SHA,
    QIVVERA_RUN_ID: RUN_ID, QIVVERA_OUT: out, QIVVERA_TESTS: typeof tests === 'string' ? tests : JSON.stringify(tests), BASE_URL: base,
    QIVVERA_VERSION_URL: `${base}/version`, EXPECTED_SHA: 'aaaaaaa', ...env };
  const node = (script, args = [], more = {}) => new Promise(done => {
    const child = spawn(process.execPath, [join(SCRIPTS, script), ...args], { cwd: REPO, env: { ...all, ...more } });
    let output = '';
    child.stdout.on('data', part => { output += part; });
    child.stderr.on('data', part => { output += part; });
    child.on('close', code => done({ code, output }));
  });
  const read = name => (existsSync(join(out, name)) ? JSON.parse(readFileSync(join(out, name), 'utf8')) : null);
  return { out, node, facts: () => read('facts.json'), problem: () => read('problem.json')?.problem ?? null };
}
