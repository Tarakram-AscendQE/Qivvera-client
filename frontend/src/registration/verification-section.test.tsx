/**
 * The Verification section of the frozen set page (spec/verification-workflow/SPEC-policy-mapping.md, Screens): not
 * started, running, failed, and starting or checking again. A late response never changes a newer page.
 */
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred, fakeShell } from '../test-utils';
import type { Api } from '../shell-contract';
import { createRegistrationUI } from './registration-module';
import { POLL_MS } from './EvaluationPage';

const shell = fakeShell();
const SET = '66666666-6666-4666-8666-666666666666', OTHER = '77777777-7777-4777-8777-777777777777';
const DIGEST = 'sha256:' + 'a'.repeat(64), MODEL = 'anthropic/claude-sonnet-4.5';
const frozenSet = (id = SET, verified = true) => ({ id, evaluationId: '33333333-3333-4333-8333-333333333333', version: 1, headSha: '1'.repeat(40), digest: DIGEST, digestVerified: verified,
  approvedBy: 'authority@example.test', rationale: 'All decided.', approvedAt: '2026-12-06T12:00:00Z', indexVersions: {},
  body: { pullRequest: { repository: 'acme/app', number: 6, url: 'https://github.com/acme/app/pull/6' }, obligations: [] } });
const round = (over: Record<string, unknown> = {}) => ({ id: 'round-1', frozenSetId: SET, round: 1, status: 'RUNNING', aiConfirmed: true, timedOut: false, model: null, note: null,
  policiesRepository: 'acme/policies', policiesRef: 'FROZEN_SET', policiesCommit: null, failureCode: null, failureMessage: null, startedBy: 'author@example.test',
  startedAt: '2026-12-07T10:00:00Z', submittedBy: null, submittedAt: null, finishedAt: null, proposalsDigest: null, policies: [], proposals: [], decisions: [], items: [], suggestions: [], ...over });
const failed = (over: Record<string, unknown> = {}) => round({ status: 'FAILED', failureCode: 'POLICIES_READ_FAILED', failureMessage: 'The policies repository could not be read.', ...over });
const view = (rounds: unknown[] = [], over: Record<string, unknown> = {}) => ({ frozenSetId: SET, digest: DIGEST, myRoles: ['AUTHOR'], agentsConfigured: true, policiesConfigured: true,
  ai: { available: true, model: MODEL }, canStart: rounds.length === 0, canCheckAgain: false, rounds, ...over });
const refusal = (message: string, status?: number) => Object.assign(new Error(message), status ? { status } : {});

const VIEW = `GET /api/frozen-sets/${SET}/verification`, START = `POST /api/frozen-sets/${SET}/verification`, AGAIN = `POST /api/frozen-sets/${SET}/verification/check-again`;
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
afterEach(() => { shell.reset(); vi.useRealTimers(); });

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
async function open(id = SET) { location.hash = `#/frozen-sets/${id}`; await ui().showFrozenSet(id); await flush(); }
const section = () => screen.getByRole('region', { name: 'Verification' });
const button = (name: string) => within(section()).getByRole('button', { name }) as HTMLButtonElement;
const status = () => within(section()).getByRole('status').textContent;
const click = async (name: string) => { await act(async () => { fireEvent.click(button(name)); }); await flush(); };
const consent = () => within(section()).getByRole('checkbox') as HTMLInputElement;
const sent = (method: string) => api.mock.calls.filter(([, options]) => options?.method === method).map(([path, options]) => [path, options!.data as Record<string, unknown>] as const);
const reads = () => api.mock.calls.filter(([path, options]) => !options?.method && path.endsWith('/verification')).length;

