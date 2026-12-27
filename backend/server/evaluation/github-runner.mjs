/**
 * Where a plan's tests run: GitHub Actions in the application's automation repository, with that repository's own token
 * (spec/verification-workflow/SPEC-test-execution.md). The rest of Qivvera knows only these calls, so another runner can take
 * its place without changing plans or evidence.
 *
 *   ready()                the workflow file is there and can be started; fails with what is missing
 *   start(run, tests)      asks GitHub once. No answer is GITHUB_DISPATCH_UNCERTAIN: never repeated, the run is looked for by its id
 *   find(run) / get(run)   { id, url, commit, state: 'WAITING' | 'RUNNING' | 'ENDED', cancelled, changedAt } or null when there is none (yet)
 *   step(id)               the name of the step that is running now, for people to follow
 *   results(run, commit)   the text GitHub Actions published for this run, or null
 *   cancel(id)             asks GitHub to stop it; a run that already ended is left as it is
 */
import { InputError } from '../errors.mjs';
import { githubRequester, repositoryName } from '../pr-assurance/github.mjs';

export const WORKFLOW = 'qivvera-verification.yml';
const TITLE = runId => `qivvera verification ${runId}`;
const CHECK = runId => `qivvera-verification ${runId}`;
const unexpected = () => new InputError('GITHUB_UNEXPECTED_RUN', 'GitHub returned a run that Qivvera did not start.', 502);

export function createGitHubRunner({ token, repository, repositoryId, branch, fetchFn, timeoutMs }) {
    const call = githubRequester({ token, fetchFn, timeoutMs }), { path } = repositoryName(repository);
    const may = { read: `Actions: read on ${repository}`, write: `Actions: read and write on ${repository}`, checks: `Checks: read on ${repository}` };

    function toRun(raw, runId) {
        if (!Number.isSafeInteger(raw?.id) || raw.id < 1 || raw.repository?.id !== repositoryId || raw.display_title !== TITLE(runId) || !/^[0-9a-f]{40}$/.test(raw.head_sha ?? '')) throw unexpected();
        return { id: raw.id, url: `https://github.com/${repository}/actions/runs/${raw.id}`, commit: raw.head_sha,
            state: raw.status === 'completed' ? 'ENDED' : raw.status === 'in_progress' ? 'RUNNING' : 'WAITING', cancelled: raw.conclusion === 'cancelled',
            changedAt: Date.parse(raw.updated_at) || 0 };
    }

    return {
        async ready() {
            const workflow = await call('GET', `${path}/actions/workflows/${WORKFLOW}`, { permission: may.read, missing: true });
            if (!workflow) throw new InputError('WORKFLOW_MISSING', `Qivvera cannot find .github/workflows/${WORKFLOW} on the default branch of ${repository}, or the token has no "Actions" access there. Nothing was started.`, 409);
            if (workflow.state !== 'active') throw new InputError('WORKFLOW_DISABLED', `The workflow ${WORKFLOW} is turned off in ${repository}. Turn it on under Actions on GitHub. Nothing was started.`, 409);
        },

        start: (run, tests) => call('POST', `${path}/actions/workflows/${WORKFLOW}/dispatches`, { permission: may.write, uncertain: true, body: { ref: branch, inputs: {
            run_id: run.id, app_sha: run.headSha, automation_sha: run.automationCommit, tests: JSON.stringify(tests.map(t => ({ path: t.path, line: t.line }))) } } }),

        async find(run) {
            const since = new Date(Date.parse(run.createdAt) - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
            const query = new URLSearchParams({ event: 'workflow_dispatch', per_page: '50', created: `>=${since}` });
            const found = (await call('GET', `${path}/actions/workflows/${WORKFLOW}/runs?${query}`, { permission: may.read }))?.workflow_runs;
            const match = (Array.isArray(found) ? found : []).find(r => r?.display_title === TITLE(run.id));
            return match ? toRun(match, run.id) : null;
        },

        get: async run => toRun(await call('GET', `${path}/actions/runs/${Number(run.githubRunId)}`, { permission: may.read }), run.id),

        async step(id) {
            const jobs = (await call('GET', `${path}/actions/runs/${Number(id)}/jobs?per_page=10`, { permission: may.read }))?.jobs;
            const job = (Array.isArray(jobs) ? jobs : []).find(j => j?.status === 'in_progress');
            const name = (Array.isArray(job?.steps) ? job.steps : []).find(s => s?.status === 'in_progress')?.name ?? job?.name;
            return typeof name === 'string' ? name.slice(0, 200) : null;
        },

        /** Only what GitHub Actions itself wrote counts. If the publisher had to send it twice, both have the same text. */
        async results(run, commit) {
            const query = new URLSearchParams({ check_name: CHECK(run.id), filter: 'all', per_page: '10' });
            const checks = (await call('GET', `${path}/commits/${commit}/check-runs?${query}`, { permission: may.checks }))?.check_runs;
            const texts = (Array.isArray(checks) ? checks : []).filter(c => c?.name === CHECK(run.id) && c.app?.slug === 'github-actions' && c.status === 'completed')
                .sort((a, b) => a.id - b.id).map(c => c.output?.text ?? '');
            return texts[0] ?? null;
        },

        /** "No" from GitHub here usually means that the run just ended. Asking again later is harmless, so it is not an error. */
        async cancel(id) {
            try { await call('POST', `${path}/actions/runs/${Number(id)}/cancel`, { permission: may.write }); }
            catch (error) { if (error?.code !== 'GITHUB_UNAVAILABLE') throw error; }
        },
    };
}
