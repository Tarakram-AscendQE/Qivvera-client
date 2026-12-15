/**
 * Restart evaluation on the change page (dynamic flow): when this change's evaluation of its pull request was cancelled,
 * failed or interrupted at the pull request's current commit, the hero offers Restart evaluation instead of Open pull
 * request. Restart sends the existing evaluation request (POST /api/changes/:id/evaluations) with the consent the same
 * person recorded for the same model, and opens the new evaluation. Anything else keeps the consent page.
 */
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '../shell-contract';
import { fakeShell, fakeWorkspaceServices } from '../test-utils';
import { createWorkspaceUI } from '../workspace/workspace-module';

const shell = fakeShell();
const SHA7 = 'ae50debcd01bcc47fc137855cbc21b0e72107f1e';
const MODEL = 'openai/gpt-6-luna';
const workspace = { applications: [{ id: 'a1', name: 'VendorPay' }], changes: [], activity: [], capabilities: { prAssurance: true, obligationWorkflow: true } };
const change = { id: 'chg-1', title: '[VP-184] Supplier bank-account change', applicationId: 'a1', isCurrentRevision: true, currentRevisionId: 'r2', sourceRevision: null,
  revision: { id: 'r2', number: 2, sourceRevision: SHA7 }, revisions: [{ id: 'r1', number: 1 }, { id: 'r2', number: 2, sourceRevision: SHA7 }], obligations: [] };
type Stopped = { evaluationId: string; status: string; changeId: string; llmModel: string; consentedByMe: boolean; published: boolean };
const cancelled: Stopped = { evaluationId: 'ev-old', status: 'CANCELLED', changeId: 'chg-1', llmModel: MODEL, consentedByMe: true, published: false };
const pull = (status: string, evaluationId: string | null, stopped?: Stopped) => ({ number: 7, title: 'VP-184: requester can no longer approve their own bank change',
  author: 'Tarakram-AscendQE', headRef: 'feature/VP-184-v2-partial-fix', headSha: SHA7, status, evaluationId, changeId: 'chg-1', ...(stopped ? { stopped } : {}) });

let api: ReturnType<typeof vi.fn<Api>>;
beforeEach(() => { api = vi.fn<Api>(async () => ({ id: 'ev-new' })); location.hash = '#/changes/chg-1'; });
afterEach(() => { cleanup(); shell.reset(); });

function show(row: ReturnType<typeof pull>, { roles = ['AUTHOR'], llmModel = MODEL }: { roles?: string[]; llmModel?: string } = {}) {
  const dynamic = { repository: 'prcheck-live/vendorpay-app', llmModel, myRoles: roles, changes: [], pulls: [row] };
  const S = { session: { email: 'author@example.test', roles, reviewMode: 'independent' }, tab: 'obligations', runs: [], assuranceContext: null, assuranceError: null, sources: [],
    sourceError: null, workspace, change, pulls: { scenario: null, dynamic, loading: false, error: null, importing: null, errors: {} } };
  createWorkspaceUI({ ...fakeWorkspaceServices(), api, S: S as never, shell, can: role => roles.includes(role) }).showChange(false);
}
const hero = () => document.querySelector<HTMLElement>('.cp-hero')!;
const restart = () => within(hero()).getByRole('button', { name: 'Restart evaluation' });

