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
    const findings = screen.getByRole('region', { name: "Checks on the agents' work" });
    expect(findings.textContent).toContain('No candidate covers: audit trail');
    expect(findings.textContent).not.toContain('Does this cover admins?');
    expect(findings.textContent).toContain('1 obligation was removed before review');
    expect(findings.textContent).toContain('Warnings the checks raised, obligations removed before review, and claims the agents could not back with a quote.');
    expect(findings.textContent).toContain('A finding about one obligation is shown on that obligation.');
    const rejected = findings.querySelector('details.pl-rejected') as HTMLDetailsElement;
    expect(rejected.open).toBe(false);
    expect(rejected.textContent).toContain('Company policies: statement "Z" quote not found');      // a message in an unknown shape is shown as written
  });

  it('says a rejected claim in plain words: who said it, why it was not used, and the quote in a fold of its own', async () => {
    const quote = 'A bank account number is shown only as its last four digits ("**** 4421") in screens, API responses, audit details and a';
    routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'IN_REVIEW')], ['POLICY_AUTHORITY'], { flags: [
      { kind: 'DROPPED_CITATION', detail: `agent.policy_analyst: fact "SEC-001 requires API responses never to contain a full bank account number." quotes text that is not in E17 exactly: "${quote}".`,
        raisedBy: 'CODE', candidate: null },
      { kind: 'DROPPED_CITATION', detail: 'agent.risk_historian: fact "Refunds are capped." states a requirement that rests only on the pull request\'s own code.', raisedBy: 'CODE', candidate: null }] })];
    await open();
    const rejected = screen.getByRole('region', { name: "Checks on the agents' work" }).querySelector('details.pl-rejected') as HTMLDetailsElement;
    expect(rejected.querySelector('summary')!.textContent).toBe('2 claims the agents could not prove (not used)');
    expect(rejected.textContent).toContain('A claim can still be true: check them yourself.');
    const [first, second] = Array.from(rejected.querySelectorAll(':scope > ul > li'));
    expect(first!.textContent).toContain('Company policies said: \u201cSEC-001 requires API responses never to contain a full bank account number.\u201d');
    expect(first!.textContent).toContain('The quote the agent gave was not found exactly in the source, so it was not used as evidence.');
    const fold = first!.querySelector('details.rj-quote') as HTMLDetailsElement;
    expect(fold.open).toBe(false);
    expect(fold.querySelector('p')!.textContent).toBe(quote);
    expect(first!.textContent).not.toContain('E17');
    expect(second!.textContent).toContain('It rests only on the pull request\'s own code, which cannot prove a requirement');
    expect(second!.querySelector('details.rj-quote')).toBeNull();
    expect(rejected.querySelector(':scope > p')!.textContent).toContain('so none was used as evidence.');
  });

  it('says one rejected claim was NOT used as evidence (the sentence must never say the opposite)', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'IN_REVIEW')], ['POLICY_AUTHORITY'], { flags: [
      { kind: 'DROPPED_CITATION', detail: 'agent.change_analyst: fact "The change UI shows a bank-account change form." quotes text that is not in E1 exactly: "<div class=\\"card\\">".',
        raisedBy: 'CODE', candidate: null }] })];
    await open();
    const rejected = screen.getByRole('region', { name: "Checks on the agents' work" }).querySelector('details.pl-rejected') as HTMLDetailsElement;
    const intro = rejected.querySelector(':scope > p')!.textContent!;
    expect(intro).toContain('so it was not used as evidence.');
    expect(intro).not.toMatch(/so it was used as evidence/);
    expect(intro).toContain('check it yourself.');
  });
});

