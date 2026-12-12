import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeShell } from '../test-utils';
import type { Api } from '../shell-contract';
import { createRegistrationUI } from './registration-module';
import { POLL_MS } from './EvaluationPage';

const shell = fakeShell();
const APP = '0b7c2f8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f', CHANGE = '22222222-2222-4222-8222-222222222222', EVAL = '33333333-3333-4333-8333-333333333333';
const H1 = '1'.repeat(40);
const pulls = (roles = ['AUTHOR']) => ({ repository: 'acme/app', llmModel: 'anthropic/claude-sonnet-4.5', myRoles: roles, changes: [{ id: CHANGE, title: 'Bank-account approval' }],
  pulls: [{ number: 6, title: 'Approval', author: 'dev', headRef: 'feature/x', headSha: H1, status: 'NEEDS_EVALUATION', evaluationId: null },
    { number: 7, title: 'Retry', author: 'dev', headRef: 'fix/y', headSha: '2'.repeat(40), status: 'IN_PROGRESS', evaluationId: EVAL }] });
const evaluation = (status = 'QUEUED', final = false) => ({ id: EVAL, applicationId: APP, changeTitle: 'Bank-account approval', repository: 'acme/app', pullNumber: 6,
  prTitle: 'Approval', prUrl: 'https://github.com/acme/app/pull/6', headSha: H1, status, final, llmModel: 'anthropic/claude-sonnet-4.5', requestedBy: 'author@example.test',
  createdAt: '2026-12-06T10:00:00Z', supersededBy: null, myRoles: ['AUTHOR'] });

let api: ReturnType<typeof vi.fn<Api>>;
let routes: Record<string, unknown[]>;
const ui = () => createRegistrationUI({ S: { session: null, workspace: { applications: [{ id: APP, name: 'VendorPay' }] } as never }, api, shell, refresh: vi.fn(async () => {}), toast: vi.fn() });

beforeEach(() => {
  routes = {};
  api = vi.fn<Api>(async (path, options) => {
    const queue = routes[`${options?.method ?? 'GET'} ${path}`];
    if (!queue?.length) throw new Error('unexpected ' + path);
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next instanceof Error) throw next;
    return next;
  });
});
afterEach(() => { shell.reset(); vi.useRealTimers(); });

