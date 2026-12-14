/** Whether a change opens on choosing its pull request (dynamic flow): see pull-gate.ts. */
import { describe, expect, it } from 'vitest';
import { needsPullRequest } from './pull-gate';
import type { ChangeRecord } from './types';

const revision = (sourceRevision: string | null, number = 1) => ({ id: `r${number}`, number, sourceRevision });
const change = (over: Partial<ChangeRecord> = {}): ChangeRecord => ({ id: 'c1', title: 'VP-184', applicationId: 'a1', isCurrentRevision: true,
  sourceRevision: null, revision: revision(null), revisions: [revision(null)], obligations: [], ...over });
const dynamic = { obligationWorkflow: true, prAssurance: true };

describe('a change that has no pull request yet', () => {
  it('opens on choosing one: a captured change has no commit on any revision', () => {
    expect(needsPullRequest(change(), dynamic)).toBe(true);
  });

  it('does not once an evaluation has bound it to a pull request commit, even on its first revision', () => {
    const sha = 'a'.repeat(40);
    expect(needsPullRequest(change({ revision: revision(sha, 2), revisions: [revision(null), revision(sha, 2)], sourceRevision: sha }), dynamic)).toBe(false);
    expect(needsPullRequest(change({ revisions: [revision(null), revision(sha, 2)] }), dynamic)).toBe(false);
  });

  it('leaves a deleted change, an earlier revision and the older flow as before', () => {
    expect(needsPullRequest(change({ archived: true }), dynamic)).toBe(false);
    expect(needsPullRequest(change({ isCurrentRevision: false }), dynamic)).toBe(false);
    expect(needsPullRequest(change(), { prAssurance: true })).toBe(false);
  });

  it('needs the inline Pull requests view (PR assurance on) to choose from', () => {
    expect(needsPullRequest(change(), { obligationWorkflow: true })).toBe(false);
  });
});
