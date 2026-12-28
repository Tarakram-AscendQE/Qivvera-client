/** What a run of tests/bank.spec.ts leads to, for the tests of a run and the browser suite: GitHub as Qivvera reads it, and the facts the runner writes. */
import { json } from './evaluation-fakes.mjs';
import { H1 } from './evaluation-agents-fixture.mjs';

export const AUTOMATION_HEAD = 'https://api.github.com/repos/acme/verifiers/git/ref/heads/main';
/** A stand-in for GitHub before a run starts: where the pull request and the automation repository's default branch (`commit`) stand. Nothing else is asked. */
export function github(commit) {
  const hub = { head: H1, commit };
  hub.answer = url => {
    if (url === 'https://api.github.com/repos/acme/app/pulls/6') return json(200, { head: { sha: hub.head } });
    if (url === AUTOMATION_HEAD) return json(200, { object: { sha: hub.commit } });
    return json(599, { message: 'unexpected ' + url });
  };
  return hub;
}
/** One test's facts, as the runner's reporter writes them. */
export const ran = (t, status = 'passed', errors = []) => ({ path: t.path, line: t.startLine, title: t.title, project: 'verifiers', attempt: 1, status, expectedStatus: 'passed', durationMs: 5, note: '', moreErrors: 0, errors });
export const step = (category, title) => ({ category, title });
export const factsOf = (commit, id, tests, over = {}) => JSON.stringify({ kind: 'qivvera.verification-evidence/1', runId: id, appCommit: H1, automationCommit: commit, status: 'passed', errors: [],
  appVersion: { start: 'v', end: 'v', same: true }, tests, ...over });