describe('pull requests page', () => {
  it('shows each status in words and starts an evaluation only after the AI confirmation, for the exact commit', async () => {
    routes[`GET /api/applications/${APP}/pulls`] = [pulls()];
    routes[`POST /api/changes/${CHANGE}/evaluations`] = [{ id: EVAL }];
    location.hash = `#/applications/${APP}/pulls`;
    await ui().showPulls(APP);
    expect(screen.getByText('Needs evaluation')).toBeTruthy();
    expect(screen.getByText('Evaluation in progress')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open' }).getAttribute('href')).toBe(`#/evaluations/${EVAL}`);
    fireEvent.click(screen.getByRole('button', { name: 'Evaluate pull request #6' }));
    expect(screen.getByText(H1)).toBeTruthy();
    const start = screen.getByRole('button', { name: 'Start evaluation' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/anthropic\/claude-sonnet-4\.5/));
    expect(start.disabled).toBe(false);
    await act(async () => { fireEvent.click(start); });
    const [, options] = api.mock.calls.find(([path]) => path.endsWith('/evaluations'))!;
    const data = options!.data as Record<string, unknown>;
    expect([data.pullNumber, data.expectedHeadSha, data.aiConfirmed]).toEqual([6, H1, true]);
    expect(String(data.requestKey)).toMatch(/^[A-Za-z0-9]{8,40}$/);
    expect(location.hash).toBe(`#/evaluations/${EVAL}`);
  });

  it('a Viewer sees the list but cannot evaluate', async () => {
    routes[`GET /api/applications/${APP}/pulls`] = [pulls(['VIEWER'])];
    location.hash = `#/applications/${APP}/pulls`;
    await ui().showPulls(APP);
    expect((screen.getByRole('button', { name: 'Evaluate pull request #6' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('evaluation page', () => {
  it('polls every 2 s while open, adds new events, and stops when the evaluation is final', async () => {
    vi.useFakeTimers();
    routes[`GET /api/evaluations/${EVAL}`] = [evaluation(), evaluation('CANCELLED', true)];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'QUEUED', final: false, events: [{ seq: 1, kind: 'QUEUED', message: 'Evaluation queued for pull request #6 at 1111111.', at: '2026-12-06T10:00:00Z' }] }];
    routes[`GET /api/evaluations/${EVAL}/events?after=1`] = [{ status: 'CANCELLED', final: true, events: [{ seq: 2, kind: 'CANCELLED', message: 'Cancelled by author@example.test.', at: '2026-12-06T10:00:05Z' }] }];
    location.hash = `#/evaluations/${EVAL}`;
    await ui().showEvaluation(EVAL);
    expect(screen.getByText('Queued')).toBeTruthy();
    expect(screen.getByText(H1)).toBeTruthy();
    expect(screen.getByText('Waiting for the agents service to start this evaluation.')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    expect(screen.getByText('Cancelled by author@example.test.')).toBeTruthy();
    expect(screen.getByText('Cancelled')).toBeTruthy();
    const calls = api.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
    expect(api.mock.calls.length).toBe(calls); // final: no more polling
    expect(screen.queryByRole('button', { name: 'Cancel evaluation' })).toBeNull();
  });

  it('leads back to the change it was started for, or to the pull requests list for an older evaluation', async () => {
    routes[`GET /api/evaluations/${EVAL}`] = [{ ...evaluation('COMPLETED', true), changeId: CHANGE }];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'COMPLETED', final: true, events: [] }];
    location.hash = `#/evaluations/${EVAL}`;
    await ui().showEvaluation(EVAL);
    expect(screen.getByRole('link', { name: '← Bank-account approval' }).getAttribute('href')).toBe(`#/changes/${CHANGE}`);
    shell.reset();
    routes[`GET /api/evaluations/${EVAL}`] = [evaluation('COMPLETED', true)];
    await ui().showEvaluation(EVAL);
    expect(screen.getByRole('link', { name: '← Pull requests' }).getAttribute('href')).toBe(`#/applications/${APP}/pulls`);
  });

  it('an Author can cancel; the timeline is a polite live region', async () => {
    routes[`GET /api/evaluations/${EVAL}`] = [evaluation()];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'QUEUED', final: false, events: [] }];
    routes[`POST /api/evaluations/${EVAL}/cancel`] = [evaluation('CANCELLED', true)];
    location.hash = `#/evaluations/${EVAL}`;
    await ui().showEvaluation(EVAL);
    expect(document.querySelector('ol.check-results')!.getAttribute('aria-live')).toBe('polite');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel evaluation' })); });
    expect(screen.getByText('Cancelled')).toBeTruthy();
  });
});

describe('index panel', () => {
  const status = (over: Record<string, unknown> = {}) => ({ agentsConfigured: true, myRoles: ['AUTHOR'], targets: [
    { target: 'CODE_GRAPH', status: 'DONE', startedAt: '2026-12-06T10:00:00Z', finishedAt: '2026-12-06T10:01:00Z', note: 'Base graph at abc1234: 3 files.' },
    { target: 'POLICY_GRAPH', status: 'RUNNING', startedAt: '2026-12-06T10:00:00Z', finishedAt: null },
    { target: 'API_DOCS', status: 'SKIPPED', failureCode: 'API_SPEC_PATH_NOT_SET', note: 'No API description file is configured.' },
    { target: 'JIRA', status: 'FAILED', failureCode: 'UPSTREAM_HTTP_401', note: 'Jira answered 401.' },
    { target: 'XRAY', status: 'NEVER' }], ...over });

  it('shows each source in words and lets an Author ask for a pass', async () => {
    routes[`GET /api/applications/${APP}/pulls`] = [pulls()];
    routes[`GET /api/applications/${APP}/index-status`] = [status()];
    routes[`POST /api/applications/${APP}/index`] = [{ requested: true }];
    location.hash = `#/applications/${APP}/pulls`;
    await act(async () => { await ui().showPulls(APP); });
    const table = screen.getByRole('table', { name: 'Index status by source' });
    for (const words of ['Code graph', 'Indexed', 'Indexing…', 'Skipped', 'Failed', 'Not indexed yet', '(API_SPEC_PATH_NOT_SET)'])
      expect(table.textContent).toContain(words);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Index now' })); });
    expect(api.mock.calls.some(([path, options]) => path.endsWith('/index') && options?.method === 'POST')).toBe(true);
    expect(screen.getByRole('status').textContent).toMatch(/Index requested/);
  });

  it('a Viewer, or a deployment without agents, gets no Index now', async () => {
    routes[`GET /api/applications/${APP}/pulls`] = [pulls(['VIEWER'])];
    routes[`GET /api/applications/${APP}/index-status`] = [status({ myRoles: ['VIEWER'] })];
    location.hash = `#/applications/${APP}/pulls`;
    await act(async () => { await ui().showPulls(APP); });
    expect(screen.queryByRole('button', { name: 'Index now' })).toBeNull();
    shell.reset();
    routes[`GET /api/applications/${APP}/pulls`] = [pulls()];
    routes[`GET /api/applications/${APP}/index-status`] = [status({ agentsConfigured: false })];
    await act(async () => { await ui().showPulls(APP); });
    expect(screen.queryByRole('button', { name: 'Index now' })).toBeNull();
    expect(screen.getByText(/no agents service/)).toBeTruthy();
  });
});

describe('evaluation steps and outcomes', () => {
  it('shows each step in words, explains a failure, and stops polling once nothing changes by itself', async () => {
    vi.useFakeTimers();
    const failed = { ...evaluation('FAILED'), failureCode: 'EXTERNAL_AI_DISABLED', changeId: CHANGE,
      steps: [{ stepKey: 'agent.change_analyst', attempt: 1, status: 'FAILED', failureCode: 'OUTPUT_INVALID', toolCalls: 3 },
        { stepKey: 'agent.change_analyst', attempt: 2, status: 'DONE', toolCalls: 7 }] };
    routes[`GET /api/evaluations/${EVAL}`] = [failed];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'FAILED', final: false, events: [] }];
    location.hash = `#/evaluations/${EVAL}`;
    await ui().showEvaluation(EVAL);
    expect(screen.getByText(/External AI is switched off/)).toBeTruthy();
    const steps = screen.getByRole('table', { name: 'Workflow steps' });
    expect(steps.textContent).toContain('Change Analyst');
    expect(steps.textContent).toContain('(OUTPUT_INVALID)');
    const calls = api.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
    expect(api.mock.calls.length).toBe(calls);
  });

  it('links to the change when obligations await review', async () => {
    routes[`GET /api/evaluations/${EVAL}`] = [{ ...evaluation('AWAITING_REVIEW'), changeId: CHANGE }];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'AWAITING_REVIEW', final: false, events: [] }];
    location.hash = `#/evaluations/${EVAL}`;
    await ui().showEvaluation(EVAL);
    expect(screen.getByRole('link', { name: 'Review the proposed obligations' }).getAttribute('href')).toBe(`#/evaluations/${EVAL}/review`);
  });
});