describe('not started', () => {
  it('an Author starts it with the digest the page shows; AI is off until ticked, and naming the model', async () => {
    routes[VIEW] = [view()];
    routes[START] = [{ round: round() }];
    await open();
    expect(status()).toBe('Verification has not started.');
    expect(within(section()).getByText(/checked against the policies repository/)).toBeTruthy();
    expect(consent().checked).toBe(false);
    expect(consent().closest('label')!.textContent).toContain(MODEL);
    routes[VIEW] = [view([round({ aiConfirmed: false })])];
    await click('Start verification');
    const [[path, data]] = sent('POST') as [readonly [string, Record<string, unknown>]];
    expect(path).toBe(`/api/frozen-sets/${SET}/verification`);
    expect(data).toEqual({ requestKey: expect.stringMatching(/^[A-Za-z0-9]{8,80}$/), digest: DIGEST, aiConfirmed: false });
    expect(status()).toContain('Round 1 is running');
    expect(document.activeElement).toBe(within(section()).getByRole('heading', { name: 'Verification' }));
  });

  it('ticking the box sends aiConfirmed true', async () => {
    routes[VIEW] = [view()];
    routes[START] = [{ round: round() }];
    await open();
    await act(async () => { fireEvent.click(consent()); });
    await click('Start verification');
    expect(sent('POST')[0]![1].aiConfirmed).toBe(true);
  });

  it.each([['POLICY_AUTHORITY'], ['VIEWER']])('a %s sees who can start it, and no button', async role => {
    routes[VIEW] = [view([], { myRoles: [role], canStart: false })];
    await open();
    expect(within(section()).queryByRole('button')).toBeNull();
    expect(within(section()).queryByRole('checkbox')).toBeNull();
    expect(within(section()).getByText('An Author on this application can start it.')).toBeTruthy();
  });

  it('says what is missing instead of offering a start that would be refused', async () => {
    routes[VIEW] = [view([], { policiesConfigured: false })];
    await open();
    expect(within(section()).getByText(/has no policies repository/)).toBeTruthy();
    expect(within(section()).queryByRole('button')).toBeNull();
    shell.reset();
    routes[VIEW] = [view([], { agentsConfigured: false })];
    await open();
    expect(within(section()).getByText(/no agents service/)).toBeTruthy();
    expect(within(section()).queryByRole('button')).toBeNull();
  });

  it('with no model configured there is no box, and the page says links are made by hand', async () => {
    routes[VIEW] = [view([], { ai: { available: false, model: null } })];
    await open();
    expect(within(section()).queryByRole('checkbox')).toBeNull();
    expect(within(section()).getByText(/links are made by hand/)).toBeTruthy();
    expect(button('Start verification').disabled).toBe(false);
  });

  it('a set that no longer matches its digest is not offered for verification', async () => {
    routes[`GET /api/frozen-sets/${SET}`] = [frozenSet(SET, false)];
    routes[VIEW] = [view()];
    await open();
    expect(within(section()).queryByRole('button')).toBeNull();
    expect(within(section()).getByText(/cannot be verified/)).toBeTruthy();
  });

  it('a refused start is told beside the button and the next try is a new request; a lost answer keeps its key', async () => {
    routes[VIEW] = [view()];
    routes[START] = [refusal('Qivvera could not be reached.'), refusal('This application has no policies repository.', 409), { round: round() }];
    await open();
    await click('Start verification');
    expect(within(section()).getByRole('alert').textContent).toContain('could not be reached');
    await click('Start verification');
    expect(within(section()).getByRole('alert').textContent).toContain('no policies repository');
    await click('Start verification');
    const keys = sent('POST').map(([, data]) => data.requestKey);
    expect(keys[1]).toBe(keys[0]);          // no answer: the same request again, so it cannot start twice
    expect(keys[2]).not.toBe(keys[1]);
    expect(reads()).toBeGreaterThan(1);     // what is stored is read again after every attempt
  });
});

