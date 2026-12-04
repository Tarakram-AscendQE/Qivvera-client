import { describe, expect, it } from 'vitest';
import { changeStage } from './stage';

const base = { id: 'c1', obligationCount: 7, acceptedCount: 7, inReviewCount: 0, draftCount: 0, assessmentStatus: 'NOT_ASSESSED', disposition: null };
const pr = (over: Record<string, unknown> = {}) => ({ pullNumber: 8, headSha: 'b62db00', runId: 'r8', disposition: 'READY', summary: 'READY', latestStatus: 'COMPLETED', integrityFailed: false, ...over });

describe('changeStage with a result from Change Assurance', () => {
  it('names the PR whose result the change shows', () => {
    expect(changeStage({ ...base, disposition: 'READY', assessmentStatus: 'COMPLETED', prAssurance: pr() })).toMatchObject({ step: 4, status: 'Ready', tone: 'ready', detail: 'Result · PR #8 passed every rule' });
    expect(changeStage({ ...base, disposition: 'NOT_READY', assessmentStatus: 'COMPLETED', prAssurance: pr({ pullNumber: 6, disposition: 'NOT_READY' }) })).toMatchObject({ status: 'Not ready', detail: 'Result · PR #6 broke a rule', waitingOn: 'AUTHOR' });
    expect(changeStage({ ...base, disposition: 'INDETERMINATE', assessmentStatus: 'COMPLETED', prAssurance: pr({ pullNumber: 7, disposition: 'INDETERMINATE' }) })).toMatchObject({ status: 'Can’t decide yet', detail: 'Result · PR #7 has a rule not proven' });
  });

  it('a PR being evaluated shows as running; one that ended without a result, or whose evidence failed its check, gives no result', () => {
    expect(changeStage({ ...base, assessmentStatus: 'RUNNING', prAssurance: pr({ disposition: null, runId: null, latestStatus: 'RUNNING' }) })).toMatchObject({ status: 'Check running', detail: 'Plan & check · PR #8 is being evaluated' });
    expect(changeStage({ ...base, prAssurance: pr({ disposition: null, runId: null, latestStatus: 'TIMED_OUT' }) })).toMatchObject({ status: 'No result', tone: 'gap', waitingOn: 'EITHER' });
    expect(changeStage({ ...base, prAssurance: pr({ disposition: null, integrityFailed: true }) })).toMatchObject({ status: 'Result unavailable', tone: 'gap' });
  });

  it('without any PR result the change keeps its own stages', () => {
    expect(changeStage(base)).toMatchObject({ step: 3, status: 'Ready to plan and check' });
  });
});
