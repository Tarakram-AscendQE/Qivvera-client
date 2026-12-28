/**
 * The Test coverage section of the frozen set page (spec/verification-workflow/SPEC-test-coverage.md): offered after the
 * policy check, a trial when it stopped, AI off until ticked, and each obligation's two statuses with their tests.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '../shell-contract';
import { CoverageSection } from './CoverageSection';
import { POLL_MS } from './EvaluationPage';

const SET = 'set-1', PATH = `/api/frozen-sets/${SET}/coverage`, MODEL = 'anthropic/claude-sonnet-4.5';
const OBLIGATIONS = [{ id: 'a', title: 'Only a Finance Approver approves', statement: 's' }, { id: 'b', title: 'Account numbers are masked', statement: 's' }];
const view = (over: Record<string, unknown> = {}) => ({ frozenSetId: SET, automationConfigured: true, agentsConfigured: true, ai: { available: true, model: MODEL },
  roundId: 'round-2', trialRequired: false, canStart: true, checks: [], ...over });
const check = (over: Record<string, unknown> = {}) => ({ id: 'check-1', number: 1, roundId: 'round-2', outOfDate: false, trial: false, status: 'DONE', timedOut: false,
  automationRepository: 'acme/verifiers', automationCommit: 'c'.repeat(40), automationTests: 3, caseNote: 'The application has no Xray connection.', caseTotal: 0,
  aiConfirmed: true, model: MODEL, note: null, failureMessage: null, startedBy: 'author@example.test', startedAt: '2026-12-27T10:00:00Z', items: [], ...over });
const script = (over: Record<string, unknown> = {}) => ({ source: 'SCRIPT', path: 'tests/bank approval.spec.ts', title: 'a requester cannot approve', startLine: 6, endLine: 9,
  modifier: '', candidate: ['Calls POST /approve'], verdict: 'PARTIAL', quote: 'expect(res.status()).toBe(403)', reason: 'It tries only the requester.', ...over });
const item = (obligationId: string, scriptStatus: string, over: Record<string, unknown> = {}) => ({ obligationId, obligationVersion: 1, scriptStatus, scriptReason: '',
  caseStatus: 'NOT_CHECKED', caseReason: 'The application has no Xray connection.', matches: [], ...over });

let api: ReturnType<typeof vi.fn<Api>>;
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
async function open(answers: unknown[], post: unknown = { check: check() }) {
  api = vi.fn<Api>(async (_path, options) => {
    if (options?.method === 'POST') { if (post instanceof Error) throw post; return post; }
    return answers.length > 1 ? answers.shift() : answers[0];
  });
  render(<CoverageSection api={api} setId={SET} stage="round-2:PASSED" obligations={OBLIGATIONS} />);
  await flush();
}
const section = () => screen.getByRole('region', { name: 'Test coverage' });
const box = () => within(section()).getByRole('checkbox') as HTMLInputElement;
const click = async (name: string) => { await act(async () => { fireEvent.click(within(section()).getByRole('button', { name })); }); await flush(); };
const posted = () => api.mock.calls.filter(([, o]) => o?.method === 'POST').map(([path, o]) => [path, o!.data]);
afterEach(() => vi.useRealTimers());

describe('test coverage', () => {
  it('is not shown before the policy check is submitted', async () => {
    await open([view({ roundId: null, canStart: false })]);
    expect(screen.queryByRole('region', { name: 'Test coverage' })).toBeNull();
  });

  it('an Author starts a check; AI is off until ticked and the box names what is sent', async () => {
    await open([view(), view({ canStart: false, checks: [check({ status: 'RUNNING', automationCommit: null })] })]);
    expect(box().checked).toBe(false);
    const label = box().closest('label')!.textContent!;
    for (const word of [MODEL, 'test code', 'Xray test cases']) expect(label).toContain(word);
    await click('Check test coverage');
    expect(posted()).toEqual([[PATH, { requestKey: expect.stringMatching(/^[A-Za-z0-9]{8,80}$/), roundId: 'round-2', aiConfirmed: false, trial: false }]]);
    expect(within(section()).getByRole('status').textContent).toContain('running');
  });

  it.each([
    ['every script covered', {}, ['COVERED', 'COVERED'], true],
    ['one missing', {}, ['COVERED', 'MISSING'], false],
    ['a trial, all covered', { trial: true }, ['COVERED', 'COVERED'], false],
    ['an older policy check, all covered', { outOfDate: true }, ['COVERED', 'COVERED'], false],
  ] as const)('a finished check is green only when nothing is open: %s', async (_name, over, [first, second], green) => {
    await open([view({ checks: [check({ ...over, items: [item('a', first), item('b', second)] })] })]);
    const banner = within(section()).getByRole('status').closest('.vf-banner')!;
    expect(banner.classList.contains('tone-ready')).toBe(green);
  });

  it('a stopped policy check offers only a labelled trial', async () => {
    await open([view({ trialRequired: true })]);
    expect(within(section()).getByText(/gives no result/)).toBeTruthy();
    await act(async () => { fireEvent.click(box()); });
    await click('Check coverage as a trial');
    expect(posted()[0]![1]).toMatchObject({ aiConfirmed: true, trial: true });
  });

  it('shows both statuses per obligation, what needs attention first, with the file, lines and quote', async () => {
    await open([view({ checks: [check({ items: [item('b', 'COVERED', { matches: [script({ verdict: 'COVERS' })] }),
      item('a', 'NEEDS_UPDATE', { scriptReason: 'A test checks only part of it.', matches: [script()] })] })] })]);
    const titles = within(section()).getAllByRole('heading', { level: 4 }).map(h => h.textContent);
    expect(titles).toEqual(['Only a Finance Approver approves', 'Account numbers are masked']);
    const first = within(section()).getAllByRole('listitem').find(li => li.textContent!.includes('Only a Finance Approver'))!;
    for (const text of ['Needs an update', 'A test checks only part of it.', 'Not checked', 'The application has no Xray connection.',
      'tests/bank approval.spec.ts, lines 6–9', 'expect(res.status()).toBe(403)', 'Calls POST /approve']) expect(first.textContent).toContain(text);
    expect(within(first).getByRole('link', { name: /lines 6–9/ }).getAttribute('href'))
      .toBe(`https://github.com/acme/verifiers/blob/${'c'.repeat(40)}/tests/bank%20approval.spec.ts#L6-L9`);
    expect(within(section()).getByRole('status').textContent).toContain('1 covered, 1 needs an update, 0 missing');
  });

  it('a test that disagrees is shown with both texts, first, and never green', async () => {
    const against = script({ verdict: 'CONFLICT', quote: 'expect(res.status()).toBe(200)', obligationQuote: 'A requester cannot approve.', reason: 'It expects the approval to go through.' });
    await open([view({ checks: [check({ items: [item('b', 'COVERED', { matches: [script({ verdict: 'COVERS' })] }), item('a', 'COVERED', { matches: [script({ verdict: 'COVERS' }), against] })] })] })]);
    expect(within(section()).getAllByRole('heading', { level: 4 })[0]!.textContent).toBe('Only a Finance Approver approves');
    const [first] = within(section()).getAllByRole('listitem');
    for (const text of ['Disagrees with it', 'expect(res.status()).toBe(200)', 'A requester cannot approve.', 'It expects the approval to go through.']) expect(first!.textContent).toContain(text);
    expect(first!.querySelector('details')!.open).toBe(true);
    const status = within(section()).getByRole('status');
    expect(status.textContent).toContain('1 test disagrees with its obligation');
    expect(status.closest('.vf-banner')!.classList.contains('tone-ready')).toBe(false);
  });

  it('asks again while a check runs, and shows a failure', async () => {
    vi.useFakeTimers();
    await open([view({ canStart: false, checks: [check({ status: 'RUNNING', automationCommit: null })] }),
      view({ checks: [check({ status: 'FAILED', failureMessage: 'The automation repository could not be read.' })] })]);
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    expect(within(section()).getByText('The automation repository could not be read.')).toBeTruthy();
    expect(within(section()).getByRole('button', { name: 'Check again' })).toBeTruthy();
  });

  it('marks a check from before the latest policy check as out of date, and a viewer gets no button', async () => {
    await open([view({ canStart: false, checks: [check({ outOfDate: true, items: [item('a', 'MISSING')] })] })]);
    expect(within(section()).getByText(/before the latest policy check/)).toBeTruthy();
    expect(within(section()).queryByRole('button')).toBeNull();
  });
});
