/**
 * Choosing a change's pull request and starting its evaluation without leaving the change page (dynamic flow): Select
 * keeps the page, the "Pull request for this change" hero shows the chosen pull request with the existing consent
 * checkbox and Start evaluation (registration/ChangePullPage.tsx EvaluatePanel), and starting runs the existing
 * evaluation request for this change, then opens the evaluation as before.
 */
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '../shell-contract';
import { fakeShell, fakeWorkspaceServices } from '../test-utils';
import { createWorkspaceUI } from '../workspace/workspace-module';

const shell = fakeShell();
const OTHER = 'chg-2';
const SHA7 = '7'.repeat(40);
const workspace = { applications: [{ id: 'a1', name: 'VendorPay' }], changes: [], activity: [], capabilities: { prAssurance: true, obligationWorkflow: true } };
const change = { id: 'chg-1', title: '[VP-184] Supplier bank-account change', applicationId: 'a1', isCurrentRevision: true, currentRevisionId: 'r1', sourceRevision: null,
  revision: { id: 'r1', number: 1 }, revisions: [{ id: 'r1', number: 1 }], obligations: [] };
const dynamic = (roles = ['AUTHOR']) => ({ repository: 'prcheck-live/vendorpay-app', llmModel: 'openai/gpt-6-luna', myRoles: roles, changes: [{ id: OTHER, title: 'Payment holds' }],
  pulls: [
    { number: 6, title: 'bank-change request', author: 'dev', headRef: 'feature/6', headSha: '6'.repeat(40), status: 'AWAITING_REVIEW', evaluationId: 'e6', changeId: OTHER },
    { number: 7, title: 'requester can no longer approve their own bank change', author: 'Tarakram-AscendQE', headRef: 'feature/VP-184-v2-partial-fix', headSha: SHA7, status: 'NEEDS_EVALUATION', evaluationId: null },
  ] });

let api: ReturnType<typeof vi.fn<Api>>;
beforeEach(() => { api = vi.fn<Api>(async () => ({ id: 'ev-new' })); location.hash = '#/changes/chg-1'; });
afterEach(() => { cleanup(); shell.reset(); });

function show(state: Record<string, unknown>, roles = ['AUTHOR']) {
  const S = { session: { email: 'me@example.test', roles, reviewMode: 'independent' }, tab: 'pulls', runs: [], assuranceContext: null, assuranceError: null, sources: [],
    sourceError: null, workspace, change, pulls: { scenario: null, dynamic: dynamic(roles), loading: false, error: null, importing: null, errors: {} }, ...state };
  createWorkspaceUI({ ...fakeWorkspaceServices(), api, S: S as never, shell, can: role => roles.includes(role) }).showChange(false);
}
const hero = () => document.querySelector<HTMLElement>('.cp-hero')!;

describe('choosing the pull request on the change page', () => {
  it('Select stays on this page: it is a button for this pull request, not a link to the separate pull request page', () => {
    show({});
    const select = screen.getByRole('button', { name: 'Select pull request #7' });
    expect([select.dataset['action'], select.dataset['number']]).toEqual(['select-pull', '7']);
    expect(screen.queryByRole('link', { name: 'Select pull request #7' })).toBeNull();
    // Nothing chosen yet: no consent and no Start evaluation.
    expect(within(hero()).queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Start evaluation' })).toBeNull();
  });

  it('shows the chosen pull request in the hero, then the consent checkbox and Start evaluation, disabled until consent', () => {
    show({ selectedPull: 7 });
    const box = hero();
    expect(box.textContent).toContain('#7');
    expect(box.textContent).toContain('requester can no longer approve their own bank change');
    expect(box.textContent).toContain('feature/VP-184-v2-partial-fix');
    expect(box.textContent).not.toContain('No pull request is tied to this change yet.');
    // The commit is named once, short, in the sentence about it; the full id is on hover, not a block of its own.
    const commit = within(box).getByText(SHA7.slice(0, 7), { selector: 'p code' });
    expect([commit.closest('p')!.textContent!.startsWith(`Qivvera evaluates exactly commit ${SHA7.slice(0, 7)}. `), commit.getAttribute('title')]).toEqual([true, SHA7]);
    expect([box.textContent!.includes(SHA7), within(box).queryByText('Commit evaluated')]).toEqual([false, null]);
    const consent = within(box).getByRole('checkbox', { name: /Send this change's code info, Jira, Xray and policy text to openai\/gpt-6-luna \(the application's OpenRouter key\) to propose obligations\./ });
    const start = within(box).getByRole('button', { name: 'Start evaluation' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.click(consent);
    expect(start.disabled).toBe(false);
    // The list marks the choice, and the choice can be changed.
    expect(screen.getByRole('button', { name: 'Select pull request #7' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(box).getByRole('button', { name: 'Choose another pull request' }).dataset['action']).toBe('clear-pull');
  });

  it('Start evaluation runs the existing evaluation request for this change and opens the evaluation', async () => {
    show({ selectedPull: 7 });
    fireEvent.click(within(hero()).getByRole('checkbox'));
    await act(async () => { fireEvent.click(within(hero()).getByRole('button', { name: 'Start evaluation' })); });
    expect(api).toHaveBeenCalledTimes(1);
    const [path, request] = api.mock.calls[0]!;
    expect(path).toBe('/api/changes/chg-1/evaluations');
    expect(request).toMatchObject({ method: 'POST', data: { pullNumber: 7, expectedHeadSha: SHA7, aiConfirmed: true } });
    expect(typeof (request as { data: { requestKey: unknown } }).data.requestKey).toBe('string');
    expect(location.hash).toBe('#/evaluations/ev-new');
  });

  it('shows a refused start in the hero and stays on the page', async () => {
    api = vi.fn<Api>(async () => { throw Object.assign(new Error('Pull request #7 moved to abc1234 after the page loaded.'), { status: 409, code: 'PR_HEAD_CHANGED' }); });
    show({ selectedPull: 7 });
    fireEvent.click(within(hero()).getByRole('checkbox'));
    await act(async () => { fireEvent.click(within(hero()).getByRole('button', { name: 'Start evaluation' })); });
    expect(within(hero()).getByRole('alert').textContent).toBe('Pull request #7 moved to abc1234 after the page loaded.');
    expect(location.hash).toBe('#/changes/chg-1');
  });

  it('ignores a choice that is not selectable: in use by another change, or no longer open', () => {
    for (const selectedPull of [6, 99]) {
      show({ selectedPull });
      expect(hero().textContent).toContain('No pull request is tied to this change yet.');
      expect(within(hero()).queryByRole('button', { name: 'Start evaluation' })).toBeNull();
      cleanup(); shell.reset();
    }
  });
});
