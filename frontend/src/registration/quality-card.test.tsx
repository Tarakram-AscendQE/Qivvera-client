import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeShell } from '../test-utils';
import type { Api } from '../shell-contract';
import { createRegistrationUI } from './registration-module';
import { attentionLine, confidenceWords, flagWords, openWords, qualityLine, strengthExplained, strengthWords, type Quality } from './review-model';

const shell = fakeShell();
const APP = '0b7c2f8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f', EVAL = '33333333-3333-4333-8333-333333333333';
const ob = (id: string, title: string, over: Record<string, unknown> = {}) => ({ id, version: 2, statement: `${title}: the rule.`, criticality: 'MEDIUM', reviewState: 'IN_REVIEW',
  proposedBy: 'author@example.test', title, category: 'SECURITY', suggestedSeverity: 'LOW', verificationIntent: 'Try it.', acceptanceCriteria: ['Refused'], affectedComponents: [],
  affectedApis: [], origin: 'GENERATED', strength: 'STRONG', speculation: null, lastAction: null,
  facts: [{ id: 'f1', statement: 'A statement.', kind: 'REQUIREMENT', step: 'agent.business_analyst', citations: [{ label: 'E1', evidenceKind: 'JIRA_ISSUE', title: 'VP-1', quote: 'Quote.', externalRef: 'VP-1', url: null }] }], ...over });
const card = (over: Partial<Quality> = {}): Quality => ({ rule: 'strength/v1', computedAt: '2026-12-15T10:00:00.000Z',
  evidence: { STRONG: { AGENT: 6, SPECULATED: 0, MANUAL: 0 }, WEAK: { AGENT: 2, SPECULATED: 0, MANUAL: 0 }, NONE: { AGENT: 0, SPECULATED: 2, MANUAL: 1 } },
  changeItems: { state: 'NOT_RECORDED' }, requirements: { covered: 3, total: 4, uncovered: [{ factId: 'f9', statement: 'Links expire after a day.', foundBy: 'agent.policy_analyst' }] },
  validation: { proposed: 10, dropped: { duplicate: 1, vague: 1, other: 0 }, published: 8, discardedClaims: 3, flags: { CONFLICT: 1, QUESTION: 2 }, raisedBy: { CODE: 3, CRITIC: 3 } },
  review: { DRAFT: 0, IN_REVIEW: 3, CLARIFICATION_REQUIRED: 0, ACCEPTED: 4, REJECTED: 1, agentDecided: 5, agentAccepted: 4 },
  speculation: { state: 'DONE', reason: null, raised: 6, droppedByCode: 1, droppedByCritic: 1, kept: 4, submitted: 2, dismissed: 1, untriaged: 1, submittedOutcome: { accepted: 1, rejected: 0, open: 1 } },
  open: [{ kind: 'UNTRIAGED_SPECULATION', count: 1 }, { kind: 'UNCOVERED_REQUIREMENT', count: 1 }, { kind: 'OPEN_QUESTION', count: 2 }], ...over });
const review = (quality: Quality | undefined, obligations = [ob('a', 'Self-approval refused')], extra: Record<string, unknown> = {}) => ({
  evaluation: { id: EVAL, applicationId: APP, changeId: 'c', changeTitle: 'Bank-account approval', pullNumber: 6, headSha: '1'.repeat(40), status: 'IN_REVIEW', prUrl: 'https://github.com/acme/app/pull/6' },
  myRoles: ['POLICY_AUTHORITY'], obligations, flags: [], dropped: [], counts: {}, canFreeze: false, ...(quality ? { quality } : {}), ...extra });

let api: ReturnType<typeof vi.fn<Api>>;
let current: unknown;
const show = async (data: unknown) => {
  current = data; location.hash = `#/evaluations/${EVAL}/review`;
  await createRegistrationUI({ S: { session: null }, api, shell, refresh: vi.fn(async () => {}), toast: vi.fn() }).showReview(EVAL);
};
beforeEach(() => { api = vi.fn<Api>(async () => current); });
afterEach(() => shell.reset());

