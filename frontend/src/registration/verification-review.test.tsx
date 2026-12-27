/**
 * The Verification section, part 2 (spec/verification-workflow/SPEC-policy-mapping.md, Screens): the Author decides each
 * proposed link, may add one by hand, and submits; a stopped round shows what is missing with copy-ready text; a passed
 * round and earlier rounds are read-only.
 */
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeShell } from '../test-utils';
import type { Api } from '../shell-contract';
import { createRegistrationUI } from './registration-module';

const shell = fakeShell();
const SET = '66666666-6666-4666-8666-666666666666';
const DIGEST = 'sha256:' + 'a'.repeat(64), PROPOSALS = 'sha256:' + 'b'.repeat(64);
const obligation = (id: string, title: string, decision = 'ACCEPTED') => ({ id, version: 2, title, statement: `${title}, stated.`, criticality: 'HIGH', decision,
  decidedBy: 'authority@example.test', origin: 'GENERATED' });
const obligations = [obligation('o-1', 'Self-approval refused'), obligation('o-2', 'Account numbers are masked'), obligation('o-3', 'A rejected idea', 'REJECTED')];
const frozenSet = () => ({ id: SET, evaluationId: '33333333-3333-4333-8333-333333333333', version: 1, headSha: '1'.repeat(40), digest: DIGEST, digestVerified: true,
  approvedBy: 'authority@example.test', rationale: 'All decided.', approvedAt: '2026-12-06T12:00:00Z', indexVersions: {},
  body: { pullRequest: { repository: 'acme/app', number: 6, url: 'https://github.com/acme/app/pull/6' }, obligations } });
const row = (label: string, id: string, statement: string) => ({ label, policyId: id.split('.')[0], policyTitle: `${id.split('.')[0]} title`, policyObligationId: id, statement,
  file: `policies/${id}.yaml`, blobSha: '1a'.repeat(20), commitSha: '2'.repeat(40) });
const POLICIES = [row('P1', 'FIN-001.1', 'The person who requested a change cannot approve it.'), row('P2', 'SEC-001.1', 'Screens show only the last four digits.'),
  row('P3', 'SEC-004.1', 'An approval link stops working after 24 hours.')];
const proposal = (id: string, obligationId: string, label: string, over: Record<string, unknown> = {}) => ({ id, obligationId, obligationVersion: 2, policyLabel: label,
  policy: POLICIES.find(p => p.label === label), quote: 'cannot approve it', reason: 'The obligation refuses self-approval.', proposedBy: 'agent.policy_analyst',
  unchangedSinceRound: null, createdAt: '2026-12-07T10:00:00Z', ...over });
const YAML = '# SUGGESTED-1: replace this id.\nid: SUGGESTED-1\ntitle: Masking  of "account" numbers\n';
const suggestion = { id: 's-1', obligationId: 'o-2', label: 'SUGGESTED-1', title: 'Masking of account numbers', rule: 'Screens show only the last four digits.', shownSeverity: 'high',
  reasons: [{ text: 'The change adds a screen that shows numbers.', factIds: ['f-1'] }], yamlText: YAML, createdAt: '2026-12-07T10:00:00Z' };
const round = (over: Record<string, unknown> = {}) => ({ id: 'round-1', frozenSetId: SET, round: 1, status: 'AWAITING_AUTHOR', aiConfirmed: true, timedOut: false, model: 'm', note: null,
  policiesRepository: 'acme/policies', policiesRef: 'FROZEN_SET', policiesCommit: '2'.repeat(40), failureCode: null, failureMessage: null, startedBy: 'author@example.test',
  startedAt: '2026-12-07T10:00:00Z', submittedBy: null, submittedAt: null, finishedAt: null, proposalsDigest: PROPOSALS, policies: POLICIES,
  proposals: [proposal('pr-1', 'o-1', 'P1')], decisions: [], items: [], suggestions: [suggestion], ...over });
