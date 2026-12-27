/**
 * The Test runs section of the frozen set page (spec/verification-workflow/SPEC-test-execution.md): an approved plan's tests,
 * started by an Author, followed while they run, and what each test did. It never says whether the change is ready.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '../shell-contract';
import { RunsSection, SYNC_MS } from './RunsSection';

const SET = 'set-1', RUNS = `/api/frozen-sets/${SET}/runs`, DIGEST = `sha256:${'d'.repeat(64)}`, AUTHOR = 'author@example.test';
const time = (outcome: string, over: Record<string, unknown> = {}) => ({ outcome, project: 'chromium', attempt: 1, durationMs: 1234, reason: '', moreErrors: 0, errors: [], ...over });
const result = (title: string, line: number, outcome: string, over: Record<string, unknown> = {}) => ({ path: 'tests/bank approval.spec.ts', line, title, environment: false, planned: true, outcome,
  times: outcome === 'MISSING' ? [] : [time(outcome)], ...over });
const ENVIRONMENT = result('V1/qe-runs-head-commit', 1, 'PASSED', { environment: true, planned: false });
const failed = result('a requester cannot approve', 6, 'FAILED_AT_CHECK', { times: [time('FAILED_AT_CHECK', { errors: [{ message: 'Expected: 403\nReceived: 200 <b>x</b>', cut: true, path: 'tests/bank approval.spec.ts', line: 9, check: true }] })] });
const passed = result('a second person approves', 20, 'PASSED');
const at = (line: number) => ({ path: 'tests/bank approval.spec.ts', line });
const line = (id: string, tests: { path: string; line: number }[], over: Record<string, unknown> = {}) => ({ obligationId: id, title: `Obligation ${id}`, action: 'RUN', mode: null, tests, ...over });
const counts = (over: Record<string, unknown> = {}) => ({ tests: 1, passed: 1, failed: 0, notReached: 0, skipped: 0, missing: 0, ...over });
const summary = (over: Record<string, unknown> = {}) => ({ id: 'run-1', number: 1, planId: 'plan-1', planVersion: 2, trial: false, status: 'COMPLETED', step: null, headSha: 'a'.repeat(40), automationCommit: 'c'.repeat(40),
  automationRepository: 'acme/verifiers', githubUrl: 'https://github.com/acme/verifiers/actions/runs/7', createdBy: AUTHOR, createdAt: '2026-12-28T10:00:00Z', finishedAt: '2026-12-28T10:05:00Z',
  cancelRequestedBy: null, failure: null, counts: counts(), problem: null, ...over });
const done = (tests: unknown[], lines: unknown[], over: Record<string, unknown> = {}, results: Record<string, unknown> = {}) => ({ ...summary(over), lines, results: { counts: true, problem: null, errors: [], tests: [ENVIRONMENT, ...tests], ...results } });
const active = (over: Record<string, unknown> = {}) => ({ ...summary({ status: 'WAITING', finishedAt: null, githubUrl: null, counts: null, ...over }), lines: [], results: null });
const view = (over: Record<string, unknown> = {}) => ({ frozenSetId: SET, planId: 'plan-1', planDigest: DIGEST, canStart: false, startBlocked: null, canCancel: false, latest: null, history: [], earlierFailures: [], ...over });
const GREEN = () => done([passed], [line('one', [at(20)])]);

let api: ReturnType<typeof vi.fn<Api>>;
let post: (path: string, n: number) => unknown;
beforeEach(() => { vi.useFakeTimers(); post = () => ({ run: GREEN(), notice: null }); });
afterEach(() => { vi.useRealTimers(); });
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
const later = async () => { await act(async () => { vi.advanceTimersByTime(SYNC_MS); }); await flush(); };
async function open(answers: unknown[], over: { onRefused?: () => void } = {}) {
  let posts = 0;
  api = vi.fn<Api>(async (path, options) => {
    const answer = options?.method === 'POST' ? post(path, ++posts) : path !== RUNS ? GREEN() : answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const shown = render(<RunsSection api={api} setId={SET} stage="plan-1:approved:" {...over} />);
  await flush();
  return shown;
}
const section = () => screen.getByRole('region', { name: 'Test runs' });
const banner = () => within(section()).getAllByRole('status')[0]!;
const tone = () => section().querySelector('.vf-banner')!.className;
const click = async (name: string | RegExp) => { await act(async () => { fireEvent.click(within(section()).getByRole('button', { name })); }); await flush(); };
const posted = () => api.mock.calls.filter(([, o]) => o?.method === 'POST').map(([path, o]) => [path, o!.data as Record<string, unknown>] as const);
const http = (status: number, message: string) => Object.assign(new Error(message), { status });

describe('test runs', () => {
  it('is not shown before there is a plan', async () => {
    await open([view({ planId: null, planDigest: null, startBlocked: { code: 'PLAN_NOT_APPROVED', message: 'Approve the plan first.' } })]);
    expect(screen.queryByRole('region', { name: 'Test runs' })).toBeNull();
  });

  it('says why no run can start, and offers none', async () => {
    await open([view({ startBlocked: { code: 'NO_TEST_TO_RUN', message: 'This plan names no existing test to run.' } })]);
    expect(section().textContent).toContain('This plan names no existing test to run.');
    expect(within(section()).queryByRole('button')).toBeNull();
  });

  it('tells someone who is not an Author who can run them', async () => {
    await open([view()]);
    expect(section().textContent).toContain('An Author of this application can run the tests.');
    expect(within(section()).queryByRole('button')).toBeNull();
  });

  it('an Author starts exactly the plan on the page, and the page follows the run to its end', async () => {
    const sync = [active(), active({ status: 'RUNNING', step: 'Run the tests' }), GREEN()];
    post = path => ({ run: path.endsWith('/sync') ? sync.shift() : active(), notice: null });
    await open([view({ canStart: true }), view({ latest: active(), canCancel: true }), view({ latest: GREEN() })]);
    await click('Run the tests');
    expect(posted()[0]).toEqual(['/api/plans/plan-1/runs', { requestKey: expect.stringMatching(/^[A-Za-z0-9]{8,80}$/), digest: DIGEST }]);
    expect(banner().textContent).toBe('Run 1 is waiting for GitHub to start it.');
    expect(document.activeElement?.textContent).toBe('Test runs');
    await later();
    expect(banner().textContent).toBe('Run 1 is going. Now: Run the tests.');
    await later();
    expect(banner().textContent).toBe('Run 1 is done. 1 planned test: 1 passed.');
    const asked = api.mock.calls.length;
    await later();
    expect(api.mock.calls.length).toBe(asked);
  });

  it('a start whose answer was lost keeps its key, and is not repeated by the page', async () => {
    post = () => new Error('Failed to fetch');
    await open([view({ canStart: true })]);
    await click('Run the tests');
    await later();
    expect(posted()).toHaveLength(1);
    expect(within(section()).getByRole('alert').textContent).toContain('may or may not have started');
    await click('Run the tests');
    expect(posted()[1]![1].requestKey).toBe(posted()[0]![1].requestKey);
  });

  it('a refused start gives its reason, uses a new key next time, and has the plan read again', async () => {
    const onRefused = vi.fn();
    post = () => http(409, 'This plan is out of date.');
    await open([view({ canStart: true })], { onRefused });
    await click('Run the tests');
    expect(within(section()).getByRole('alert').textContent).toBe('This plan is out of date.');
    expect(onRefused).toHaveBeenCalledTimes(1);
    await click('Run the tests');
    expect(posted()[1]![1].requestKey).not.toBe(posted()[0]![1].requestKey);
  });

  it('says when GitHub could not be read, and goes on asking', async () => {
    post = () => ({ run: active({ status: 'RUNNING' }), notice: 'GitHub did not answer.' });
    await open([view({ latest: active({ status: 'RUNNING' }) })]);
    expect(section().textContent).toContain('GitHub did not answer.');
    await later();
    expect(posted()).toHaveLength(2);
    expect(posted()[1]).toEqual(['/api/verification-runs/run-1/sync', {}]);
  });

  it('stops asking when the page is left', async () => {
    post = () => ({ run: active(), notice: null });
    const shown = await open([view({ latest: active() })]);
    shown.unmount();
    await later();
    expect(posted()).toHaveLength(1);
  });

  it('an Author cancels a run; it is then shown as being cancelled, without the button', async () => {
    const cancelling = active({ status: 'RUNNING', cancelRequestedBy: AUTHOR });
    post = path => ({ run: path.endsWith('/cancel') ? cancelling : active({ status: 'RUNNING' }), notice: null });
    await open([view({ latest: active({ status: 'RUNNING' }), canCancel: true }), view({ latest: cancelling })]);
    post = () => ({ run: cancelling, notice: null });
    await click('Cancel the run');
    expect(posted().some(([path, data]) => path === '/api/verification-runs/run-1/cancel' && Object.keys(data).length === 0)).toBe(true);
    expect(banner().textContent).toBe('Run 1 is being cancelled.');
    expect(within(section()).queryByRole('button', { name: 'Cancel the run' })).toBeNull();
  });

  it('shows failures first, by obligation, with the message as plain text and a link to the test', async () => {
    await open([view({ latest: done([failed, passed], [line('good', [at(20)]), line('bad', [at(6)])], { counts: counts({ tests: 2, failed: 1 }) }) })]);
    expect(within(section()).getAllByRole('heading', { level: 4 }).map(h => h.textContent)).toEqual(['Obligation bad', 'Obligation good']);
    expect(banner().textContent).toBe('Run 1 is done. 2 planned tests: 1 failed at its check, 1 passed.');
    expect(tone()).toContain('tone-not-ready');
    const bad = within(section()).getByRole('heading', { name: 'Obligation bad' }).closest('li')!;
    expect(bad.querySelector('pre')!.textContent).toBe('Expected: 403\nReceived: 200 <b>x</b>\n… (cut)');
    expect(bad.querySelector('b')).toBeNull();
    expect(bad.textContent).toContain('The check that failed, at tests/bank approval.spec.ts, line 9');
    expect(within(bad).getByRole('link').getAttribute('href')).toBe(`https://github.com/acme/verifiers/blob/${'c'.repeat(40)}/tests/bank%20approval.spec.ts#L6`);
    expect(within(section()).getByRole('link', { name: 'Open run 1 on GitHub' }).getAttribute('href')).toBe('https://github.com/acme/verifiers/actions/runs/7');
  });

  it('a test that did not reach its check, was skipped or is missing is never shown as passed or as failed at its check', async () => {
    const late = result('late', 30, 'DID_NOT_REACH', { times: [time('DID_NOT_REACH', { reason: 'It ran out of time.' })] });
    const tests = [late, result('left out', 31, 'SKIPPED'), result('gone', 32, 'MISSING')];
    await open([view({ latest: done(tests, [line('one', [at(30), at(31), at(32)])], { counts: counts({ tests: 3, passed: 0, notReached: 1, skipped: 1, missing: 1 }) }) })]);
    expect([...section().querySelectorAll('.pill')].map(p => p.textContent)).toEqual(['Did not reach its check', 'Missing', 'Skipped']);
    expect(section().textContent).toContain('It ran out of time.');
    expect(tone()).toContain('tone-waiting');
  });

  it('names the obligations no test ran for, and is not green because of them', async () => {
    await open([view({ latest: done([passed], [line('one', [at(20)]), line('new', [], { action: 'WRITE' }), line('hole', [], { action: 'GAP' }), line('old', [], { action: 'UPDATE', mode: 'REPLACE' })]) })]);
    for (const words of ['No test ran for these 3 obligations', 'Obligation new: a new test has to be written', 'Obligation hole: the plan leaves it as a gap', 'Obligation old: its test is outdated']) expect(section().textContent).toContain(words);
    expect(tone()).toContain('tone-waiting');
  });

  it('is green only when every obligation had tests and all passed, for the current plan', async () => {
    const shown = await open([view({ latest: GREEN() })]);
    expect(tone()).toContain('tone-ready');
    shown.unmount();
    for (const over of [{ planId: 'plan-2' }, { startBlocked: { code: 'PLAN_STALE', message: 'This plan is out of date.' } }, { latest: { ...GREEN(), trial: true } },
      { earlierFailures: [{ number: 1, runId: 'run-0', title: 'a requester cannot approve', path: 'x' }] }]) {
      const next = await open([view({ latest: GREEN(), ...over })]);
      expect(tone()).toContain('tone-waiting');
      next.unmount();
    }
  });

  it('says first that nothing counts when the environment check did not pass, and lists no other test', async () => {
    const environment = { ...ENVIRONMENT, outcome: 'FAILED_AT_CHECK', times: [time('FAILED_AT_CHECK')] };
    await open([view({ latest: { ...summary({ counts: null, problem: 'No test of this run counts.' }), lines: [line('one', [at(20)])],
      results: { counts: false, problem: 'No test of this run counts.', errors: [], tests: [environment, passed] } } })]);
    expect(banner().textContent).toBe('Run 1 is done, but none of its tests count.');
    expect(section().textContent).toContain('No test of this run counts.');
    expect(section().textContent).not.toContain('a second person approves');
    expect(tone()).toContain('tone-not-ready');
  });

  it('lists suggested tests apart, as warnings that do not change the outcome', async () => {
    const near = result('nearby', 40, 'FAILED_AT_CHECK', { planned: false });
    await open([view({ latest: done([passed, near], [line('one', [at(20)])]) })]);
    expect(section().textContent).toContain('Suggested tests: 1 of 1 did not pass');
    expect(section().textContent).toContain('it never decides the result');
    expect(tone()).toContain('tone-ready');
  });

  it('a trial is called a trial, and a run that failed gives its reason', async () => {
    await open([view({ latest: { ...summary({ trial: true, status: 'FAILED', counts: null, failure: { code: 'RUN_FAILED', message: 'VendorPay did not start.' } }), lines: [], results: null } })]);
    expect(banner().textContent).toBe('Trial run 1 did not finish.');
    expect(section().textContent).toContain('A trial gives no result');
    expect(section().textContent).toContain('VendorPay did not start.');
  });

  it('keeps a failure of an earlier run in sight after a pass, once per test', async () => {
    const found = (number: number) => ({ number, runId: `run-${number}`, title: 'a requester cannot approve', path: 'tests/bank approval.spec.ts' });
    await open([view({ latest: { ...GREEN(), number: 3 }, earlierFailures: [found(2), found(1)] })]);
    expect(section().querySelector('.rn-earlier')!.textContent).toContain('a requester cannot approve (run 1, 2)');
  });

  it('says when the results are for an older version of the plan', async () => {
    await open([view({ planId: 'plan-9', latest: GREEN() })]);
    expect(section().textContent).toContain('These results are for version 2.');
  });

  it('reads an earlier run only when it is opened, once', async () => {
    await open([view({ latest: { ...GREEN(), id: 'run-2', number: 2 }, history: [summary({ id: 'run-2', number: 2 }), summary()] })]);
    const details = within(section()).getByText('Run 1 is done. 1 planned test: 1 passed.').closest('details')!;
    expect(api.mock.calls).toHaveLength(1);
    for (let i = 0; i < 2; i++) { details.open = true; await act(async () => { fireEvent(details, new Event('toggle')); }); await flush(); }
    expect(api.mock.calls.slice(1).map(([path]) => path)).toEqual(['/api/verification-runs/run-1']);
    expect(details.textContent).toContain('a second person approves');
  });
});