describe('Restart evaluation on the change page', () => {
  it('a cancelled evaluation offers Restart evaluation instead of Open pull request, with no consent step', () => {
    show(pull('NEEDS_EVALUATION', null, cancelled));
    const box = hero();
    expect(within(box).getByText('Evaluation cancelled')).toBeTruthy();
    expect(restart()).toBeTruthy();
    expect(within(box).queryByRole('link', { name: 'Open pull request' })).toBeNull();
    expect(within(box).queryByRole('checkbox')).toBeNull();
    expect(box.textContent).toContain(`Restarts at commit ae50deb with the AI-processing consent you gave for ${MODEL}.`);
    expect(within(box).getByRole('link', { name: 'View the cancelled evaluation' }).getAttribute('href')).toBe('#/evaluations/ev-old');
  });

  it('Restart sends the existing evaluation request for the same pull request and commit, then opens the new evaluation', async () => {
    show(pull('NEEDS_EVALUATION', null, cancelled));
    await act(async () => { fireEvent.click(restart()); });
    expect(api).toHaveBeenCalledTimes(1);
    const [path, request] = api.mock.calls[0]!;
    expect(path).toBe('/api/changes/chg-1/evaluations');
    expect(request).toMatchObject({ method: 'POST', data: { pullNumber: 7, expectedHeadSha: SHA7, aiConfirmed: true } });
    expect((request as { data: { requestKey: string } }).data.requestKey).toMatch(/^[A-Za-z0-9]{8,40}$/);
    expect(location.hash).toBe('#/evaluations/ev-new');
  });

  it('a failed or interrupted evaluation is restarted the same way', () => {
    for (const status of ['FAILED', 'INTERRUPTED']) {
      show(pull('EVALUATION_FAILED', 'ev-old', { ...cancelled, status }));
      expect(restart()).toBeTruthy();
      expect(within(hero()).getByRole('link', { name: `View the ${status === 'FAILED' ? 'failed' : 'interrupted'} evaluation` }).getAttribute('href')).toBe('#/evaluations/ev-old');
      expect(within(hero()).queryByRole('link', { name: 'Open pull request' })).toBeNull();
      cleanup(); shell.reset();
    }
  });

  it('keeps the consent page when the consent cannot be reused or a restart would add a second set of requirements', () => {
    const cases: Array<[ReturnType<typeof pull>, { roles?: string[]; llmModel?: string }]> = [
      [pull('NEEDS_EVALUATION', null, { ...cancelled, consentedByMe: false }), {}],    // another Author confirmed it
      [pull('NEEDS_EVALUATION', null, cancelled), { llmModel: 'openai/gpt-7' }],     // the application's model changed since
      [pull('NEEDS_EVALUATION', null, { ...cancelled, published: true }), {}],      // its requirements were already published
      [pull('NEEDS_EVALUATION', null, cancelled), { roles: ['VIEWER'] }],            // only Authors evaluate
      [pull('NEEDS_EVALUATION', null), {}],                                         // never evaluated
    ];
    for (const [row, options] of cases) {
      show(row, options);
      expect(within(hero()).queryByRole('button', { name: 'Restart evaluation' })).toBeNull();
      expect(within(hero()).getByRole('link', { name: 'Open pull request' }).getAttribute('href')).toBe('#/changes/chg-1/pulls/7');
      cleanup(); shell.reset();
    }
  });

  it('a running or completed evaluation is opened, never restarted', () => {
    for (const status of ['IN_PROGRESS', 'AWAITING_REVIEW', 'OBLIGATIONS_FROZEN']) {
      show(pull(status, 'ev-live'));
      expect(within(hero()).queryByRole('button', { name: 'Restart evaluation' })).toBeNull();
      expect(within(hero()).getByRole('link', { name: 'Open evaluation' }).getAttribute('href')).toBe('#/evaluations/ev-live');
      cleanup(); shell.reset();
    }
  });

  it('a refused restart is shown in the hero and the page stays; the next click is a new request', async () => {
    api = vi.fn<Api>(async () => { throw Object.assign(new Error('Pull request #7 moved to 1234567 after the page loaded. Reload and evaluate the new commit.'), { status: 409, code: 'PR_HEAD_CHANGED' }); });
    show(pull('NEEDS_EVALUATION', null, cancelled));
    await act(async () => { fireEvent.click(restart()); });
    expect(within(hero()).getByRole('alert').textContent).toBe('Pull request #7 moved to 1234567 after the page loaded. Reload and evaluate the new commit.');
    expect(location.hash).toBe('#/changes/chg-1');
    await act(async () => { fireEvent.click(restart()); });
    const keys = api.mock.calls.map(([, request]) => (request as { data: { requestKey: string } }).data.requestKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('a lost answer keeps the same request key, so clicking again cannot start a second evaluation', async () => {
    api = vi.fn<Api>(async () => { throw new Error('The connection was lost. The evaluation may have started: reload to check.'); });
    show(pull('NEEDS_EVALUATION', null, cancelled));
    await act(async () => { fireEvent.click(restart()); });
    await act(async () => { fireEvent.click(restart()); });
    const keys = api.mock.calls.map(([, request]) => (request as { data: { requestKey: string } }).data.requestKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(screen.getByRole('alert').textContent).toContain('The connection was lost.');
  });
});