const stopped = (over: Record<string, unknown> = {}) => round({ status: 'STOPPED', submittedBy: 'author@example.test', submittedAt: '2026-12-07T11:00:00Z',
  decisions: [{ proposalId: 'pr-1', action: 'CONFIRM', decidedBy: 'author@example.test', decidedAt: '2026-12-07T11:00:00Z' }],
  items: [{ obligationId: 'o-1', obligationVersion: 2, state: 'LINKED' }, { obligationId: 'o-2', obligationVersion: 2, state: 'NO_POLICY' }], ...over });
const view = (rounds: unknown[], over: Record<string, unknown> = {}) => ({ frozenSetId: SET, digest: DIGEST, myRoles: ['AUTHOR'], agentsConfigured: true, policiesConfigured: true,
  ai: { available: true, model: 'anthropic/claude-sonnet-4.5' }, canStart: false, canSubmit: true, canCheckAgain: false, rounds, ...over });

const VIEW = `GET /api/frozen-sets/${SET}/verification`, SUBMIT = 'POST /api/policy-mapping-rounds/round-1/submit';
let api: ReturnType<typeof vi.fn<Api>>;
let routes: Record<string, unknown[]>;
const ui = () => createRegistrationUI({ S: { session: null }, api, shell, refresh: vi.fn(async () => {}), toast: vi.fn() });

beforeEach(() => {
  routes = { [`GET /api/frozen-sets/${SET}`]: [frozenSet()] };
  api = vi.fn<Api>(async (path, options) => {
    const queue = routes[`${options?.method ?? 'GET'} ${path}`];
    if (!queue?.length) throw new Error('unexpected ' + path);
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next instanceof Error) throw next;
    return next;
  });
});
afterEach(() => { shell.reset(); vi.unstubAllGlobals(); });

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
async function open() { location.hash = `#/frozen-sets/${SET}`; await ui().showFrozenSet(SET); await flush(); }
const section = () => screen.getByRole('region', { name: 'Verification' });
const press = async (element: HTMLElement) => { await act(async () => { fireEvent.click(element); }); await flush(); };
const of = (title: string) => within(section()).getByRole('group', { name: title });
const choice = (title: string, policy: string) => within(of(title)).getByRole('group', { name: `Decision on ${policy}` });
const radio = (title: string, policy: string, name: 'Confirm' | 'Remove') => within(choice(title, policy)).getByRole('radio', { name }) as HTMLInputElement;
const submit = () => within(section()).getByRole('button', { name: 'Submit' }) as HTMLButtonElement;
const posted = () => api.mock.calls.filter(([, options]) => options?.method === 'POST').map(([, options]) => options!.data as Record<string, unknown>);

