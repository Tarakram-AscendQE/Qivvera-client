/**
 * In the dynamic flow a change is worked through its one pull request, so a change with none yet opens on the change
 * page's Pull requests view (the header's Pull requests option) to choose it: right after capture, and again whenever
 * the person comes back to it without having chosen one.
 *
 * "None yet" is read from the change itself, not from GitHub's list of open pull requests: starting an evaluation binds
 * the change to the pull request's commit as a new revision (a captured change has no commit on any revision). So a
 * change whose pull request was merged or closed still opens on its requirements. A deleted change and an earlier
 * revision are read-only, and open as before. The view needs PR assurance on (it is drawn inside the change page).
 */
import type { ChangeRecord } from './types';

export function needsPullRequest(change: ChangeRecord, capabilities: Readonly<Record<string, unknown>>): boolean {
  if (!capabilities['obligationWorkflow'] || !capabilities['prAssurance'] || change.archived || !change.isCurrentRevision) return false;
  return !change.sourceRevision && ![change.revision, ...change.revisions].some(revision => !!revision.sourceRevision);
}
