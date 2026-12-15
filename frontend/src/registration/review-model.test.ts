import { describe, expect, it } from 'vitest';
import { applyFilter, draftsToSend, originWords, waitingForAnswer, backing, describeRejected, backingSentence, decided, droppedByWords, isSpeculated, needsAction, nextNeedingAction, plain, progressWords, rejectedStatements, sourceInfo, speculationView, speculationWhy, type Idea, type ReviewObligation } from './review-model';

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

  it('describes each of the three reasons a claim is rejected, keeps quote marks inside the statement and the quote, and shows any other shape as written', () => {
    const quoted = describeRejected('Company policies: statement "It says "last four" here" quotes text that is not in E17 exactly: "shown ("**** 4421") in".');
    expect(quoted).toMatchObject({ who: 'Company policies', statement: 'It says "last four" here', quote: 'shown ("**** 4421") in' });
    expect(quoted.why).toMatch(/^The quote the agent gave was not found exactly in the source/);
    expect(describeRejected('Past incidents: statement "X" cites E99, which this evaluation never saw.')).toMatchObject({ who: 'Past incidents', statement: 'X', quote: null });
    expect(describeRejected('Past incidents: statement "X" cites E99, which this evaluation never saw.').why).toMatch(/never read/);
    expect(describeRejected('Business rules: statement "X" states a requirement that rests only on the pull request\'s own code.').why).toMatch(/cannot prove a requirement/);
    const odd = describeRejected('Something else entirely');
    expect(odd).toEqual({ who: null, statement: null, why: null, quote: null, raw: 'Something else entirely' });
  });
});

const idea = (id: string, status: Idea['status'], over: Partial<Idea> = {}): Idea => ({ id, status, title: `Idea ${id}`, statement: 's', category: 'SECURITY', suggestedSeverity: 'HIGH', verificationIntent: 'v',
  acceptanceCriteria: ['a'], affectedComponents: [], affectedApis: [], proposerReasoning: 'because', toConfirm: 'a policy', basisFacts: [], criticReason: 'r', criticConcern: 'c', criticChecked: 'k',
  droppedBy: null, dropReason: null, decidedBy: null, decidedAt: null, note: null, obligationId: null, createdAt: '2026-12-15T10:00:00.000Z', ...over });

describe('speculation view', () => {
  it('says nothing for a server that sends no speculation, and for an evaluation that never had the steps it says only that', () => {
    expect(speculationView({})).toEqual({ kind: 'ABSENT' });
    expect(speculationView({ speculation: { state: 'NOT_IN_THIS_EVALUATION', reason: null }, speculations: [] })).toEqual({ kind: 'NOT_IN_THIS_EVALUATION' });
  });
  it('shows no idea at all when speculation was not validated, whatever the payload carries', () => {
    const view = speculationView({ speculation: { state: 'FAILED', reason: 'OUTPUT_INVALID' }, speculations: [idea('a', 'PROPOSED')] });
    expect(view).toEqual({ kind: 'NOT_VALIDATED', code: 'OUTPUT_INVALID' });
    expect(speculationView({ speculation: { state: 'OFF', reason: 'SWITCHED_OFF' } })).toEqual({ kind: 'NOT_VALIDATED', code: 'SWITCHED_OFF' });
  });
  it('splits saved ideas into kept, already handled and dropped, in the order saved', () => {
    const view = speculationView({ speculation: { state: 'DONE', reason: null }, speculations: [idea('a', 'PROPOSED'), idea('b', 'SUBMITTED'), idea('c', 'DROPPED', { droppedBy: 'CRITIC' }),
      idea('d', 'DISMISSED'), idea('e', 'PROPOSED')] });
    expect(view.kind).toBe('DONE');
    if (view.kind !== 'DONE') return;
    expect(view.kept.map(i => i.id)).toEqual(['a', 'e']);
    expect(view.handled.map(i => i.id)).toEqual(['b', 'd']);
    expect(view.dropped.map(i => i.id)).toEqual(['c']);
  });
  it('words the reason a step did not run in plain words, and falls back to a plain sentence for a code it does not know', () => {
    expect(speculationWhy('SWITCHED_OFF')).toMatch(/switched off/i);
    expect(speculationWhy('OUTPUT_INVALID')).toMatch(/could not be used/);
    expect(speculationWhy('TOOL_LIMIT')).toMatch(/lookups/);
    expect(speculationWhy('NOT_SAVED')).toMatch(/not saved/i);
    expect(speculationWhy('SOMETHING_NEW')).toBe('A speculation step did not finish.');
    expect(speculationWhy(null)).toBe('A speculation step did not finish.');
  });
  it('names who dropped an idea in words', () => {
    expect(droppedByWords('CRITIC')).toBe('the Critic');
    expect(droppedByWords('CODE')).toBe('an automatic check');
    expect(droppedByWords(null)).toBe('a check');
  });
});

describe('speculated obligations in the list', () => {
  it('knows a speculated obligation by its origin, and filters to them without confusing the filter with a review state', () => {
    const list = [ob('a', 'IN_REVIEW'), { ...ob('b', 'IN_REVIEW'), origin: 'SPECULATED' }, { ...ob('c', 'ACCEPTED'), origin: 'SPECULATED' }, { ...ob('d', 'DRAFT'), origin: 'MANUAL' }];
    expect(list.map(isSpeculated)).toEqual([false, true, true, false]);
    expect(applyFilter(list, 'SPECULATED').map(o => o.id)).toEqual(['b', 'c']);
    expect(applyFilter(list, 'IN_REVIEW').map(o => o.id)).toEqual(['a', 'b']);
    expect(applyFilter(list, 'ALL')).toHaveLength(4);
  });
});

describe('review model: what Send all sends', () => {
  const made = (id: string, state: string, origin: string) => ({ ...ob(id, state), origin });
  it('takes every draft whoever wrote it, leaves out a question waiting for the Author, and counts where the drafts came from', () => {
    const list = [made('a', 'DRAFT', 'GENERATED'), made('b', 'DRAFT', 'MANUAL'), made('c', 'DRAFT', 'SPECULATED'), made('d', 'CLARIFICATION_REQUIRED', 'GENERATED'), made('e', 'IN_REVIEW', 'GENERATED'), made('f', 'DRAFT', 'GENERATED')];
    expect(draftsToSend(list).map(o => o.id)).toEqual(['a', 'b', 'c', 'f']);
    expect(waitingForAnswer(list)).toBe(1);
    expect(originWords(draftsToSend(list))).toBe('2 from the agents, 1 written by hand, 1 speculated, with no evidence');
    expect(originWords([made('m', 'DRAFT', 'MANUAL')])).toBe('1 written by hand');
    expect(originWords([])).toBe('');
  });
});