describe('waiting for the Author', () => {
  it('shows each accepted obligation with its proposed link in the policy\'s own words, and nothing decided', async () => {
    routes[VIEW] = [view([round()])];
    await open();
    const first = of('Self-approval refused');
    expect(within(first).getByText('Self-approval refused, stated.')).toBeTruthy();
    expect(first.textContent).toContain('The person who requested a change cannot approve it.');
    expect(within(first).getByText('cannot approve it', { selector: 'mark' })).toBeTruthy();
    expect(first.textContent).toContain('The obligation refuses self-approval.');
    expect(radio('Self-approval refused', 'FIN-001.1', 'Confirm').checked).toBe(false);
    expect(radio('Self-approval refused', 'FIN-001.1', 'Remove').checked).toBe(false);
    expect(within(section()).queryByRole('group', { name: 'A rejected idea' })).toBeNull();
    expect(within(of('Account numbers are masked')).getByText('No policy link was proposed.')).toBeTruthy();
    expect(submit().disabled).toBe(true);
    expect(within(section()).getByText('1 proposed link still to decide.')).toBeTruthy();
  });

  it('sends every decision with the digest of what was shown, and says beforehand what will stop', async () => {
    routes[VIEW] = [view([round({ proposals: [proposal('pr-1', 'o-1', 'P1'), proposal('pr-2', 'o-1', 'P2', { quote: 'last four digits' })] })])];
    routes[SUBMIT] = [{ round: stopped() }];
    await open();
    await press(radio('Self-approval refused', 'FIN-001.1', 'Confirm'));
    await press(radio('Self-approval refused', 'SEC-001.1', 'Remove'));
    expect(within(section()).getByText('1 obligation has no policy link, so the round will stop.')).toBeTruthy();
    routes[VIEW] = [view([stopped()], { canCheckAgain: true, canSubmit: false })];
    await press(submit());
    expect(posted()).toEqual([{ requestKey: expect.stringMatching(/^[A-Za-z0-9]{8,80}$/), proposalsDigest: PROPOSALS,
      decisions: [{ proposalId: 'pr-1', action: 'CONFIRM' }, { proposalId: 'pr-2', action: 'REMOVE' }], added: [] }]);
    expect(within(section()).getByRole('status').textContent).toContain('Round 1 stopped');
    expect(document.activeElement).toBe(within(section()).getByRole('heading', { name: 'Verification' }));
  });

  it('counts an obligation whose only link is removed among those that will stop the round', async () => {
    routes[VIEW] = [view([round()])];
    await open();
    expect(within(section()).getByText('1 obligation has no policy link, so the round will stop.')).toBeTruthy();
    await press(radio('Self-approval refused', 'FIN-001.1', 'Remove'));
    expect(within(section()).getByText('2 obligations have no policy link, so the round will stop.')).toBeTruthy();
  });

  it('adds a policy by hand from the pinned list, found by searching, and takes it back', async () => {
    routes[VIEW] = [view([round()])];
    routes[SUBMIT] = [{ round: stopped() }];
    await open();
    const masked = () => of('Account numbers are masked');
    const opener = () => within(masked()).getByRole('button', { name: 'Add policy' });
    expect(opener().getAttribute('aria-expanded')).toBe('false');
    await press(opener());
    expect(opener().getAttribute('aria-expanded')).toBe('true');
    const search = within(masked()).getByRole('searchbox', { name: 'Search the policies' });
    await act(async () => { fireEvent.change(search, { target: { value: 'four DIGITS' } }); });
    expect(within(masked()).queryByRole('button', { name: 'Add FIN-001.1' })).toBeNull();
    await press(within(masked()).getByRole('button', { name: 'Add SEC-001.1' }));
    expect(masked().textContent).toContain('Added by you');
    expect(document.activeElement).toBe(opener());
    opener().blur();
    await press(within(masked()).getByRole('button', { name: 'Take back SEC-001.1' }));
    expect(masked().textContent).not.toContain('Added by you');
    expect(document.activeElement).toBe(opener());
    await press(opener());
    await press(within(masked()).getByRole('button', { name: 'Add SEC-001.1' }));
    await press(radio('Self-approval refused', 'FIN-001.1', 'Confirm'));
    expect(within(section()).queryByText(/so the round will stop/)).toBeNull();
    await press(submit());
    expect(posted()[0]!.added).toEqual([{ obligationId: 'o-2', policyLabel: 'P2' }]);
  });

  it('does not offer a policy that is already proposed for that obligation', async () => {
    routes[VIEW] = [view([round()])];
    await open();
    await press(within(of('Self-approval refused')).getByRole('button', { name: 'Add policy' }));
    expect(within(of('Self-approval refused')).queryByRole('button', { name: 'Add FIN-001.1' })).toBeNull();
    expect(within(of('Self-approval refused')).getByRole('button', { name: 'Add SEC-001.1' })).toBeTruthy();
  });

  it('marks links confirmed in an earlier round and confirms them all at once, leaving the others', async () => {
    routes[VIEW] = [view([round({ round: 2, proposals: [proposal('pr-1', 'o-1', 'P1', { unchangedSinceRound: 1 }), proposal('pr-2', 'o-2', 'P2', { quote: 'last four digits' })] })])];
    await open();
    expect(of('Self-approval refused').textContent).toContain('Unchanged since round 1');
    await press(within(section()).getByRole('button', { name: 'Confirm all unchanged' }));
    expect(radio('Self-approval refused', 'FIN-001.1', 'Confirm').checked).toBe(true);
    expect(radio('Account numbers are masked', 'SEC-001.1', 'Confirm').checked).toBe(false);
  });

  it('a round without AI shows its note and is linked by hand', async () => {
    routes[VIEW] = [view([round({ aiConfirmed: false, model: null, note: 'The Author started this round without AI.', proposals: [], suggestions: [] })])];
    await open();
    expect(within(section()).getByText('The Author started this round without AI.')).toBeTruthy();
    expect(within(section()).queryByRole('button', { name: 'Confirm all unchanged' })).toBeNull();
    expect(submit().disabled).toBe(false);
  });

  it('when the links are not the ones shown, says so, reads again and starts the decisions over', async () => {
    routes[VIEW] = [view([round()])];
    routes[SUBMIT] = [Object.assign(new Error('The proposed links are not the ones the page showed. Reload the page.'), { status: 409, code: 'ROUND_CHANGED' })];
    await open();
    await press(radio('Self-approval refused', 'FIN-001.1', 'Confirm'));
    routes[VIEW] = [view([round({ proposalsDigest: 'sha256:' + 'c'.repeat(64) })])];
    await press(submit());
    expect(within(section()).getByRole('alert').textContent).toContain('nothing was saved');
    expect(radio('Self-approval refused', 'FIN-001.1', 'Confirm').checked).toBe(false);
  });

  it('a lost answer keeps the decisions and the request key', async () => {
    routes[VIEW] = [view([round()])];
    routes[SUBMIT] = [new Error('Qivvera could not be reached.'), { round: stopped() }];
    await open();
    await press(radio('Self-approval refused', 'FIN-001.1', 'Confirm'));
    await press(submit());
    expect(radio('Self-approval refused', 'FIN-001.1', 'Confirm').checked).toBe(true);
    await press(submit());
    expect(posted()[1]!.requestKey).toBe(posted()[0]!.requestKey);
  });

  it('when someone else submitted first, says these choices were not saved and shows what was recorded', async () => {
    routes[VIEW] = [view([round()])];
    routes[SUBMIT] = [Object.assign(new Error('This round is not waiting to be submitted. Reload the page.'), { status: 409, code: 'ROUND_NOT_AWAITING_AUTHOR' })];
    await open();
    await press(radio('Self-approval refused', 'FIN-001.1', 'Remove'));
    routes[VIEW] = [view([stopped({ submittedBy: 'author2@example.test' })], { canSubmit: false, canCheckAgain: true })];
    await press(submit());
    expect(within(section()).getByRole('status').textContent).toContain('Round 1 stopped');
    const alert = within(section()).getByRole('alert').textContent;
    expect(alert).toContain('already submitted, so your choices were not saved');
    expect(alert).not.toContain('Reload the page');
  });

  it('a lost answer that did save shows the recorded round, with no error left over', async () => {
    routes[VIEW] = [view([round()])];
    routes[SUBMIT] = [new Error('Qivvera could not be reached.')];
    await open();
    await press(radio('Self-approval refused', 'FIN-001.1', 'Confirm'));
    routes[VIEW] = [view([stopped()], { canSubmit: false, canCheckAgain: true })];
    await press(submit());
    expect(within(section()).getByRole('status').textContent).toContain('Round 1 stopped');
    expect(within(section()).getByRole('alert').textContent).toBe('');
  });

  it('tells apart two policies that use the same obligation id, and sends the one chosen', async () => {
    const twin = { ...row('P4', 'SEC-001.1', 'Exports hide account numbers.'), policyId: 'DATA-009', policyTitle: 'Data exports' };
    routes[VIEW] = [view([round({ policies: [...POLICIES, twin], proposals: [proposal('pr-1', 'o-1', 'P1'), proposal('pr-2', 'o-1', 'P2', { quote: 'last four digits' })] })])];
    routes[SUBMIT] = [{ round: stopped() }];
    await open();
    expect(of('Self-approval refused').textContent).toContain('SEC-001 · SEC-001 title');
    await press(radio('Self-approval refused', 'SEC-001.1 (SEC-001)', 'Confirm'));
    await press(radio('Self-approval refused', 'FIN-001.1', 'Confirm'));       // used once: named by the obligation id alone
    const masked = () => of('Account numbers are masked');
    await press(within(masked()).getByRole('button', { name: 'Add policy' }));
    expect(within(masked()).getByRole('button', { name: 'Add SEC-001.1 (SEC-001)' })).toBeTruthy();
    expect(masked().textContent).toContain('DATA-009 · Data exports');
    await press(within(masked()).getByRole('button', { name: 'Add SEC-001.1 (DATA-009)' }));
    expect(masked().textContent).toContain('DATA-009 · Data exports');
    expect(within(masked()).getByRole('button', { name: 'Take back SEC-001.1 (DATA-009)' })).toBeTruthy();
    await press(submit());
    expect(posted()[0]!.added).toEqual([{ obligationId: 'o-2', policyLabel: 'P4' }]);
  });

  it('someone who cannot submit reads the links, with nothing to decide, and can still copy a suggestion', async () => {
    routes[VIEW] = [view([round()], { myRoles: ['VIEWER'], canSubmit: false })];
    await open();
    expect(section().textContent).toContain('The person who requested a change cannot approve it.');
    expect(section().textContent).toContain('Not decided yet');
    expect(within(section()).queryByRole('radio')).toBeNull();
    expect(within(section()).getAllByRole('button').map(b => b.textContent)).toEqual(['Copy text']);
  });
});

