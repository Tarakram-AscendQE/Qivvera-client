import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeShell } from '../test-utils';
import type { Api } from '../shell-contract';
import { createRegistrationUI } from './registration-module';

const shell = fakeShell();
const EVAL = '33333333-3333-4333-8333-333333333333';
const cite = (label: string, evidenceKind: string, quote: string, over: Record<string, unknown> = {}) => ({ label, evidenceKind, title: `${label} title`, quote, externalRef: 'REF-1', url: null, sourceVersion: 'abcdef1234567890', ...over });
const ob = (n: number, state: string, over: Record<string, unknown> = {}) => ({ id: `ob-${n}`, version: 1, statement: `Statement ${n}`, criticality: 'MEDIUM', reviewState: state, proposedBy: 'a@x.test',
  title: `Obligation ${n}`, category: 'SECURITY', suggestedSeverity: 'HIGH', verificationIntent: 'Verify it.', acceptanceCriteria: ['First', 'Second'], affectedComponents: ['payments-service'], affectedApis: ['POST /refunds'],
  origin: 'GENERATED', lastAction: null, facts: [{ id: `f${n}`, statement: `Fact ${n}`, kind: 'REQUIREMENT', step: 'agent.risk_historian', citations: [
    cite('E1', 'JIRA_ISSUE', 'Refunds above 500 need a second approver.', { url: 'https://example.test/VP-1' }), cite('E2', 'PR_DIFF', '+ if (amount > 500) require(second)\n- if (amount > 500) skip()')] }], ...over });
const review = (obligations: unknown[], roles = ['POLICY_AUTHORITY'], extra: Record<string, unknown> = {}) => ({ evaluation: { id: EVAL, applicationId: 'app', changeId: 'c', changeTitle: 'Refund approval', pullNumber: 6,
  headSha: '1'.repeat(40), status: 'IN_REVIEW', prUrl: 'https://github.com/acme/app/pull/6' }, myRoles: roles, obligations, flags: [], dropped: [], counts: {}, canFreeze: false, ...extra });

let api: ReturnType<typeof vi.fn<Api>>;
let routes: Record<string, unknown[]>;
const ui = () => createRegistrationUI({ S: { session: null }, api, shell, refresh: vi.fn(async () => {}), toast: vi.fn() });
const open = async () => { location.hash = `#/evaluations/${EVAL}/review`; await act(async () => { await ui().showReview(EVAL); }); };
beforeEach(() => {
  routes = {};
  api = vi.fn<Api>(async (path, options) => {
    const queue = routes[`${options?.method ?? 'GET'} ${path}`];
    if (!queue?.length) throw new Error('unexpected ' + path);
    return queue.length > 1 ? queue.shift() : queue[0];
  });
});
afterEach(() => shell.reset());

describe('review page: summary, list and detail', () => {
  const three = () => review([ob(1, 'ACCEPTED'), ob(2, 'IN_REVIEW'), ob(3, 'REJECTED')]);
  it('says how far the review is, shows one cell per obligation, and filters by state', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [three()];
    await open();
    const summary = screen.getByRole('region', { name: 'Review progress' });
    expect(summary.textContent).toContain('2 of 3 decided');
    expect(within(summary).getAllByRole('button', { name: /Obligation \d: / })).toHaveLength(3);
    fireEvent.click(within(summary).getByRole('button', { name: /^Rejected/ }));
    const rail = screen.getByRole('navigation', { name: 'Obligations' });
    expect(within(rail).getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('region', { name: /Obligation 3/ })).toBeTruthy();
    fireEvent.click(within(summary).getByRole('button', { name: /^All/ }));
    expect(within(rail).getAllByRole('button')).toHaveLength(3);
  });

  it('opens the chosen obligation, marks it in the list, and keeps a typed reason when moving away and back', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'IN_REVIEW'), ob(2, 'IN_REVIEW')])];
    await open();
    const rail = screen.getByRole('navigation', { name: 'Obligations' });
    expect(within(rail).getByRole('button', { name: /Obligation 1/ }).getAttribute('aria-current')).toBe('true');
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'Draft thought about one' } });
    fireEvent.click(within(rail).getByRole('button', { name: /Obligation 2/ }));
    expect(screen.getByRole('region', { name: /Obligation 2/ })).toBeTruthy();
    expect((screen.getByLabelText(/Reason/) as HTMLTextAreaElement).value).toBe('');
    fireEvent.click(within(rail).getByRole('button', { name: /Obligation 1/ }));
    expect((screen.getByLabelText(/Reason/) as HTMLTextAreaElement).value).toBe('Draft thought about one');
  });

  it('after a decision, moves to the next obligation that needs one, and says so', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'IN_REVIEW'), ob(2, 'IN_REVIEW')]), review([ob(1, 'ACCEPTED', { version: 2 }), ob(2, 'IN_REVIEW')])];
    routes[`POST /api/evaluations/${EVAL}/obligations/ob-1/review`] = [{ ok: true }];
    await open();
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'Matches VP-1 and the diff.' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Accept' })); });
    expect(screen.getByRole('status').textContent).toContain('"Obligation 1": accepted. Next: "Obligation 2".');
    expect(screen.getByRole('region', { name: /Obligation 2/ })).toBeTruthy();
    expect(document.activeElement?.textContent).toBe('Obligation 2');       // focus follows to the new heading
  });

  it('opens on the first obligation that is waiting on this person, not on one already decided', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'ACCEPTED'), ob(2, 'IN_REVIEW')])];
    await open();
    expect(screen.getByRole('region', { name: /Obligation 2/ })).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Obligations' }).querySelector('[aria-current=true]')!.textContent).toContain('Obligation 2');
  });

  it('keeps the Accept action off, and says why, until the reason is long enough', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'IN_REVIEW')])];
    await open();
    const accept = screen.getByRole('button', { name: 'Accept' }) as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    expect(document.getElementById(accept.getAttribute('aria-describedby')!)!.textContent).toContain('At least 10 characters (0/10)');
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'Long enough reason' } });
    expect(accept.disabled).toBe(false);
    expect(document.getElementById(accept.getAttribute('aria-describedby')!)!.textContent).toContain('Ready');
  });
});

