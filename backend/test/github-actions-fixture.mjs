/**
 * A stand-in for GitHub Actions in the automation repository acme/verifiers (spec/verification-workflow/SPEC-test-execution.md), used by the
 * backend tests of a run and by the browser suite: one workflow, the runs it was asked to start, and the check runs they published.
 */
import { createHash } from 'node:crypto';
import { json } from './evaluation-fakes.mjs';
import { H1 } from './evaluation-agents-fixture.mjs';

export const REPO = 'https://api.github.com/repos/acme/verifiers', WORKFLOW = `${REPO}/actions/workflows/qivvera-verification.yml`;

/** `commit` is where the automation repository's default branch stands. */
export function actions(commit) {
  const hub = { head: H1, commit, workflow: { state: 'active' }, dispatch: () => new Response(null, { status: 204 }), runs: [], checks: [], cancels: [], dispatches: [], step: 'Run the tests', down: false };
  hub.answer = (url, init) => {
    if (hub.down) return json(500, {});
    if (url === 'https://api.github.com/repos/acme/app/pulls/6') return json(200, { head: { sha: hub.head } });
    if (url === `${REPO}/git/ref/heads/main`) return json(200, { object: { sha: hub.commit } });
    if (url === WORKFLOW) return hub.workflow ? json(200, hub.workflow) : json(404, {});
    if (url === `${WORKFLOW}/dispatches`) { hub.dispatches.push(JSON.parse(init.body)); return hub.dispatch(); }
    if (url.startsWith(`${WORKFLOW}/runs?`)) return json(200, { workflow_runs: hub.runs });
    const run = hub.runs.find(r => url.startsWith(`${REPO}/actions/runs/${r.id}`));
    if (run && url.endsWith('/cancel')) { hub.cancels.push(run.id); return json(202, {}); }
    if (run && url.includes('/jobs')) return json(200, { jobs: [{ name: 'Run the tests', status: 'in_progress', steps: [{ name: 'Set up job', status: 'completed' }, { name: hub.step, status: 'in_progress' }] }] });
    if (run) return json(200, run);
    if (url.startsWith(`${REPO}/commits/`)) return json(200, { check_runs: hub.checks });
    return json(599, { message: 'unexpected ' + url });
  };
  /** The run a dispatch leads to, as GitHub lists it. */
  hub.started = (id, over = {}) => { const run = { id: 77, repository: { id: 3 }, display_title: `qivvera verification ${id}`, head_sha: commit, status: 'in_progress', conclusion: null, updated_at: new Date().toISOString(), ...over }; hub.runs = [run]; return run; };
  hub.published = (id, content, over = {}) => { hub.checks = [{ id: 5, name: `qivvera-verification ${id}`, status: 'completed', app: { slug: 'github-actions' }, output: { text: JSON.stringify({ kind: 'qivvera.verification-run/1', runId: id, ...content }) }, ...over }]; };
  return hub;
}
/** A result as the workflow's reporter sends it. */
export const ran = (t, status = 'passed', errors = []) => ({ path: t.path, line: t.startLine, title: t.title, project: 'verifiers', attempt: 1, status, expectedStatus: 'passed', durationMs: 5, note: '', moreErrors: 0, errors });
export const step = (category, title) => ({ category, title });
export function evidenceOf(commit, id, tests, over = {}) {
  const body = JSON.stringify({ kind: 'qivvera.verification-evidence/1', runId: id, appCommit: H1, automationCommit: commit, status: 'passed', errors: [], appVersion: { start: 'v', end: 'v', same: true }, tests, ...over });
  return { evidence: body, sha256: createHash('sha256').update(body).digest('hex') };
}
