import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeShell } from '../test-utils';
import type { Api } from '../shell-contract';
import { createRegistrationUI } from './registration-module';

const shell = fakeShell();
const APP = '0b7c2f8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f', CHANGE = '11111111-2222-4333-8444-555555555555';
const preview = { issueKey: 'VP-184', url: 'https://acme.atlassian.net/browse/VP-184', title: 'Supplier bank-account changes need independent approval',
  intent: 'Line one.\nLine two.', changeType: 'FEATURE', components: ['Payments'], acceptanceCriteria: ['The requester cannot approve.'], linkedIssueKeys: ['VP-170'],
  notes: ['The description was longer than 4000 characters and was shortened.'] };

let api: ReturnType<typeof vi.fn<Api>>;
let answers: unknown[];
let refresh: ReturnType<typeof vi.fn<() => Promise<void>>>;

beforeEach(async () => {
  answers = [];
  api = vi.fn<Api>(async () => { const next = answers.shift(); if (next instanceof Error) throw next; return next; });
  refresh = vi.fn(async () => {});
  location.hash = `#/applications/${APP}/capture-change`;
  await createRegistrationUI({ S: { session: null, workspace: { applications: [{ id: APP, name: 'VendorPay' }] } as never }, api, shell, refresh, toast: vi.fn() }).showCapture(APP);
});
afterEach(() => shell.reset());

describe('capture page', () => {
  it('shows two labelled tabs and names the application', () => {
    expect(screen.getByRole('heading', { name: 'Capture new change' })).toBeTruthy();
    expect(screen.getByText(/For VendorPay\./)).toBeTruthy();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map(t => [t.textContent, t.getAttribute('aria-selected')])).toEqual([['From Jira', 'true'], ['Form', 'false']]);
    for (const input of document.querySelectorAll<HTMLInputElement>('main input, main select, main textarea'))
      expect(input.labels?.length ?? 0, input.name).toBeGreaterThan(0);
  });

  it('searches, previews without saving, then creates the change from the preview and opens it', async () => {
    fireEvent.input(screen.getByLabelText('Issue key or words'), { target: { value: 'bank account' } });
    answers.push({ issues: [{ key: 'VP-184', summary: 'Supplier bank-account changes', type: 'Story', status: 'Open' }] });
    await act(async () => { fireEvent.submit(screen.getByRole('button', { name: 'Search Jira' }).closest('form')!); });
    expect(api.mock.calls[0]![0]).toBe(`/api/applications/${APP}/jira/issues?q=bank%20account`);
    answers.push({ previewId: 'p1', expiresAt: new Date(Date.now() + 600000).toISOString(), preview });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview VP-184' })); });
    expect(api.mock.calls[1]).toEqual([`/api/applications/${APP}/changes/jira-preview`, { method: 'POST', data: { issueKey: 'VP-184' } }]);
    expect(screen.getByRole('heading', { name: 'Preview: VP-184' })).toBeTruthy();
    expect(screen.getByText('Preview, not saved')).toBeTruthy();
    expect(screen.getByText(/was longer than 4000 characters/)).toBeTruthy();
    expect(screen.getByText('Open in Jira').getAttribute('rel')).toContain('noopener');
    answers.push({ change: { id: CHANGE } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create change from VP-184' })); });
    expect(api.mock.calls[2]).toEqual([`/api/applications/${APP}/changes`, { method: 'POST', data: { previewId: 'p1' } }]);
    expect(refresh).toHaveBeenCalled();
    expect(location.hash).toBe(`#/changes/${CHANGE}`);
  });

  it('an issue that changed after the preview is reported, and nothing is opened', async () => {
    fireEvent.input(screen.getByLabelText('Issue key or words'), { target: { value: 'VP-184' } });
    answers.push({ issues: [{ key: 'VP-184', summary: 's', type: 'Story', status: 'Open' }] });
    await act(async () => { fireEvent.submit(screen.getByRole('button', { name: 'Search Jira' }).closest('form')!); });
    answers.push({ previewId: 'p1', expiresAt: new Date().toISOString(), preview });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview VP-184' })); });
    answers.push(Object.assign(new Error('VP-184 changed in Jira after the preview. Preview it again.'), { status: 409 }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create change from VP-184' })); });
    expect(screen.getByRole('alert').textContent).toContain('Preview it again');
    expect(location.hash).toBe(`#/applications/${APP}/capture-change`);
  });

  it('the form sends the same fields a Jira import fills', async () => {
    fireEvent.click(screen.getByRole('tab', { name: 'Form' }));
    fireEvent.input(screen.getByLabelText('Title *'), { target: { value: 'Retry scheduled payments once' } });
    fireEvent.input(screen.getByLabelText('Intent: what changes and why'), { target: { value: 'Avoid duplicate payouts.' } });
    fireEvent.change(screen.getByLabelText('Change type *'), { target: { value: 'BUG_FIX' } });
    fireEvent.input(screen.getByLabelText('Components'), { target: { value: 'Payments, Scheduler' } });
    fireEvent.input(screen.getByLabelText('Acceptance criteria'), { target: { value: 'Retried once\n\nNever twice' } });
    fireEvent.input(screen.getByLabelText('Related Jira issues'), { target: { value: 'vp-177, inc-31' } });
    answers.push({ change: { id: CHANGE } });
    await act(async () => { fireEvent.submit(screen.getByRole('button', { name: 'Create change' }).closest('form')!); });
    expect(api.mock.calls[0]).toEqual([`/api/applications/${APP}/changes`, { method: 'POST', data: { form: {
      title: 'Retry scheduled payments once', intent: 'Avoid duplicate payouts.', changeType: 'BUG_FIX', components: ['Payments', 'Scheduler'],
      acceptanceCriteria: ['Retried once', 'Never twice'], linkedIssueKeys: ['VP-177', 'INC-31'] } } }]);
    expect(location.hash).toBe(`#/changes/${CHANGE}`);
  });
});