describe('other states', () => {
  it('an archived application is not offered a start or a new round', async () => {
    routes[VIEW] = [view([], { canStart: false })];
    await open();
    expect(within(section()).getByText(/This application is archived/)).toBeTruthy();
    expect(within(section()).queryByRole('button')).toBeNull();
    shell.reset();
    routes[VIEW] = [view([failed()], { canCheckAgain: false })];
    await open();
    expect(within(section()).getByText(/This application is archived/)).toBeTruthy();
    expect(within(section()).queryByRole('button')).toBeNull();
  });

  it('a finished or waiting round says where it stands', async () => {
    const item = (obligationId: string, state: string) => ({ obligationId, state });
    const cases: [Record<string, unknown>, string][] = [
      [{ status: 'AWAITING_AUTHOR' }, 'Round 1 is waiting for an Author to confirm the policy links.'],
      [{ status: 'PASSED', items: [item('a', 'LINKED'), item('b', 'LINKED')] }, 'Round 1 passed: all 2 accepted obligations rest on a policy. Test coverage is not built yet.'],
      [{ status: 'PASSED', items: [item('a', 'LINKED')] }, 'Round 1 passed: the accepted obligation rests on a policy. Test coverage is not built yet.'],
      [{ status: 'STOPPED', items: [item('a', 'LINKED'), item('b', 'NO_POLICY')] }, 'Round 1 stopped: 1 of 2 accepted obligations has no policy.'],
      [{ status: 'STOPPED', items: [item('a', 'NO_POLICY'), item('b', 'NO_POLICY')] }, 'Round 1 stopped: 2 of 2 accepted obligations have no policy.'],
      [{ status: 'STOPPED', items: [item('a', 'NO_POLICY')] }, 'Round 1 stopped: 1 of 1 accepted obligation has no policy.'],
    ];
    for (const [over, sentence] of cases) {
      routes[VIEW] = [view([round(over)])];
      await open();
      expect(status()).toBe(sentence);
      shell.reset();
    }
  });
});

describe('a lost answer whose round did start', () => {
  it('carries nothing into the next round: a new request key, the box unticked, no old error', async () => {
    vi.useFakeTimers();
    routes[VIEW] = [view()];
    routes[START] = [refusal('Qivvera could not be reached.')];
    await open();
    await act(async () => { fireEvent.click(consent()); });
    routes[VIEW] = [view([round()])];
    await click('Start verification');
    expect(status()).toContain('Round 1 is running');
    expect(within(section()).getByRole('alert').textContent).toBe('');
    routes[VIEW] = [view([failed()], { canCheckAgain: true })];
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    expect(consent().checked).toBe(false);
    routes[AGAIN] = [{ round: round({ id: 'round-2', round: 2 }) }];
    await click('Check again');
    const [[, start], [, again]] = sent('POST') as [readonly [string, Record<string, unknown>], readonly [string, Record<string, unknown>]];
    expect(again.requestKey).not.toBe(start.requestKey);
    expect(again.aiConfirmed).toBe(false);
  });
});

describe('running', () => {
  it('asks again every few seconds and stops once the round has moved on', async () => {
    vi.useFakeTimers();
    routes[VIEW] = [view([round()])];
    await open();
    expect(status()).toContain('Round 1 is running');
    expect(within(section()).getByText(/author@example\.test/)).toBeTruthy();
    expect(within(section()).queryByRole('button')).toBeNull();
    const before = reads();
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    expect(reads()).toBe(before + 1);
    routes[VIEW] = [view([failed()], { canCheckAgain: true })];
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    expect(status()).toContain('Round 1 failed');
    const after = reads();
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
    expect(reads()).toBe(after);
  });

  it('a failed refresh is told and asked again; the next answer clears it', async () => {
    vi.useFakeTimers();
    routes[VIEW] = [view([round()])];
    await open();
    routes[VIEW] = [refusal('Qivvera could not be reached.')];
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    expect(within(section()).getByRole('alert').textContent).toContain('could not be reached');
    routes[VIEW] = [view([round()])];
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    expect(within(section()).getByRole('alert').textContent).toBe('');
  });
});

