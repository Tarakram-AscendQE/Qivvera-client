/** The pull request opened from a change: its dynamic flow for that change (evaluate → review → freeze), P-33/P-34 screens. */
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeShell } from '../test-utils';
import type { Api } from '../shell-contract';
import { createRegistrationUI } from './registration-module';

const shell = fakeShell();
const APP = '0b7c2f8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f', CHANGE = '22222222-2222-4222-8222-222222222222', OTHER = '44444444-4444-4444-8444-444444444444';
const EVAL = '33333333-3333-4333-8333-333333333333', SET = '55555555-5555-4555-8555-555555555555';
const H1 = '1'.repeat(40);
const change = { id: CHANGE, title: 'Bank-account approval', applicationId: APP };
const row = (over: Record<string, unknown> = {}) => ({ number: 6, title: 'Approval', author: 'dev', headRef: 'feature/x', headSha: H1, status: 'NEEDS_EVALUATION', evaluationId: null, ...over });
const pulls = (over: Record<string, unknown> = {}, roles = ['AUTHOR']) => ({ repository: 'acme/app', llmModel: 'anthropic/claude-sonnet-4.5', myRoles: roles,
  changes: [{ id: CHANGE, title: 'Bank-account approval' }, { id: OTHER, title: 'Payment holds' }], pulls: [row(over)] });
const evaluation = (status: string, over: Record<string, unknown> = {}) => ({ id: EVAL, applicationId: APP, changeId: CHANGE, changeTitle: 'Bank-account approval',
  repository: 'acme/app', pullNumber: 6, prTitle: 'Approval', prUrl: 'https://github.com/acme/app/pull/6', headSha: H1, status, final: false,
  llmModel: 'anthropic/claude-sonnet-4.5', requestedBy: 'author@example.test', createdAt: '2026-12-06T10:00:00Z', supersededBy: null, myRoles: ['AUTHOR'], ...over });

let api: ReturnType<typeof vi.fn<Api>>;
let routes: Record<string, unknown[]>;
const ui = () => createRegistrationUI({ S: { session: null, workspace: { applications: [{ id: APP, name: 'VendorPay' }] } as never }, api, shell, refresh: vi.fn(async () => {}), toast: vi.fn() });
async function open(): Promise<void> {
  location.hash = `#/changes/${CHANGE}/pulls/6`;
  await ui().showChangePull(change, 6);
}
const steps = () => within(screen.getByRole('navigation', { name: 'Dynamic flow for this pull request' })).getAllByRole('listitem')
  .map(item => [item.className.replace('flow-step ', ''), item.textContent]);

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
afterEach(() => { shell.reset(); });