describe('finding your way through the decisions', () => {
  const two = () => view([round({ proposals: [proposal('pr-1', 'o-1', 'P1'), proposal('pr-2', 'o-1', 'P2', { quote: 'last four digits' })] })]);
  const groups = () => within(section()).getAllByRole('group').filter(g => g.tagName === 'DIV').map(g => g.querySelector('h4')!.textContent);

  it('counts what is decided as it is decided', async () => {
    routes[VIEW] = [two()];
    await open();
    expect(section().textContent).toContain('0 of 2 decided');
    await press(radio('Self-approval refused', 'FIN-001.1', 'Confirm'));
    expect(section().textContent).toContain('1 of 2 decided');
  });

  it('takes the keyboard to the next link still to decide, and stops offering once all are decided', async () => {
    routes[VIEW] = [two()];
    await open();
    const next = () => within(section()).queryByRole('button', { name: 'Next to decide' });
    await press(radio('Self-approval refused', 'FIN-001.1', 'Confirm'));
    await press(next()!);
    expect(document.activeElement).toBe(radio('Self-approval refused', 'SEC-001.1', 'Confirm'));
    await press(radio('Self-approval refused', 'SEC-001.1', 'Remove'));
    expect(next()).toBeNull();
  });

  it('centres the answer itself, not the whole card, so a second link cannot land behind the bar', async () => {
    routes[VIEW] = [two()];
    await open();
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
    try {
      await press(radio('Self-approval refused', 'FIN-001.1', 'Confirm'));
      await press(within(section()).getByRole('button', { name: 'Next to decide' }));
    } finally { delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView; }
    expect(scrolled).toEqual([radio('Self-approval refused', 'SEC-001.1', 'Confirm').closest('fieldset')]);
  });

  it('separates obligations with a proposed link from those without, and moves no card when one is decided', async () => {
    routes[VIEW] = [view([round()])];
    await open();
    expect(within(section()).getByRole('heading', { name: 'Proposed links to check (1)' })).toBeTruthy();
    expect(within(section()).getByRole('heading', { name: 'No policy proposed (1)' })).toBeTruthy();
    const before = groups();
    await press(radio('Self-approval refused', 'FIN-001.1', 'Remove'));
    expect(groups()).toEqual(before);
  });

  it('keeps a suggestion short: what it says and copying it are open, its reasons and file text are closed', async () => {
    routes[VIEW] = [view([round()])];
    await open();
    const masked = of('Account numbers are masked');
    const details = masked.querySelector('details')!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain('id: SUGGESTED-1');
    expect(details.textContent).toContain('The change adds a screen that shows numbers.');
    expect(within(details as HTMLElement).queryByRole('button', { name: 'Copy text' })).toBeNull();
    expect(within(masked).getByRole('button', { name: 'Copy text' })).toBeTruthy();
  });

  it('after a round stops, lists what has no policy first, with both counts and what to do', async () => {
    routes[VIEW] = [view([stopped()], { canSubmit: false, canCheckAgain: true })];
    await open();
    expect(groups()).toEqual(['Account numbers are masked', 'Self-approval refused']);
    expect(within(section()).getByRole('heading', { name: 'Without a policy (1)' })).toBeTruthy();
    expect(within(section()).getByRole('heading', { name: 'With a policy (1)' })).toBeTruthy();
    expect(section().textContent).toContain('Ask the policy owner');
  });
});

