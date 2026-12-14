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
  it('shows how the flow works before any search, a skeleton while searching, then the issues with status and age', async () => {
    expect(screen.getByRole('list', { name: 'How it works' })).toBeTruthy();
    fireEvent.input(screen.getByLabelText('Issue key or words'), { target: { value: 'bank' } });
    let release!: (value: unknown) => void;
    api.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await act(async () => { fireEvent.submit(screen.getByRole('button', { name: 'Search Jira' }).closest('form')!); });
    expect(screen.getByRole('button', { name: 'Searching…' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Searching Jira…');
    expect(screen.queryByRole('list', { name: 'How it works' })).toBeNull();
    await act(async () => { release({ issues: [
      { key: 'VP-184', summary: 'Supplier bank-account changes', type: 'Story', status: 'In Progress', updated: new Date(Date.now() - 3 * 86_400_000).toISOString() },
      { key: 'INC-31', summary: 'Duplicate payout', type: 'Incident', status: 'Done', updated: 'not a date' },
    ] }); });
    expect(screen.getByRole('heading', { name: '2 issues for “bank”' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('2 issues found.');
    expect(screen.getByText('In Progress').className).toContain('tone-active');
    expect(screen.getByText('Done').className).toContain('tone-ready');
    expect(screen.getByText('Updated 3 days ago')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Preview INC-31' }).getAttribute('aria-describedby')).toBeTruthy();
  });

  it('says so when nothing matches, and refuses an empty search without calling the server', async () => {
    await act(async () => { fireEvent.submit(screen.getByRole('button', { name: 'Search Jira' }).closest('form')!); });
    expect(api).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('Enter an issue key or words');
    fireEvent.input(screen.getByLabelText('Issue key or words'), { target: { value: 'zzz' } });
    answers.push({ issues: [] });
    await act(async () => { fireEvent.submit(screen.getByRole('button', { name: 'Search Jira' }).closest('form')!); });
    expect(screen.getByRole('heading', { name: 'No issues found' })).toBeTruthy();
    expect(screen.getByText(/Nothing matched “zzz”/)).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('');
  });

  it('clears the search box and keeps focus in it', () => {
    const input = screen.getByLabelText('Issue key or words') as HTMLInputElement;
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
    fireEvent.input(input, { target: { value: 'bank' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
  });

  it('opening a preview moves focus to it and marks the chosen issue; Cancel closes it and returns focus to that issue', async () => {
    fireEvent.input(screen.getByLabelText('Issue key or words'), { target: { value: 'VP-184' } });
    answers.push({ issues: [{ key: 'VP-184', summary: 's', type: 'Story', status: 'Open' }] });
    await act(async () => { fireEvent.submit(screen.getByRole('button', { name: 'Search Jira' }).closest('form')!); });
    answers.push({ previewId: 'p1', expiresAt: new Date(Date.now() + 600000).toISOString(), preview });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview VP-184' })); });
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Preview: VP-184' }));
    expect(screen.getByRole('button', { name: 'Preview VP-184' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Payments')).toBeTruthy();
    expect(screen.getByText('The requester cannot approve.')).toBeTruthy();
    expect(screen.getByText('VP-170')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('heading', { name: 'Preview: VP-184' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Preview VP-184' }));
    expect(api).toHaveBeenCalledTimes(2);
  });

  it('does one request at a time: a second click on another issue while one is being read is ignored', async () => {
    fireEvent.input(screen.getByLabelText('Issue key or words'), { target: { value: 'pay' } });
    answers.push({ issues: [{ key: 'VP-1', summary: 'a', type: 'Story', status: 'Open' }, { key: 'VP-2', summary: 'b', type: 'Bug', status: 'Open' }] });
    await act(async () => { fireEvent.submit(screen.getByRole('button', { name: 'Search Jira' }).closest('form')!); });
    let release!: (value: unknown) => void;
    api.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview VP-1' })); });
    expect(screen.getByRole('status').textContent).toBe('Reading VP-1 from Jira…');
    expect(screen.getByRole('button', { name: 'Preview VP-1' }).getAttribute('aria-busy')).toBe('true');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview VP-2' })); });
    expect(api).toHaveBeenCalledTimes(2);
    await act(async () => { release({ previewId: 'p1', expiresAt: new Date().toISOString(), preview: { ...preview, issueKey: 'VP-1' } }); });
    expect(screen.getByRole('heading', { name: 'Preview: VP-1' })).toBeTruthy();
  });

  it('a failed preview is reported once, in the alert, and keeps the results', async () => {
    fireEvent.input(screen.getByLabelText('Issue key or words'), { target: { value: 'VP-9' } });
    answers.push({ issues: [{ key: 'VP-9', summary: 's', type: 'Story', status: 'Open' }] });
    await act(async () => { fireEvent.submit(screen.getByRole('button', { name: 'Search Jira' }).closest('form')!); });
    answers.push(Object.assign(new Error('Jira has no issue VP-9, or the saved account cannot see it.'), { status: 404 }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview VP-9' })); });
    expect(screen.getByRole('alert').textContent).toContain('Jira has no issue VP-9');
    expect(screen.getByRole('button', { name: 'Preview VP-9' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /^Preview: / })).toBeNull();
  });

  it('the tabs follow the keyboard pattern: arrows and Home/End move between them, only the selected tab is in the Tab order', () => {
    const [jira, form] = screen.getAllByRole('tab') as HTMLButtonElement[];
    expect([jira!.tabIndex, form!.tabIndex]).toEqual([0, -1]);
    fireEvent.keyDown(jira!, { key: 'ArrowRight' });
    expect(form!.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(form);
    expect([jira!.tabIndex, form!.tabIndex]).toEqual([-1, 0]);
    fireEvent.keyDown(form!, { key: 'Home' });
    expect(jira!.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(jira!, { key: 'End' });
    expect(form!.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(form!, { key: 'ArrowLeft' });
    expect(jira!.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel', { name: 'From Jira' })).toBeTruthy();
  });

  it('counts the form characters, and a second submit while creating is ignored', async () => {
    fireEvent.click(screen.getByRole('tab', { name: 'Form' }));
    expect(screen.getByText('0 / 160')).toBeTruthy();
    fireEvent.input(screen.getByLabelText('Title *'), { target: { value: 'Retry' } });
    expect(screen.getByText('5 / 160')).toBeTruthy();
    expect(screen.getByText('0 / 4000')).toBeTruthy();
    let release!: (value: unknown) => void;
    api.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const formElement = screen.getByRole('button', { name: 'Create change' }).closest('form')!;
    await act(async () => { fireEvent.submit(formElement); });
    await act(async () => { fireEvent.submit(formElement); });
    expect(api).toHaveBeenCalledTimes(1);
    await act(async () => { release({ change: { id: CHANGE } }); });
    expect(location.hash).toBe(`#/changes/${CHANGE}`);
  });
  it('Cancel does nothing while the change is being created, so a cancelled-looking preview cannot still create it', async () => {
    fireEvent.input(screen.getByLabelText('Issue key or words'), { target: { value: 'VP-184' } });
    answers.push({ issues: [{ key: 'VP-184', summary: 's', type: 'Story', status: 'Open' }] });
    await act(async () => { fireEvent.submit(screen.getByRole('button', { name: 'Search Jira' }).closest('form')!); });
    answers.push({ previewId: 'p1', expiresAt: new Date(Date.now() + 600000).toISOString(), preview });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview VP-184' })); });
    let release!: (value: unknown) => void;
    api.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create change from VP-184' })); });
    expect(screen.getByRole('button', { name: 'Creating…' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('heading', { name: 'Preview: VP-184' })).toBeTruthy();
    await act(async () => { release({ change: { id: CHANGE } }); });
    expect(location.hash).toBe(`#/changes/${CHANGE}`);
  });
});