describe('pull request opened from a change (dynamic flow)', () => {
  it('starts the evaluation for this change at the live head commit, only after the AI confirmation', async () => {
    routes[`GET /api/applications/${APP}/pulls`] = [pulls()];
    routes[`POST /api/changes/${CHANGE}/evaluations`] = [{ id: EVAL }];
    await open();
    expect(screen.getByRole('heading', { name: 'Approval' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to Bank-account approval' }).getAttribute('href')).toBe(`#/changes/${CHANGE}`);
    expect(steps()).toEqual([['flow-now', '1EvaluateNot started'], ['flow-todo', '2Review obligationsAfter the evaluation'], ['flow-todo', '3Freeze obligation setAfter the review']]);
    expect(screen.getByTitle(H1).textContent).toBe(H1.slice(0, 7)); // short in the sentence, the full commit on hover
    const start = screen.getByRole('button', { name: 'Start evaluation' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/anthropic\/claude-sonnet-4\.5/));
    await act(async () => { fireEvent.click(start); });
    const calls = api.mock.calls.filter(([, options]) => options?.method === 'POST');
    expect(calls.map(([path]) => path)).toEqual([`/api/changes/${CHANGE}/evaluations`]);
    const data = calls[0]![1]!.data as Record<string, unknown>;
    expect([data.pullNumber, data.expectedHeadSha, data.aiConfirmed]).toEqual([6, H1, true]);
    expect(location.hash).toBe(`#/evaluations/${EVAL}`);
  });

  it('shows a refused start without leaving the page, and the next click is a new request', async () => {
    routes[`GET /api/applications/${APP}/pulls`] = [pulls()];
    routes[`POST /api/changes/${CHANGE}/evaluations`] = [Object.assign(new Error('The pull request has new commits. Open it again.'), { status: 409 }), { id: EVAL }];
    await open();
    fireEvent.click(screen.getByLabelText(/anthropic\/claude-sonnet-4\.5/));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start evaluation' })); });
    expect(screen.getByRole('alert').textContent).toBe('The pull request has new commits. Open it again.');
    expect(location.hash).toBe(`#/changes/${CHANGE}/pulls/6`);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start evaluation' })); });
    const keys = api.mock.calls.filter(([, options]) => options?.method === 'POST').map(([, options]) => (options!.data as { requestKey: string }).requestKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('when the change has moved on past this commit, offers a new change for the pull request and continues on it', async () => {
    const NEW = '66666666-6666-4666-8666-666666666666';
    routes[`GET /api/applications/${APP}/pulls`] = [pulls()];
    routes[`POST /api/changes/${CHANGE}/evaluations`] = [Object.assign(new Error('Commit 1111111 belongs to revision 2 of this change, but the change has moved on to revision 3.'), { status: 409, code: 'REVISION_CONFLICT' })];
    routes[`POST /api/applications/${APP}/changes`] = [{ change: { id: NEW } }];
    await open();
    expect(screen.queryByText('New change for pull request #6')).toBeNull();
    fireEvent.click(screen.getByLabelText(/anthropic\/claude-sonnet-4\.5/));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start evaluation' })); });
    expect(screen.getByText('New change for pull request #6')).toBeTruthy();
    expect((screen.getByLabelText('Title *') as HTMLInputElement).value).toBe('Approval');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create change and continue' })); });
    const create = api.mock.calls.find(([path]) => path === `/api/applications/${APP}/changes`)![1]!.data as { form: Record<string, unknown> };
    expect(create.form).toMatchObject({ title: 'Approval', changeType: 'FEATURE', intent: 'Changes in pull request #6.' });
    expect(location.hash).toBe(`#/changes/${NEW}/pulls/6`);
  });

  it('links each later step to its screen: the running evaluation, the review, the frozen set', async () => {
    routes[`GET /api/applications/${APP}/pulls`] = [pulls({ status: 'IN_PROGRESS', evaluationId: EVAL, changeId: CHANGE })];
    routes[`GET /api/evaluations/${EVAL}`] = [evaluation('RUNNING')];
    await open();
    expect(screen.getByRole('link', { name: 'Follow the evaluation' }).getAttribute('href')).toBe(`#/evaluations/${EVAL}`);
    expect(screen.queryByRole('button', { name: 'Start evaluation' })).toBeNull();
    shell.reset();

    routes[`GET /api/applications/${APP}/pulls`] = [pulls({ status: 'AWAITING_REVIEW', evaluationId: EVAL, changeId: CHANGE, evaluatedSha: H1 })];
    routes[`GET /api/evaluations/${EVAL}`] = [evaluation('AWAITING_REVIEW')];
    await open();
    // The main action and the step both lead to the review.
    expect(screen.getAllByRole('link', { name: 'Review obligations' }).map(link => link.getAttribute('href'))).toEqual([`#/evaluations/${EVAL}/review`, `#/evaluations/${EVAL}/review`]);
    expect(steps().map(([state]) => state)).toEqual(['flow-done', 'flow-now', 'flow-todo']);
    shell.reset();

    routes[`GET /api/applications/${APP}/pulls`] = [pulls({ status: 'OBLIGATIONS_FROZEN', evaluationId: EVAL, changeId: CHANGE, evaluatedSha: H1 })];
    routes[`GET /api/evaluations/${EVAL}`] = [evaluation('FROZEN', { frozenSetId: SET })];
    await open();
    expect(screen.getByRole('link', { name: 'Open the frozen obligation set' }).getAttribute('href')).toBe(`#/frozen-sets/${SET}`);
    expect(steps().map(([state]) => state)).toEqual(['flow-done', 'flow-done', 'flow-done']);
  });

  it('offers Evaluate again after a failure or new commits', async () => {
    for (const status of ['EVALUATION_FAILED', 'NEW_COMMITS']) {
      routes[`GET /api/applications/${APP}/pulls`] = [pulls({ status, evaluationId: EVAL, changeId: CHANGE, evaluatedSha: '9'.repeat(40) })];
      routes[`GET /api/evaluations/${EVAL}`] = [evaluation(status === 'NEW_COMMITS' ? 'FROZEN' : 'FAILED')];
      await open();
      expect(screen.getByRole('heading', { name: 'Evaluate again' })).toBeTruthy();
      expect(screen.getByRole('link', { name: 'Open the evaluation' }).getAttribute('href')).toBe(`#/evaluations/${EVAL}`);
      shell.reset();
    }
  });

  it('does not count an evaluation made for another change as progress for this one', async () => {
    routes[`GET /api/applications/${APP}/pulls`] = [pulls({ status: 'OBLIGATIONS_FROZEN', evaluationId: EVAL, changeId: OTHER })];
    routes[`GET /api/evaluations/${EVAL}`] = [evaluation('FROZEN', { changeId: OTHER, frozenSetId: SET })];
    await open();
    expect(screen.getByText('Payment holds')).toBeTruthy();
    expect(steps().map(([state]) => state)).toEqual(['flow-now', 'flow-todo', 'flow-todo']);
    expect(screen.getByRole('button', { name: 'Start evaluation' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Open the frozen obligation set' })).toBeNull();
  });

  it('a Viewer sees the flow but cannot start it; a pull request that is not open cannot be evaluated', async () => {
    routes[`GET /api/applications/${APP}/pulls`] = [pulls({}, ['VIEWER'])];
    await open();
    expect(screen.queryByRole('button', { name: 'Start evaluation' })).toBeNull();
    expect(screen.getByText('An Author starts the evaluation.')).toBeTruthy();
    shell.reset();
    routes[`GET /api/applications/${APP}/pulls`] = [{ ...pulls(), pulls: [] }];
    await open();
    expect(screen.getByText('Not open on GitHub.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start evaluation' })).toBeNull();
  });
});