describe('review page: Agent-Speculated Obligations', () => {
  const idea = (n: number, status: string, over: Record<string, unknown> = {}) => ({ id: `sp-${n}`, status, title: `Idea ${n}`, statement: `Idea ${n} statement.`, category: 'SECURITY', suggestedSeverity: 'HIGH',
    verificationIntent: 'Try it as the requester.', acceptanceCriteria: ['Refused with 403'], affectedComponents: ['approval-service'], affectedApis: [],
    proposerReasoning: `Reasoning ${n}: the change touches approval.`, toConfirm: `Confirm ${n}: a policy on approval links.`,
    basisFacts: [{ id: `f${n}`, statement: `Basis fact ${n}`, kind: 'REQUIREMENT' }],
    criticReason: `Kept ${n}: plausible.`, criticConcern: `Concern ${n}: only a guess.`, criticChecked: `Checked ${n}: the stories.`,
    droppedBy: null, dropReason: null, decidedBy: null, decidedAt: null, note: null, obligationId: null, createdAt: '2026-12-15T10:00:00.000Z', ...over });
  const done = (ideas: unknown[]) => ({ speculation: { state: 'DONE', reason: null }, speculations: ideas });
  const section = () => screen.getByRole('region', { name: 'Agent-Speculated Obligations' });
  const load = async (extra: Record<string, unknown>, roles = ['AUTHOR'], status = 'IN_REVIEW') => {
    const data = review([ob(1, 'DRAFT')], roles, extra);
    routes[`GET /api/evaluations/${EVAL}/review`] = [{ ...data, evaluation: { ...data.evaluation, status } }];
    await open();
  };

  it('shows nothing for a server that sends no speculation', async () => {
    await load({});
    expect(screen.queryByRole('region', { name: 'Agent-Speculated Obligations' })).toBeNull();
  });

  it('draws one card per kept idea, with the Critic\'s words, the "No evidence" pill and the AI-opinion label, under the list and above "Add an obligation"', async () => {
    await load(done([idea(1, 'PROPOSED'), idea(2, 'PROPOSED')]));
    expect(within(section()).getByRole('heading', { level: 2, name: 'Agent-Speculated Obligations' })).toBeTruthy();
    expect(section().textContent).toContain('The agents could not support these with evidence. They are not with the Policy Authority unless an Author submits them.');
    expect(section().textContent).toContain('2 kept');
    const cards = within(section()).getAllByRole('article');
    expect(cards).toHaveLength(2);
    const first = cards[0]!;
    expect(within(first).getByRole('heading', { level: 3, name: 'Idea 1' })).toBeTruthy();
    for (const text of ['Idea 1 statement.', 'Suggested severity: High', 'Why the Critic kept it', 'Kept 1: plausible.', 'The Critic\'s concern', 'Concern 1: only a guess.',
      'What the Critic checked', 'Checked 1: the stories.', 'What would confirm it', 'Confirm 1: a policy on approval links.', 'No evidence',
      'AI opinion. Not evidence. Not checked against any source.']) expect(first.textContent).toContain(text);
    // After the main list's detail, before the hand-made form.
    const detail = screen.getByRole('region', { name: /Obligation 1/ }), add = screen.getByText('Add an obligation by hand');
    expect(detail.compareDocumentPosition(section()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(section().compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('never uses a green tone, and says "No evidence" in words as well as colour', async () => {
    await load(done([idea(1, 'PROPOSED')]));
    expect(section().querySelector('.tone-ready, .tone-accepted, .pill.accepted, .finding-good')).toBeNull();
    expect(within(section()).getAllByText('No evidence').length).toBeGreaterThan(0);
  });

  it('keeps "Why it was raised" folded, then shows the reasoning and the facts that prompted it as context', async () => {
    await load(done([idea(1, 'PROPOSED')]));
    const toggle = within(section()).getByRole('button', { name: /Why it was raised/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const panel = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(panel.hasAttribute('inert')).toBe(true);
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(panel.hasAttribute('inert')).toBe(false);
    expect(panel.textContent).toContain('Reasoning 1: the change touches approval.');
    expect(panel.textContent).toContain('Basis fact 1');
  });

  it('renders everything a model wrote as plain text', async () => {
    await load(done([idea(1, 'PROPOSED', { title: '<b>Bold</b>', statement: '<img src=x onerror=alert(1)> must hold.', criticReason: '<script>alert(1)</script>' })]));
    expect(section().querySelector('img, script, b')).toBeNull();
    expect(section().textContent).toContain('<img src=x onerror=alert(1)> must hold.');
    expect(within(section()).getByRole('heading', { level: 3, name: '<b>Bold</b>' })).toBeTruthy();
  });

  it('lists what the Critic or code dropped, folded and read only, with who dropped it and why', async () => {
    await load(done([idea(1, 'PROPOSED'), idea(2, 'DROPPED', { droppedBy: 'CRITIC', dropReason: 'Nothing supports this.' }), idea(3, 'DROPPED', { droppedBy: 'CODE', dropReason: 'Same as a draft.' })]));
    const dropped = section().querySelector('details.sp-dropped') as HTMLDetailsElement;
    expect(dropped.open).toBe(false);
    expect(within(dropped).getByText('Ideas left out (2)')).toBeTruthy();
    expect(dropped.textContent).toContain('The agents suggested these new obligations, but the Critic or an automatic check left them out. Each one says who left it out and why.');
    expect(dropped.textContent).toContain('Left out by the Critic: Nothing supports this.');
    expect(dropped.textContent).toContain('Left out by an automatic check: Same as a draft.');
    expect(dropped.textContent).not.toContain('Dropped');
    expect(dropped.textContent).toContain('Idea 2');
    expect(dropped.textContent).toContain('the Critic');
    expect(dropped.textContent).toContain('Nothing supports this.');
    expect(dropped.textContent).toContain('an automatic check');
    expect(within(dropped).queryAllByRole('button')).toHaveLength(0);
    expect(within(section()).getAllByRole('article')).toHaveLength(1);
  });

  it('moves a submitted or dismissed idea to an "Already handled" list with who, when and the words they gave', async () => {
    await load(done([idea(1, 'SUBMITTED', { decidedBy: 'author@example.test', decidedAt: '2026-12-15T11:00:00.000Z', note: 'It matters because refunds are audited.', obligationId: 'ob-9' }),
      idea(2, 'DISMISSED', { decidedBy: 'other@example.test', decidedAt: '2026-12-15T12:00:00.000Z', note: 'Not our policy; handled elsewhere.' })]));
    const handled = section().querySelector('details.sp-handled') as HTMLDetailsElement;
    expect(handled.open).toBe(false);
    expect(within(handled).getByText('Already handled (2)')).toBeTruthy();
    expect(handled.textContent).toContain('Submitted by author@example.test');
    expect(handled.textContent).toContain('It matters because refunds are audited.');
    expect(handled.textContent).toContain('Dismissed by other@example.test');
    expect(within(section()).queryAllByRole('article')).toHaveLength(0);
    expect(section().textContent).toContain('All 2 kept ideas have been handled.');
  });

  it.each([
    ['OFF', 'SWITCHED_OFF', /switched off/i], ['FAILED', 'OUTPUT_INVALID', /could not be used/], ['FAILED', 'NOT_SAVED', /not saved/i],
  ])('says speculation was not validated (%s %s) and shows no idea, even if one is in the payload', async (state, reason, words) => {
    await load({ speculation: { state, reason }, speculations: [idea(1, 'PROPOSED')] });
    expect(section().textContent).toContain('Speculation was not validated, so nothing is shown.');
    expect(section().textContent).toMatch(words);
    expect(section().textContent).toContain(reason as string);
    expect(within(section()).queryAllByRole('article')).toHaveLength(0);
    expect(section().textContent).not.toContain('Idea 1');
  });

  it('says none was kept when the Critic dropped every idea, with the dropped list saying why, and that none was raised when there were none', async () => {
    await load(done([idea(1, 'DROPPED', { droppedBy: 'CRITIC', dropReason: 'Unsupported.' })]));
    expect(section().textContent).toContain('The Critic kept none of the 1 idea raised.');
    expect(section().textContent).toContain('Unsupported.');
    expect(within(section()).queryAllByRole('article')).toHaveLength(0);
    shell.reset();
    await load(done([]));
    expect(section().textContent).toContain('The agents raised no ideas for this change.');
  });

  it('says plainly that an evaluation from before the steps existed has none', async () => {
    await load({ speculation: { state: 'NOT_IN_THIS_EVALUATION', reason: null }, speculations: [] });
    expect(section().textContent).toContain('This evaluation ran before the agents raised ideas, so there are none to show.');
  });

  it('tells someone who is not an Author, or a closed evaluation, that it is read only', async () => {
    await load(done([idea(1, 'PROPOSED')]), ['POLICY_AUTHORITY']);
    expect(section().textContent).toContain('You can read these. Only an Author can act on them, and only while the evaluation is in review.');
    expect(within(section()).queryAllByRole('button').map(b => b.textContent)).toEqual(['Why it was raised', 'What submitting it would create']);
    shell.reset();
    await load(done([idea(1, 'PROPOSED')]), ['AUTHOR'], 'FROZEN');
    expect(section().textContent).toContain('You can read these. Only an Author can act on them, and only while the evaluation is in review.');
  });

  describe('submit and dismiss', () => {
    const LONG = 'It matters because refunds are audited.';
    const fresh = (ideas: unknown[], obligations: unknown[] = [ob(1, 'DRAFT')], roles = ['AUTHOR']) => ({ ...review(obligations, roles, done(ideas)) });
    const post = (path: string) => api.mock.calls.filter(([p, o]) => p === path && o?.method === 'POST');
    const reviewPath = `/api/evaluations/${EVAL}/review`, submitPath = (n: number) => `/api/evaluations/${EVAL}/speculations/sp-${n}/submit`, dismissPath = (n: number) => `/api/evaluations/${EVAL}/speculations/sp-${n}/dismiss`;
    /** The review as the server says it now (mutable, so a test can change what the next read returns) and one handler per write. */
    function serve(first: unknown, writes: Record<string, (options: { data?: unknown }) => unknown>) {
      let now = first;
      api.mockImplementation(async (path, options) => {
        if (path === reviewPath && !options?.method) return now;
        const handler = writes[path];
        if (handler && options?.method === 'POST') return handler(options);
        throw new Error('unexpected ' + path);
      });
      return { become: (next: unknown) => { now = next; } };
    }
    const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

    it('gives an Author two buttons per kept idea that name the idea, and gives nobody else any', async () => {
      serve(fresh([idea(1, 'PROPOSED'), idea(2, 'PROPOSED')]), {});
      await open();
      const cards = within(section()).getAllByRole('article');
      expect(within(cards[0]!).getByRole('button', { name: 'Submit to Policy Authority: Idea 1' }).textContent).toBe('Submit to Policy Authority');
      expect(within(cards[0]!).getByRole('button', { name: 'Dismiss: Idea 1' }).textContent).toBe('Dismiss');
      expect(within(cards[1]!).getByRole('button', { name: 'Submit to Policy Authority: Idea 2' })).toBeTruthy();
      shell.reset();
      serve(fresh([idea(1, 'PROPOSED')], [ob(1, 'DRAFT')], ['POLICY_AUTHORITY']), {});
      await open();
      expect(within(section()).queryByRole('button', { name: /Submit to Policy Authority|Dismiss/ })).toBeNull();
    });

    it('opens an inline form on the chosen action, puts focus in it, and keeps the action off until the words are long enough', async () => {
      serve(fresh([idea(1, 'PROPOSED')]), {});
      await open();
      fireEvent.click(screen.getByRole('button', { name: 'Submit to Policy Authority: Idea 1' }));
      const box = screen.getByLabelText('Why is this valid and relevant? *') as HTMLTextAreaElement;
      expect(document.activeElement).toBe(box);
      const send = within(section()).getByRole('button', { name: 'Submit to Policy Authority' });
      expect((send as HTMLButtonElement).disabled).toBe(true);
      expect(section().textContent).toContain('At least 10 characters (0/10)');
      type('Why is this valid and relevant? *', '   short    ');
      expect((send as HTMLButtonElement).disabled).toBe(true);
      expect(section().textContent).toContain('(5/10)');
      type('Why is this valid and relevant? *', LONG);
      expect((send as HTMLButtonElement).disabled).toBe(false);
    });

    it('cancelling closes the form and puts focus back on the button that opened it', async () => {
      serve(fresh([idea(1, 'PROPOSED')]), {});
      await open();
      const opener = screen.getByRole('button', { name: 'Dismiss: Idea 1' });
      fireEvent.click(opener);
      expect(screen.getByLabelText('Why dismiss it? *')).toBeTruthy();
      fireEvent.click(within(section()).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByLabelText('Why dismiss it? *')).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss: Idea 1' }));
    });

    it('submits with the trimmed note, then shows the new obligation in the list with focus on it, and the idea under "Already handled"', async () => {
      const server = serve(fresh([idea(1, 'PROPOSED')]), { [submitPath(1)]: () => ({ obligationId: 'ob-9', evaluationStatus: 'IN_REVIEW' }) });
      await open();
      fireEvent.click(screen.getByRole('button', { name: 'Submit to Policy Authority: Idea 1' }));
      type('Why is this valid and relevant? *', `  ${LONG}  `);
      server.become(fresh([idea(1, 'SUBMITTED', { decidedBy: 'a@x.test', decidedAt: '2026-12-15T11:00:00.000Z', note: LONG, obligationId: 'ob-9' })],
        [ob(1, 'DRAFT'), ob(9, 'IN_REVIEW', { title: 'Idea 1', origin: 'SPECULATED', facts: [] })]));
      await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: 'Submit to Policy Authority' })); });
      expect(post(submitPath(1))).toHaveLength(1);
      expect(post(submitPath(1))[0]![1]).toMatchObject({ data: { note: LONG } });
      expect(document.activeElement).toBe(screen.getByRole('heading', { level: 2, name: 'Idea 1' }));
      expect(document.querySelector('.rv-status')!.textContent).toBe('"Idea 1": submitted to the Policy Authority. It is now in the list.');
      expect(within(section()).queryAllByRole('article')).toHaveLength(0);
      expect(section().querySelector('details.sp-handled')!.textContent).toContain('Submitted by a@x.test');
    });

    it('dismisses with the trimmed reason and moves focus to the next card; from the last card it goes to the section heading', async () => {
      const server = serve(fresh([idea(1, 'PROPOSED'), idea(2, 'PROPOSED')]), { [dismissPath(1)]: () => ({ ok: true }), [dismissPath(2)]: () => ({ ok: true }) });
      await open();
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss: Idea 1' }));
      type('Why dismiss it? *', `  ${LONG}  `);
      server.become(fresh([idea(1, 'DISMISSED', { decidedBy: 'a@x.test', decidedAt: '2026-12-15T11:00:00.000Z', note: LONG }), idea(2, 'PROPOSED')]));
      await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: 'Dismiss' })); });
      expect(post(dismissPath(1))[0]![1]).toMatchObject({ data: { reason: LONG } });
      expect(document.activeElement).toBe(within(section()).getByRole('heading', { level: 3, name: 'Idea 2' }));
      expect(document.querySelector('.rv-status')!.textContent).toBe('"Idea 1": dismissed. Next: "Idea 2".');
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss: Idea 2' }));
      type('Why dismiss it? *', LONG);
      server.become(fresh([idea(1, 'DISMISSED'), idea(2, 'DISMISSED')]));
      await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: 'Dismiss' })); });
      expect(document.activeElement).toBe(within(section()).getByRole('heading', { level: 2, name: 'Agent-Speculated Obligations' }));
      expect(document.querySelector('.rv-status')!.textContent).toBe('"Idea 2": dismissed.');
    });

    it('sends one request for a double click and keeps every other action off while it is in flight', async () => {
      let release: (v: unknown) => void = () => {};
      serve(fresh([idea(1, 'PROPOSED'), idea(2, 'PROPOSED')]), { [dismissPath(1)]: () => new Promise(resolve => { release = resolve; }) });
      await open();
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss: Idea 1' }));
      type('Why dismiss it? *', LONG);
      const send = within(section()).getByRole('button', { name: 'Dismiss' });
      await act(async () => { fireEvent.click(send); fireEvent.click(send); });
      expect(post(dismissPath(1))).toHaveLength(1);
      expect((screen.getByRole('button', { name: 'Dismiss: Idea 2' }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole('button', { name: 'Submit to Policy Authority: Idea 2' }) as HTMLButtonElement).disabled).toBe(true);
      await act(async () => { release({ ok: true }); });
    });

    it('shows the server\'s message beside the form when an action is refused, and leaves the idea and the typed words in place', async () => {
      serve(fresh([idea(1, 'PROPOSED')]), { [dismissPath(1)]: () => { throw Object.assign(new Error('Something went wrong on the server.'), { status: 500 }); } });
      await open();
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss: Idea 1' }));
      type('Why dismiss it? *', LONG);
      await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: 'Dismiss' })); });
      expect(within(section()).getByRole('alert').textContent).toContain('Something went wrong on the server.');
      expect(within(section()).getAllByRole('article')).toHaveLength(1);
      expect((screen.getByLabelText('Why dismiss it? *') as HTMLTextAreaElement).value).toBe(LONG);
      expect((within(section()).getByRole('button', { name: 'Dismiss' }) as HTMLButtonElement).disabled).toBe(false);
    });

    it('when another Author got there first, says so at the top of the page and shows the idea as handled', async () => {
      const server = serve(fresh([idea(1, 'PROPOSED')]), { [submitPath(1)]: () => { throw Object.assign(new Error('This idea was already submitted, dismissed or dropped.'), { status: 409 }); } });
      await open();
      fireEvent.click(screen.getByRole('button', { name: 'Submit to Policy Authority: Idea 1' }));
      type('Why is this valid and relevant? *', LONG);
      server.become(fresh([idea(1, 'DISMISSED', { decidedBy: 'other@x.test', decidedAt: '2026-12-15T11:00:00.000Z', note: 'Not ours; handled elsewhere.' })]));
      await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: 'Submit to Policy Authority' })); });
      expect(screen.getAllByRole('alert').map(a => a.textContent).join(' ')).toContain('This idea was already submitted, dismissed or dropped.');
      expect(within(section()).queryAllByRole('article')).toHaveLength(0);
      expect(section().querySelector('details.sp-handled')!.textContent).toContain('Dismissed by other@x.test');
    });

    it('says nothing, and changes nothing, when the session ended during the request', async () => {
      serve(fresh([idea(1, 'PROPOSED')]), { [dismissPath(1)]: () => { throw Object.assign(new Error('Your session ended.'), { sessionExpired: true }); } });
      await open();
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss: Idea 1' }));
      type('Why dismiss it? *', LONG);
      await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: 'Dismiss' })); });
      expect(screen.queryAllByRole('alert').map(a => a.textContent).join('')).toBe('');
      expect(within(section()).getAllByRole('article')).toHaveLength(1);
    });

    it('an answer that arrives after the person has moved to another review cannot move focus, say anything, or read the old one again', async () => {
      const OTHER = '44444444-4444-4444-8444-444444444444';
      let release: (v: unknown) => void = () => {};
      const mine = fresh([idea(1, 'PROPOSED')]);
      const theirs = { ...review([ob(1, 'IN_REVIEW')], ['POLICY_AUTHORITY']), evaluation: { ...review([]).evaluation, id: OTHER } };
      api.mockImplementation(async (path, options) => {
        if (path === `/api/evaluations/${OTHER}/review`) return theirs;
        if (path === reviewPath && !options?.method) return mine;
        if (path === dismissPath(1) && options?.method === 'POST') return new Promise(resolve => { release = resolve; });
        throw new Error('unexpected ' + path);
      });
      await open();
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss: Idea 1' }));
      type('Why dismiss it? *', LONG);
      await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: 'Dismiss' })); });
      location.hash = `#/evaluations/${OTHER}/review`;
      await act(async () => { await ui().showReview(OTHER); });
      const there = within(screen.getByRole('navigation', { name: 'Obligations' })).getByRole('button', { name: /Obligation 1/ });
      there.focus();
      const reads = api.mock.calls.filter(([p]) => p === reviewPath).length;
      await act(async () => { release({ ok: true }); });
      expect(document.activeElement).toBe(there);
      expect(document.querySelector('.rv-status')!.textContent).toBe('');
      expect(api.mock.calls.filter(([p]) => p === reviewPath).length).toBe(reads);
    });
  });

  describe('a submitted idea in the list and detail', () => {
    const link = (over: Record<string, unknown> = {}) => ({ id: 'sp-1', proposerReasoning: 'Reasoning: the change touches approval.', criticReason: 'Kept: plausible.', criticConcern: 'Concern: only a guess.',
      criticChecked: 'Checked: the stories.', toConfirm: 'Confirm: a policy on approval links.', note: 'It matters because refunds are audited.', submittedBy: 'author@example.test',
      submittedAt: '2026-12-15T11:00:00.000Z', ...over });
    const spec = (n: number, state = 'IN_REVIEW', over: Record<string, unknown> = {}) => ob(n, state, { origin: 'SPECULATED', facts: [], speculation: link(), title: `Speculated ${n}`, ...over });
    const rail = () => screen.getByRole('navigation', { name: 'Obligations' });

    it('marks it in the list: a Speculated tag, and an accessible name that says "speculated, no evidence"; the others keep their words', async () => {
      routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'IN_REVIEW'), spec(2), ob(3, 'DRAFT', { origin: 'MANUAL', facts: [] })])];
      await open();
      const rows = within(rail()).getAllByRole('button');
      expect(rows[1]!.textContent).toContain('speculated, no evidence');
      expect(rows[1]!.querySelector('.rv-spec')!.textContent).toBe('Speculated');
      expect(rows[0]!.textContent).toContain('1 statement');
      expect(rows[0]!.textContent).not.toMatch(/speculated/i);
      expect(rows[2]!.textContent).toContain('no agent evidence');
      expect(rows[2]!.textContent).not.toMatch(/speculated/i);
      const cells = within(screen.getByRole('list', { name: 'Obligations by state' })).getAllByRole('button');
      expect(cells.map(c => c.getAttribute('aria-label'))).toEqual(['Obligation 1: In review', 'Speculated 2: In review, speculated, no evidence', 'Obligation 3: Draft']);
    });

    it('adds a Speculated filter only when there are some, and it shows just those', async () => {
      routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'IN_REVIEW'), spec(2), spec(3, 'ACCEPTED')])];
      await open();
      const filters = within(screen.getByRole('group', { name: 'Show obligations' }));
      const chip = filters.getByRole('button', { name: /^Speculated 2$/ });
      expect(chip.getAttribute('aria-pressed')).toBe('false');
      fireEvent.click(chip);
      expect(chip.getAttribute('aria-pressed')).toBe('true');
      expect(within(rail()).getAllByRole('button').map(b => b.textContent)).toEqual([expect.stringContaining('Speculated 2'), expect.stringContaining('Speculated 3')]);
      shell.reset();
      routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'IN_REVIEW')])];
      await open();
      expect(within(screen.getByRole('group', { name: 'Show obligations' })).queryByRole('button', { name: /Speculated/ })).toBeNull();
    });

    it('shows, instead of the facts, that no evidence is cited, with the Critic\'s words, why it was raised, what would confirm it and the Author\'s note', async () => {
      routes[`GET /api/evaluations/${EVAL}/review`] = [review([spec(1)], ['POLICY_AUTHORITY'])];
      await open();
      const detail = screen.getByRole('region', { name: /Speculated 1/ });
      for (const text of ['No evidence cited', 'AI opinion. Not evidence. Not checked against any source.', 'Why the Critic kept it', 'Kept: plausible.', 'The Critic\'s concern', 'Concern: only a guess.',
        'What the Critic checked', 'Checked: the stories.', 'What would confirm it', 'Confirm: a policy on approval links.', 'Why it was raised', 'Reasoning: the change touches approval.',
        'The Author\'s note', 'It matters because refunds are audited.', 'author@example.test']) expect(detail.textContent).toContain(text);
      expect(detail.querySelector('time')!.getAttribute('datetime')).toBe('2026-12-15T11:00:00.000Z');
      expect(within(detail).queryByRole('list', { name: 'Sources' })).toBeNull();
      expect(detail.textContent).not.toContain('Backed by');
      expect(detail.textContent).not.toContain('Added by hand');
      expect(detail.textContent).toContain('Speculated by the agents, submitted by a@x.test');
    });

    it('never colours the speculated marking green, and keeps its model text as text', async () => {
      routes[`GET /api/evaluations/${EVAL}/review`] = [review([spec(1, 'IN_REVIEW', { speculation: link({ criticReason: '<img src=x onerror=alert(1)>' }) })], ['POLICY_AUTHORITY'])];
      await open();
      const detail = screen.getByRole('region', { name: /Speculated 1/ });
      expect(detail.querySelector('.rv-spec')).toBeTruthy();
      expect(detail.querySelector('.rv-spec.tone-ready, .rv-spec.tone-accepted, .sp-noev.tone-ready, .rv-spec.finding-good')).toBeNull();
      expect(detail.querySelector('img')).toBeNull();
      expect(detail.textContent).toContain('<img src=x onerror=alert(1)>');
    });

    it('warns the Policy Authority that nothing supports it, ties the warning to Accept, and decides exactly as for any obligation', async () => {
      routes[`GET /api/evaluations/${EVAL}/review`] = [review([spec(1)], ['POLICY_AUTHORITY'])];
      routes[`POST /api/evaluations/${EVAL}/obligations/ob-1/review`] = [{ ok: true }];
      await open();
      const warning = 'No evidence supports this obligation. Accept it only if you are setting this rule on purpose, and say why.';
      const note = screen.getByText(warning);
      const accept = screen.getByRole('button', { name: /Accept/ });
      expect(accept.getAttribute('aria-describedby')!.split(' ')).toContain(note.id);
      fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'We are setting this rule on purpose.' } });
      await act(async () => { fireEvent.click(accept); });
      const sent = api.mock.calls.find(([p, o]) => p === `/api/evaluations/${EVAL}/obligations/ob-1/review` && o?.method === 'POST')!;
      expect(sent[1]).toMatchObject({ data: { action: 'ACCEPT', version: 1, rationale: 'We are setting this rule on purpose.', criticality: 'MEDIUM' } });
    });

    it('leaves hand-made and agent obligations as they were: their facts, no warning, no Speculated tag', async () => {
      routes[`GET /api/evaluations/${EVAL}/review`] = [review([ob(1, 'IN_REVIEW')], ['POLICY_AUTHORITY'])];
      await open();
      const detail = screen.getByRole('region', { name: /Obligation 1/ });
      expect(within(detail).getByRole('list', { name: 'Sources' })).toBeTruthy();
      expect(detail.textContent).not.toContain('No evidence supports this obligation');
      expect(detail.textContent).not.toContain('No evidence cited');
      expect(detail.querySelector('.rv-spec')).toBeNull();
      expect(detail.textContent).toContain('Proposed by the agents for');
    });
  });
});