describe('failed and timed out', () => {
  it('shows the reason, and an Author checks again, confirming AI anew', async () => {
    routes[VIEW] = [view([failed()], { canCheckAgain: true })];
    routes[AGAIN] = [{ round: round({ id: 'round-2', round: 2 }) }];
    await open();
    expect(within(section()).getByText('The policies repository could not be read.')).toBeTruthy();
    expect(consent().checked).toBe(false);
    await act(async () => { fireEvent.click(consent()); });
    routes[VIEW] = [view([failed(), round({ id: 'round-2', round: 2, policiesRef: 'HEAD' })])];
    await click('Check again');
    expect(sent('POST')).toEqual([[`/api/frozen-sets/${SET}/verification/check-again`, { requestKey: expect.any(String), aiConfirmed: true }]]);
    expect(status()).toContain('Round 2 is running');
  });

  it('someone who is not an Author is told who can', async () => {
    routes[VIEW] = [view([failed()], { myRoles: ['VIEWER'], canCheckAgain: false })];
    await open();
    expect(within(section()).getByText('The policies repository could not be read.')).toBeTruthy();
    expect(within(section()).queryByRole('button')).toBeNull();
    expect(within(section()).getByText('An Author on this application can use Check again.')).toBeTruthy();
  });

  it('a round with no answer for 60 minutes says so, offers Check again and stops asking', async () => {
    vi.useFakeTimers();
    routes[VIEW] = [view([round({ timedOut: true })], { canCheckAgain: true })];
    await open();
    expect(status()).toContain('no answer for 60 minutes');
    expect(button('Check again')).toBeTruthy();
    const before = reads();
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
    expect(reads()).toBe(before);
  });
});

describe('a late answer changes nothing', () => {
  it('a read that comes back after a newer one', async () => {
    const slow = deferred<unknown>();
    routes[VIEW] = [slow.promise, view([failed()], { canCheckAgain: true })];
    await open();                                   // StrictMode mounts twice: two reads, the first still out
    expect(status()).toContain('Round 1 failed');
    await act(async () => { slow.resolve(view([round()])); });
    await flush();
    expect(status()).toContain('Round 1 failed');
  });

  it('a read for a page that has been left, and it is not asked again', async () => {
    vi.useFakeTimers();
    routes[VIEW] = [view([round()])];
    await open();
    const slow = deferred<unknown>();
    routes[VIEW] = [slow.promise];
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    routes[`GET /api/frozen-sets/${OTHER}`] = [frozenSet(OTHER)];
    routes[`GET /api/frozen-sets/${OTHER}/verification`] = [view([], { frozenSetId: OTHER })];
    await open(OTHER);
    await act(async () => { slow.resolve(view([failed()], { canCheckAgain: true })); });
    const calls = api.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
    expect(status()).toBe('Verification has not started.');
    expect(api.mock.calls.length).toBe(calls);
  });

  it('a start that answers after the page was left reads nothing more', async () => {
    const slow = deferred<unknown>();
    routes[VIEW] = [view()];
    routes[START] = [slow.promise];
    await open();
    await act(async () => { fireEvent.click(button('Start verification')); });
    expect(button('Starting…').disabled).toBe(true);
    shell.reset();
    const calls = api.mock.calls.length;
    await act(async () => { slow.resolve({ round: round() }); });
    await flush();
    expect(api.mock.calls.length).toBe(calls);
  });
});

describe('when the verification cannot be read', () => {
  it('says so and reads again when asked', async () => {
    routes[VIEW] = [refusal('Qivvera could not be reached.')];
    await open();
    expect(within(section()).getByRole('alert').textContent).toContain('could not be reached');
    routes[VIEW] = [view()];
    await click('Reload verification');
    expect(status()).toBe('Verification has not started.');
    expect(within(section()).getByRole('alert').textContent).toBe('');
  });
});