describe('the obligation quality card', () => {
  it('is a region with a heading, one line for everyone, the standing note always shown, and measures behind an expanding button', async () => {
    await show(review(card()));
    const region = screen.getByRole('region', { name: 'Obligation quality' });
    expect(within(region).getByText('6 of 8 obligations from the agents have strong evidence, 2 weak. 2 made from ideas and 1 added by hand have no evidence.')).toBeTruthy();
    expect(within(region).getByText('Needs a person: 1 requirement without an obligation · 1 kept idea waiting for an Author.')).toBeTruthy();
    expect(within(region).getByText('Measured against what the agents found. It does not show that nothing was missed.')).toBeTruthy();
    const toggle = within(region).getByRole('button', { name: 'What do these numbers mean?' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(region.querySelector('#ql-body')!.hasAttribute('inert')).toBe(true);
    fireEvent.click(toggle);
    expect(within(region).getByRole('button', { name: 'Hide the explanation' }).getAttribute('aria-expanded')).toBe('true');
    expect(region.querySelector('#ql-body')!.hasAttribute('inert')).toBe(false);
    expect(within(region).getByText(/3 of 4 requirements the agents found are used by an obligation/)).toBeTruthy();
    expect(within(region).getByRole('list', { name: 'Requirements not covered' }).textContent).toContain('Links expire after a day.');
    expect(within(region).getByText('4 of the 5 decided obligations from the agents were accepted.')).toBeTruthy();
    expect(region.textContent).not.toMatch(/\d+\s*%|score|grade/i);
  });

  it('says what a zero denominator is, and tells the speculation states apart', async () => {
    const empty = card({ requirements: { covered: 0, total: 0, uncovered: [] }, open: [], speculation: { state: 'DONE', reason: null, raised: 2, droppedByCode: 0, droppedByCritic: 2, kept: 0, submitted: 0, dismissed: 0, untriaged: 0,
      submittedOutcome: { accepted: 0, rejected: 0, open: 0 } } });
    await show(review(empty));
    fireEvent.click(screen.getByRole('button', { name: 'What do these numbers mean?' }));
    expect(screen.getByText(/no requirements were found/)).toBeTruthy();
    expect(screen.getByText('The Critic dropped all 2 ideas.')).toBeTruthy();
    expect(screen.getByText('Nothing is open.')).toBeTruthy();
    for (const [state, words] of [['OFF', /Switched off/], ['FAILED', /did not complete/], ['NOT_IN_THIS_EVALUATION', /ran before the agents raised ideas/]] as const) {
      shell.reset();
      await show(review(card({ speculation: { state, reason: null } })));
      fireEvent.click(screen.getByRole('button', { name: 'What do these numbers mean?' }));
      expect(screen.getByText(words), state).toBeTruthy();
    }
  });

  it('asks each measure as a plain question, names flags and finders in words, and uses none of the old jargon', async () => {
    await show(review(card({ requirements: { covered: 0, total: 1, uncovered: [{ factId: 'f9', statement: 'Links expire after a day.', foundBy: 'agent.policy_analyst' }] },
      validation: { proposed: 12, dropped: { duplicate: 0, vague: 0, other: 0 }, published: 12, discardedClaims: 1, flags: { NOT_ATOMIC: 6, DROPPED_CITATION: 3 }, raisedBy: { CODE: 3, CRITIC: 6 } } })));
    const region = screen.getByRole('region', { name: 'Obligation quality' });
    fireEvent.click(within(region).getByRole('button', { name: 'What do these numbers mean?' }));
    for (const question of ['Is each obligation backed by a real source?', 'Does every requirement have an obligation?', 'What did the automatic checks do?', 'Where is the review?',
      'What did the agents only guess?', 'Are the changed routes, functions and tables mentioned?', 'What still needs a person?'])
      expect(within(region).getByText(question), question).toBeTruthy();
    expect(within(region).getByRole('list', { name: 'Flags raised' }).textContent).toBe('6 joins more than one rule in one obligation');   // the quote-check flag has its own line
    expect(within(region).getByText(/1 claim was thrown away because the quote the agent gave was not in the source/)).toBeTruthy();
    expect(within(region).getByRole('list', { name: 'Requirements not covered' }).textContent).toContain('found by Company policies');
    expect(within(region).getByRole('list', { name: 'What strong, weak and none mean' }).textContent).toMatch(/Strong: a requirement from Jira, a test case, an API description or a policy/);
    expect(region.textContent).not.toMatch(/triage|speculat|not atomic|business analyst|policy analyst/i);
    expect(flagWords('VAGUE')).toBe('too vague to test');
    expect(flagWords('SOMETHING_NEW')).toBe('something new');
  });

  it('draws what a model wrote as text, never as markup', async () => {
    const evil = '<img src=x onerror="window.__hit=1"> Links expire';
    await show(review(card({ requirements: { covered: 0, total: 1, uncovered: [{ factId: 'f', statement: evil, foundBy: 'agent.x' }] } })));
    fireEvent.click(screen.getByRole('button', { name: 'What do these numbers mean?' }));
    expect(screen.getByRole('list', { name: 'Requirements not covered' }).textContent).toContain(evil);
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  it('shows change coverage as "named by an obligation" with the unnamed ones, once it is recorded', async () => {
    await show(review(card({ changeItems: { state: 'RECORDED', named: 7, total: 8, unnamed: [{ kind: 'route', name: 'POST /payments/schedule' }] } })));
    fireEvent.click(screen.getByRole('button', { name: 'What do these numbers mean?' }));
    expect(screen.getByText(/7 of 8/)).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Changed items not named' }).textContent).toContain('POST /payments/schedule');
    expect(screen.getByText(/does not mean it was tested or verified/)).toBeTruthy();
  });

  it('draws nothing when the server sends no card', async () => {
    await show(review(undefined));
    expect(screen.queryByRole('region', { name: 'Obligation quality' })).toBeNull();
  });
});

describe('strength badges and "Before you freeze"', () => {
  it('names the strength in words in the list and the detail, explains it, and gives a speculated obligation none of its own', async () => {
    await show(review(card(), [ob('a', 'Self-approval refused', { strength: 'STRONG' }), ob('b', 'Added by an author', { strength: 'NONE', origin: 'MANUAL', facts: [] }),
      ob('c', 'An idea', { strength: 'NONE', origin: 'SPECULATED', facts: [] })]));
    const rail = screen.getByRole('navigation', { name: 'Obligations' });
    expect(within(rail).getByText(/Evidence: strong/)).toBeTruthy();
    expect(within(rail).getByText(/Evidence: none · added by hand/)).toBeTruthy();
    expect(within(rail).queryAllByText(/Evidence: none/).length).toBe(1);
    const detail = screen.getByRole('region', { name: 'Self-approval refused' });
    expect(within(detail).getByText(/Evidence: strong/)).toBeTruthy();
    expect(within(detail).getByText(/Strong: a requirement cited from Jira, Xray, API text or a policy/)).toBeTruthy();
  });

  it('words every strength and a missing one without inventing a badge', () => {
    expect(strengthWords('WEAK', 'GENERATED')).toBe('Evidence: weak');
    expect(strengthWords(undefined, 'GENERATED')).toBeNull();
    expect(strengthWords('NONE', 'SPECULATED')).toBeNull();
    expect(strengthExplained('WEAK', 'GENERATED')).toMatch(/^Weak: /);
    expect(openWords({ kind: 'UNCOVERED_REQUIREMENT', count: 1 })).toBe('1 requirement without an obligation');
    expect(openWords({ kind: 'SOMETHING_NEW', count: 2 })).toBe('2 SOMETHING_NEW');
    expect(qualityLine(card({ open: [] }))).toBe('6 of 8 obligations from the agents have strong evidence, 2 weak. 2 made from ideas and 1 added by hand have no evidence.');
    expect(attentionLine(card({ open: [] }))).toBe('No requirement is left without an obligation, and no kept idea is waiting.');
  });

  it('adds an advisory line before the freeze and leaves the freeze rules as they were', async () => {
    await show(review(card(), [ob('a', 'Self-approval refused', { reviewState: 'ACCEPTED' })], { canFreeze: true }));
    const panel = screen.getByRole('region', { name: 'Freeze this set' });
    expect(within(panel).getByText(/Before you freeze: 1 requirement without an obligation · 2 questions raised\./)).toBeTruthy();
    expect((within(panel).getByRole('button', { name: 'Freeze set' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(panel).getByLabelText(/Reason/), { target: { value: 'All decided for 1111111.' } });
    expect((within(panel).getByRole('button', { name: 'Freeze set' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('the changes an obligation names, and the model\'s own estimate', () => {
  it('lists the changed items an obligation names, saying only the names were checked, and shows the estimate as not evidence', async () => {
    await show(review(card(), [ob('a', 'Self-approval refused', { covers: ['POST /api/approve', 'approvals'], modelConfidence: 0.8 })]));
    const detail = screen.getByRole('region', { name: 'Self-approval refused' });
    const named = within(detail).getByRole('list', { name: 'Changes it names' });
    expect(within(named).getAllByRole('listitem').map(li => li.textContent)).toEqual(['POST /api/approve', 'approvals']);
    expect(within(detail).getByText(/Only the names were checked; nobody has tested that the change meets it/)).toBeTruthy();
    expect(within(detail).getByText("The AI's own estimate of how sure it is: 0.80 out of 1. It is not evidence and is not counted anywhere.")).toBeTruthy();
  });

  it('draws neither when the server sends nothing, an empty list or no number, and draws a name as text', async () => {
    await show(review(card(), [ob('a', 'Self-approval refused', { covers: [], modelConfidence: null }), ob('b', 'Hostile', { covers: ['<img src=x onerror=alert(1)>'] })]));
    const first = screen.getByRole('region', { name: 'Self-approval refused' });
    expect(within(first).queryByText('Changes it names')).toBeNull();
    expect(within(first).queryByText(/own estimate of how sure/)).toBeNull();
    expect(confidenceWords(undefined)).toBeNull();
    expect(confidenceWords(Number.NaN)).toBeNull();
    expect(confidenceWords(0)).toBe("The AI's own estimate of how sure it is: 0.00 out of 1. It is not evidence and is not counted anywhere.");
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Obligations' })).getByRole('button', { name: /Hostile/ }));
    expect(document.querySelector('img')).toBeNull();
    expect(within(screen.getByRole('region', { name: 'Hostile' })).getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
  });
});

describe('the snapshot on the frozen page', () => {
  const SET = '66666666-6666-4666-8666-666666666666';
  const frozen = (quality?: Quality) => ({ id: SET, evaluationId: EVAL, version: 1, headSha: '1'.repeat(40), digest: 'sha256:' + 'a'.repeat(64), digestVerified: true,
    approvedBy: 'authority@example.test', rationale: 'All decided.', approvedAt: '2026-12-06T12:00:00Z', indexVersions: {},
    body: { kind: 'qivvera.frozen-obligation-set/v2', pullRequest: { repository: 'acme/app', number: 6, url: 'https://github.com/acme/app/pull/6' }, speculation: { untriaged: 0 },
      ...(quality ? { quality } : {}), obligations: [{ id: 'a', version: 3, title: 'Self-approval refused', statement: 'S', criticality: 'HIGH', decision: 'ACCEPTED', decidedBy: 'authority@example.test',
        origin: 'GENERATED', speculation: null, ...(quality ? { strength: 'STRONG' } : {}) }] } });
  const showFrozen = async (set: unknown) => {
    current = set; location.hash = `#/frozen-sets/${SET}`;
    await createRegistrationUI({ S: { session: null }, api, shell, refresh: vi.fn(async () => {}), toast: vi.fn() }).showFrozenSet(SET);
  };

  it('shows the card as it stood when frozen, open, with each obligation\'s strength in words', async () => {
    await showFrozen(frozen(card()));
    const region = screen.getByRole('region', { name: 'Obligation quality, as it stood when frozen' });
    expect(within(region).getByRole('button', { name: 'Hide the explanation' }).getAttribute('aria-expanded')).toBe('true');
    expect(within(region).getByText(/3 of 4 requirements the agents found/)).toBeTruthy();
    expect(within(screen.getByRole('table', { name: 'Frozen obligations' })).getByText('Evidence: strong')).toBeTruthy();
  });

  it('says so when the set was frozen before the card existed, and still shows the set', async () => {
    await showFrozen(frozen());
    expect(screen.getByText('This set was frozen before the quality card existed.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /these numbers mean|the explanation/ })).toBeNull();
    expect(screen.getByText('Digest verified')).toBeTruthy();
  });
});