describe('the three steps', () => {
  const current = () => section().querySelector('[aria-current="step"]')!.textContent;

  it.each([
    ['waiting for the Author', () => view([round()]), 'Author confirms the links'],
    ['stopped', () => view([stopped()], { canSubmit: false, canCheckAgain: true }), 'Stopped'],
    ['running', () => view([round({ status: 'RUNNING', proposals: [], suggestions: [] })], { canSubmit: false }), 'Read the policies'],
    ['not started', () => view([], { canStart: true, canSubmit: false }), 'Read the policies'],
  ])('marks where verification stands when it is %s', async (_name, answer, step) => {
    routes[VIEW] = [answer()];
    await open();
    expect(current()).toContain(step);
  });
});

describe('stopped', () => {
  it('says which obligations have no policy, with the suggestion, and copies its text unchanged', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    routes[VIEW] = [view([stopped()], { canSubmit: false, canCheckAgain: true })];
    await open();
    const masked = of('Account numbers are masked');
    expect(within(masked).getByText('Indeterminate: no policy')).toBeTruthy();
    expect(masked.textContent).toContain('Masking of account numbers');
    expect(masked.textContent).toContain('It is not a policy');
    await press(within(masked).getByRole('button', { name: 'Copy text' }));
    expect(writeText).toHaveBeenCalledWith(YAML);
    expect(masked.textContent).toContain('Copied.');
    expect(within(of('Self-approval refused')).queryByText('Indeterminate: no policy')).toBeNull();
    expect(of('Self-approval refused').textContent).toContain('Confirmed by author@example.test');
    expect(within(section()).getByRole('button', { name: 'Check again' })).toBeTruthy();
  });

  it('says how to copy when the browser cannot', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(async () => { throw new Error('denied'); }) } });
    routes[VIEW] = [view([stopped()], { canSubmit: false, canCheckAgain: true })];
    await open();
    await press(within(of('Account numbers are masked')).getByRole('button', { name: 'Copy text' }));
    expect(of('Account numbers are masked').textContent).toContain('Select the text and copy it.');
  });
});

describe('passed, and earlier rounds', () => {
  it('a passed round shows what each obligation rests on, read-only', async () => {
    const passed = stopped({ status: 'PASSED', items: [{ obligationId: 'o-1', obligationVersion: 2, state: 'LINKED' }] });
    routes[VIEW] = [view([passed], { canSubmit: false })];
    await open();
    expect(of('Self-approval refused').textContent).toContain('FIN-001.1');
    expect(within(section()).queryByRole('radio')).toBeNull();
    expect(within(section()).queryByRole('button', { name: 'Submit' })).toBeNull();
  });

  it('earlier rounds are listed, closed, and hold what they held', async () => {
    const second = round({ id: 'round-2', round: 2, proposals: [], suggestions: [] });
    routes[VIEW] = [view([stopped(), second])];
    await open();
    const earlier = within(section()).getByText(/Round 1: stopped/).closest('details')!;
    expect(earlier.open).toBe(false);
    expect(earlier.textContent).toContain('Confirmed by author@example.test');
    expect(earlier.textContent).toContain('Indeterminate: no policy');
    expect(within(earlier as HTMLElement).queryByRole('radio')).toBeNull();
  });
});
