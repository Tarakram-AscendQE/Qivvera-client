import { describe, expect, it } from 'vitest';
import { applyFilter, backing, backingSentence, decided, needsAction, nextNeedingAction, plain, progressWords, rejectedStatements, sourceInfo, type ReviewObligation } from './review-model';

const cite = (label: string, evidenceKind: string) => ({ label, evidenceKind, title: 't', quote: 'q', externalRef: 'r', url: null });
const ob = (id: string, reviewState: string, facts: ReviewObligation['facts'] = []): ReviewObligation => ({ id, version: 1, statement: 's', criticality: 'LOW', reviewState, proposedBy: 'p', title: id,
  category: 'C', suggestedSeverity: null, verificationIntent: 'v', acceptanceCriteria: [], affectedComponents: [], affectedApis: [], origin: 'GENERATED', facts, lastAction: null });

describe('review model', () => {
  it('counts what backs an obligation by source group, once per distinct source, and never scores it', () => {
    const o = ob('a', 'IN_REVIEW', [{ id: 'f1', statement: 's', kind: 'REQUIREMENT', step: 'agent.business_analyst', citations: [cite('E1', 'JIRA_ISSUE'), cite('E2', 'PR_DIFF')] },
      { id: 'f2', statement: 's2', kind: 'CONSTRAINT', step: 'agent.policy_analyst', citations: [cite('E1', 'JIRA_ISSUE')] }]);
    const b = backing(o);
    expect([b.statements, b.quotes, b.sources]).toEqual([2, 3, 2]);
    expect(backingSentence(b)).toBe('Backed by 2 statements from 2 sources: 1 Jira ticket, 1 code source.');
    expect(backingSentence(backing(ob('m', 'DRAFT')))).toBe('Added by hand: no agent evidence is attached.');
  });
  it('knows which obligations wait on this person, by role, and finds the next one after a decision (wrapping round)', () => {
    const list = [ob('a', 'IN_REVIEW'), ob('b', 'ACCEPTED'), ob('c', 'IN_REVIEW'), ob('d', 'DRAFT')];
    expect(list.map(o => needsAction(o, ['POLICY_AUTHORITY']))).toEqual([true, false, true, false]);
    expect(list.map(o => needsAction(o, ['AUTHOR']))).toEqual([false, false, false, true]);
    expect(needsAction(list[0]!, ['VIEWER'])).toBe(false);
    expect(nextNeedingAction(list, ['POLICY_AUTHORITY'], 'a')?.id).toBe('c');
    expect(nextNeedingAction(list, ['POLICY_AUTHORITY'], 'c')?.id).toBe('a');
    expect(nextNeedingAction([ob('a', 'ACCEPTED')], ['POLICY_AUTHORITY'], 'a')).toBeUndefined();
  });
  it('words progress, filters by state, and uses reader words for sources and agent names', () => {
    const list = [ob('a', 'ACCEPTED'), ob('b', 'REJECTED'), ob('c', 'IN_REVIEW')];
    expect(progressWords(list)).toBe('2 of 3 decided');
    expect(list.filter(decided)).toHaveLength(2);
    expect(applyFilter(list, 'IN_REVIEW').map(o => o.id)).toEqual(['c']);
    expect(applyFilter(list, 'ALL')).toHaveLength(3);
    expect(sourceInfo('XRAY_TEST').label).toBe('Xray test');
    expect(plain('agent.risk_historian: fact "x"')).toBe('Past incidents: statement "x"');
    expect(rejectedStatements([{ kind: 'DROPPED_CITATION', detail: 'agent.policy_analyst: fact "y"', raisedBy: 'CODE', candidate: null }, { kind: 'QUESTION', detail: 'z', raisedBy: 'CRITIC', candidate: null }])).toEqual(['Company policies: statement "y"']);
  });
});