describe('pull request outcomes', () => {
  it('a failed evaluation can be viewed and evaluated again; one awaiting review is opened, not re-run', async () => {
    const data = pulls();
    routes[`GET /api/applications/${APP}/pulls`] = [{ ...data, changes: [...data.changes, { id: '44444444-4444-4444-8444-444444444444', title: 'Earlier change' }],
      pulls: [{ ...data.pulls[0], status: 'EVALUATION_FAILED', evaluationId: EVAL, changeId: '44444444-4444-4444-8444-444444444444' },
      { ...data.pulls[1], number: 8, status: 'AWAITING_REVIEW', evaluationId: EVAL }] }];
    routes[`GET /api/applications/${APP}/index-status`] = [{ agentsConfigured: true, myRoles: ['AUTHOR'], targets: [] }];
    location.hash = `#/applications/${APP}/pulls`;
    await act(async () => { await ui().showPulls(APP); });
    expect(screen.getByText('Evaluation failed')).toBeTruthy();
    expect(screen.getByText('Awaiting review')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Evaluate again pull request #6' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Evaluate again pull request #6' }));
    expect((screen.getByLabelText('Change this pull request implements') as HTMLSelectElement).value).toBe('44444444-4444-4444-8444-444444444444');
    expect(screen.queryByRole('button', { name: /pull request #8/ })).toBeNull();
    expect(screen.getAllByRole('link', { name: 'View' }).map(a => a.getAttribute('href'))).toEqual([`#/evaluations/${EVAL}`, `#/evaluations/${EVAL}`]);
  });
});
