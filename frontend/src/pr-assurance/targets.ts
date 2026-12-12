import { field, list } from '../json';
import { text } from '../shell-contract';

/** True when a pull request's head commit is a change's declared source commit (a 7–40 character prefix). */
export function headMatchesRevision(headSha: unknown, sourceRevision: unknown): boolean {
  const revision = text(sourceRevision).toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(revision) && text(headSha).toLowerCase().startsWith(revision);
}

/**
 * Where "Run assurance" on a change takes the person: the imported pull request whose head is the
 * change's declared source commit (a 7–40 character prefix), or else the application's pull requests.
 */
export function prAssuranceTarget(applicationId: string, scenario: unknown, sourceRevision: unknown): string {
  const base = `#/pr-assurance/apps/${applicationId}`;
  const match = list(field(scenario, 'pulls')).find(entry => headMatchesRevision(field(field(entry, 'pull'), 'headSha'), sourceRevision));
  return match ? `${base}/pulls/${text(field(match, 'number'))}` : base;
}