describe('review page: send all for review, and the hint when nobody can decide', () => {
  const reviewPath = `/api/evaluations/${EVAL}/review`, sendPath = `/api/evaluations/${EVAL}/submit-for-review`;
  const posts = (path: string) => api.mock.calls.filter(([p, o]) => p === path && o?.method === 'POST');
  const panel = () => screen.queryByRole('region', { name: 'Send for review' });
  const asAuthor = (obligations: unknown[], extra: Record<string, unknown> = {}, roles = ['AUTHOR']) => review(obligations, roles, { reviewers: { policyAuthorities: 1 }, ...extra });
  /** The review as the server says it now, and the send as the server answers it. */
  function serve(first: unknown, send: (options: { data?: unknown }) => unknown) {
    let now = first;
    api.mockImplementation(async (path, options) => {
      if (path === reviewPath && !options?.method) return now;
      if (path === sendPath && options?.method === 'POST') return send(options);
      throw new Error('unexpected ' + path);
    });
    return { become: (next: unknown) => { now = next; } };
  }
  const drafts = () => [ob(1, 'DRAFT', { version: 3 }), ob(2, 'DRAFT', { origin: 'MANUAL', version: 5, facts: [] }), ob(3, 'IN_REVIEW')];

  it('gives an Author one button for every draft, the agents\' and the hand-made, and says where they came from', async () => {
    serve(asAuthor(drafts()), () => ({}));
    await open();
    const send = within(panel()!);
    expect(send.getByRole('button', { name: 'Send all 2 for review' })).toBeTruthy();
    expect(panel()!.textContent).toContain('2 obligations are still drafts');
    expect(panel()!.textContent).toContain('1 from the agents, 1 written by hand');
  });

  it('sits below the obligations, with its button last, after the sentence and the note', async () => {
    serve(asAuthor(drafts()), () => ({}));
    await open();
    const list = screen.getByRole('navigation', { name: 'Obligations' });
    expect(list.compareDocumentPosition(panel()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const button = within(panel()!).getByRole('button', { name: 'Send all 2 for review' });
    const note = within(panel()!).getByText('Each one is checked as if you sent it on its own. If one cannot be sent, none are.');
    expect(note.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows it to nobody but an Author, and not when there is nothing in draft or the evaluation is finished', async () => {
    for (const [name, data] of [
      ['a Policy Authority', review(drafts(), ['POLICY_AUTHORITY'], { reviewers: { policyAuthorities: 1 } })],
      ['a viewer', review(drafts(), ['VIEWER'], { reviewers: { policyAuthorities: 1 } })],
      ['an Author with no draft', asAuthor([ob(1, 'IN_REVIEW'), ob(2, 'ACCEPTED')])],
      ['a finished evaluation', { ...asAuthor(drafts()), evaluation: { ...asAuthor(drafts()).evaluation, status: 'FROZEN' } }],
    ] as const) {
      serve(data, () => ({}));
      shell.reset();
      await open();
      expect(panel(), name).toBeNull();
    }
  });

  it('sends the drafts and versions the page shows, then reads the review again, says how many went, and puts focus on that message', async () => {
    const server = serve(asAuthor(drafts()), () => ({ submitted: 2, evaluationStatus: 'IN_REVIEW' }));
    await open();
    server.become(asAuthor([ob(1, 'IN_REVIEW', { version: 4 }), ob(2, 'IN_REVIEW', { origin: 'MANUAL', version: 6, facts: [] }), ob(3, 'IN_REVIEW')]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send all 2 for review' })); });
    expect(posts(sendPath)).toHaveLength(1);
    expect(posts(sendPath)[0]![1]!.data).toEqual({ expected: [{ id: 'ob-1', version: 3 }, { id: 'ob-2', version: 5 }] });
    expect(screen.getByRole('status').textContent).toBe('2 obligations sent for review.');
    expect(document.activeElement).toBe(screen.getByRole('status'));
    expect(panel()).toBeNull();                                           // nothing left in draft
    expect(within(screen.getByRole('region', { name: 'Review progress' })).getAllByRole('button', { name: /IN_REVIEW|In review/i }).length).toBeGreaterThan(0);
  });

  it('sends one request for a double click and keeps every other action off while it is in flight', async () => {
    let release: (v: unknown) => void = () => {};
    serve(asAuthor(drafts()), () => new Promise(resolve => { release = resolve; }));
    await open();
    const button = screen.getByRole('button', { name: 'Send all 2 for review' });
    await act(async () => { fireEvent.click(button); fireEvent.click(button); });
    expect(posts(sendPath)).toHaveLength(1);
    expect((screen.getByRole('button', { name: 'Sending…' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { release({ submitted: 2, evaluationStatus: 'IN_REVIEW' }); });
  });

  it('shows the server\'s reason at the top when one draft cannot be sent, changes nothing, and does not send again by itself', async () => {
    serve(asAuthor(drafts()), () => { throw Object.assign(new Error('"Obligation 2": Provide a source reference and its version before requesting review.'), { status: 400 }); });
    await open();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send all 2 for review' })); });
    expect(screen.getAllByRole('alert').map(a => a.textContent).join(' ')).toContain('"Obligation 2": Provide a source reference');
    expect(screen.getByRole('status').textContent).toBe('');
    expect(posts(sendPath)).toHaveLength(1);
    expect((screen.getByRole('button', { name: 'Send all 2 for review' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('when the drafts changed under the page, says so, reads the review again and sends nothing more', async () => {
    const server = serve(asAuthor(drafts()), () => { throw Object.assign(new Error('The drafts changed since this page loaded. Reload and check them again.'), { status: 409 }); });
    await open();
    server.become(asAuthor([ob(1, 'DRAFT', { version: 4 }), ob(2, 'IN_REVIEW', { origin: 'MANUAL', version: 6, facts: [] }), ob(3, 'IN_REVIEW')]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send all 2 for review' })); });
    expect(screen.getAllByRole('alert').map(a => a.textContent).join(' ')).toContain('The drafts changed since this page loaded.');
    expect(posts(sendPath)).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Send all 1 for review' })).toBeTruthy();   // the page now shows what the server says
  });

  it('says nothing, and changes nothing, when the session ended during the request', async () => {
    serve(asAuthor(drafts()), () => { throw Object.assign(new Error('Your session ended.'), { sessionExpired: true }); });
    await open();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send all 2 for review' })); });
    expect(screen.queryAllByRole('alert').map(a => a.textContent).join('')).toBe('');
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('an answer that arrives after the person has moved to another review cannot move focus, say anything, or read the old one again', async () => {
    const OTHER = '44444444-4444-4444-8444-444444444444';
    let release: (v: unknown) => void = () => {};
    const theirs = { ...review([ob(1, 'IN_REVIEW')], ['POLICY_AUTHORITY']), evaluation: { ...review([]).evaluation, id: OTHER } };
    api.mockImplementation(async (path, options) => {
      if (path === `/api/evaluations/${OTHER}/review`) return theirs;
      if (path === reviewPath && !options?.method) return asAuthor(drafts());
      if (path === sendPath && options?.method === 'POST') return new Promise(resolve => { release = resolve; });
      throw new Error('unexpected ' + path);
    });
    await open();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send all 2 for review' })); });
    location.hash = `#/evaluations/${OTHER}/review`;
    await act(async () => { await ui().showReview(OTHER); });
    const there = within(screen.getByRole('navigation', { name: 'Obligations' })).getByRole('button', { name: /Obligation 1/ });
    there.focus();
    const reads = api.mock.calls.filter(([p]) => p === reviewPath).length;
    await act(async () => { release({ submitted: 2, evaluationStatus: 'IN_REVIEW' }); });
    expect(document.activeElement).toBe(there);
    expect(document.querySelector('.rv-status')!.textContent).toBe('');
    expect(api.mock.calls.filter(([p]) => p === reviewPath).length).toBe(reads);
  });

  it('leaves out what is waiting for the Author\'s own answer, says so, and shows the note even when nothing else is in draft', async () => {
    serve(asAuthor([ob(1, 'CLARIFICATION_REQUIRED'), ob(2, 'IN_REVIEW')]), () => ({}));
    await open();
    expect(screen.queryByRole('button', { name: /Send all/ })).toBeNull();
    expect(panel()!.textContent).toContain('1 obligation is waiting for your answer to a question from the Policy Authority');
    expect(panel()!.textContent).toContain('Open it and send it again');
  });

  describe('the hint when no Policy Authority holds the application', () => {
    const WARNING = /No Policy Authority is assigned to this application/;
    it('tells an Author that nobody can decide or be told, beside the button, and what to ask for', async () => {
      serve(asAuthor(drafts(), { reviewers: { policyAuthorities: 0 } }), () => ({}));
      await open();
      const text = panel()!.textContent!;
      expect(text).toMatch(WARNING);
      expect(text).toContain('nobody can decide on these obligations or be told when you send them for review');
      expect(text).toContain('Ask your workspace administrator to give someone the Policy Authority role on this application');
      expect(within(panel()!).getByRole('button', { name: 'Send all 2 for review' })).toBeTruthy();       // still allowed: the same as sending one alone
    });
    it('is shown to an Author with nothing to send too, as long as the evaluation is in review', async () => {
      serve(asAuthor([ob(1, 'IN_REVIEW')], { reviewers: { policyAuthorities: 0 } }), () => ({}));
      await open();
      expect(panel()!.textContent).toMatch(WARNING);
      expect(screen.queryByRole('button', { name: /Send all/ })).toBeNull();
    });
    it('says "you are the only one" to an Author who is also the Policy Authority', async () => {
      serve(asAuthor(drafts(), { reviewers: { policyAuthorities: 0 } }, ['AUTHOR', 'POLICY_AUTHORITY']), () => ({}));
      await open();
      expect(panel()!.textContent).toContain('You are the only Policy Authority on this application. Nobody else will be told when you send obligations for review');
      expect(panel()!.textContent).toContain('the review rules do not let you decide on obligations you proposed yourself, which includes the agents\' drafts made for you');
      expect(panel()!.textContent).not.toMatch(WARNING);
    });
    it('is not shown when someone else holds the role, when the server sends no count, to anyone but an Author, or once the evaluation is finished', async () => {
      for (const [name, data] of [
        ['someone else holds it', asAuthor([ob(1, 'IN_REVIEW')], { reviewers: { policyAuthorities: 2 } })],
        ['an older server', review([ob(1, 'IN_REVIEW')], ['AUTHOR'])],
        ['a Policy Authority', review([ob(1, 'IN_REVIEW')], ['POLICY_AUTHORITY'], { reviewers: { policyAuthorities: 0 } })],
        ['a viewer', review([ob(1, 'IN_REVIEW')], ['VIEWER'], { reviewers: { policyAuthorities: 0 } })],
        ['a finished evaluation', { ...asAuthor([ob(1, 'IN_REVIEW')], { reviewers: { policyAuthorities: 0 } }), evaluation: { ...asAuthor([]).evaluation, status: 'FROZEN' } }],
      ] as const) {
        serve(data, () => ({}));
        shell.reset();
        await open();
        expect(document.body.textContent, name).not.toMatch(WARNING);
        expect(document.body.textContent, name).not.toContain('You are the only Policy Authority');
      }
    });
  });
});