describe('review page: evidence', () => {
  it('shows what backs the obligation, each quote by its source type with its exact text, link and label', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'IN_REVIEW')])];
    await open();
    const card = screen.getByRole('region', { name: /Obligation 1/ });
    expect(card.textContent).toContain('Backed by 1 statement from 2 sources: 1 Jira ticket, 1 code source.');
    expect(card.textContent).toContain('Found by: Past incidents');
    expect(card.textContent).not.toContain('agent.');
    const jira = card.querySelector('.rv-quote.src-jira')!, diff = card.querySelector('.rv-quote.src-code')!;
    expect(within(jira as HTMLElement).getByText('Refunds above 500 need a second approver.')).toBeTruthy();
    expect(within(jira as HTMLElement).getByRole('link', { name: 'E1 title' }).getAttribute('href')).toBe('https://example.test/VP-1');
    expect(jira.textContent).toContain('Jira ticket');
    expect(diff.querySelectorAll('pre span.add')).toHaveLength(1);
    expect(diff.querySelectorAll('pre span.del')).toHaveLength(1);
    expect(diff.textContent).toContain('Pull request diff');
    expect(diff.textContent).toContain('abcdef1');                       // the source version, shortened
    expect(card.textContent).toContain('Exact quote found in source');
  });

  it('a source chip pins its quotes; a statement can be folded away and opened again', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'IN_REVIEW')])];
    await open();
    const chip = screen.getByRole('button', { name: 'E2' });
    fireEvent.click(chip);
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('.rv-quote[data-label="E2"]')!.classList.contains('is-active')).toBe(true);
    const toggle = screen.getByRole('button', { name: /Fact 1/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)!.hasAttribute('inert')).toBe(true);   // folded content cannot be tabbed into
  });

  it('marks a hand-written obligation as having no agent evidence', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'DRAFT', { facts: [], origin: 'MANUAL' })], ['AUTHOR'])];
    await open();
    expect(screen.getByText('Added by hand: no agent evidence is attached.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Submit for review' })).toBeTruthy();
  });

  it('shows acceptance criteria, how to verify and what it affects, which the page never showed before', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'IN_REVIEW')])];
    await open();
    const card = screen.getByRole('region', { name: /Obligation 1/ });
    expect(within(card).getAllByRole('listitem').map(li => li.textContent)).toEqual(expect.arrayContaining(['First', 'Second']));
    expect(card.textContent).toContain('Verify it.');
    expect(within(card).getByRole('list', { name: 'What it affects' }).textContent).toContain('payments-service');
    expect(within(card).getByRole('list', { name: 'What it affects' }).textContent).toContain('POST /refunds');
  });
});

describe('review page: what the checks found', () => {
  it('puts a finding on its own obligation, keeps the rest in one section, and folds rejected statements into one line', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'IN_REVIEW')], ['POLICY_AUTHORITY'], { flags: [
      { kind: 'QUESTION', detail: 'Does this cover admins?', raisedBy: 'CRITIC', candidate: 'Obligation 1' },
      { kind: 'UNCOVERED_FACT', detail: 'No candidate covers: audit trail', raisedBy: 'CODE', candidate: null },
      { kind: 'DROPPED_CITATION', detail: 'agent.policy_analyst: fact "Z" quote not found', raisedBy: 'CODE', candidate: null }],
    dropped: [{ title: 'Duplicate refunds', reason: 'Critic: duplicate: Same as C1.' }] })];
    await open();
    const card = screen.getByRole('region', { name: /Obligation 1/ });
    expect(card.textContent).toContain('Does this cover admins?');
    expect(card.textContent).toContain('Double-check');
    const findings = screen.getByRole('region', { name: 'What validation found' });
    expect(findings.textContent).toContain('No candidate covers: audit trail');
    expect(findings.textContent).not.toContain('Does this cover admins?');
    expect(findings.textContent).toContain('1 candidate was not sent to review');
    const rejected = findings.querySelector('details.pl-rejected') as HTMLDetailsElement;
    expect(rejected.open).toBe(false);
    expect(rejected.textContent).toContain('Company policies: statement "Z" quote not found');
  });
});
