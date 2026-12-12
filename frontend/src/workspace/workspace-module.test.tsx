import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeShell, fakeWorkspaceServices } from '../test-utils';
import { createWorkspaceUI, type WorkspaceUI } from './workspace-module';

const shell = fakeShell();
const apps = [{ id: 'a1', name: 'VendorPay' }];
const change = (id: string, over: Record<string, unknown> = {}) => ({ id, title: 'Change ' + id, applicationId: 'a1', sourceRevision: 'abcdef1234567890', obligationCount: 0, ...over });

let S: { session: { email: string; roles: string[] } | null; workspace: unknown };
let ui: WorkspaceUI;

function show(roles: string[], workspace: unknown) {
  S = { session: { email: 'u@example.test', roles }, workspace };
  ui = createWorkspaceUI({ ...fakeWorkspaceServices(), S: S as never, shell, can: role => roles.includes(role) });
  ui.showOverview();
}

beforeEach(() => { shell.mockClear(); });
afterEach(() => shell.reset());

describe('workspace overview', () => {
  it('lets only an Author register an application; new changes start from Applications', () => {
    show(['AUTHOR'], { applications: [], changes: [], activity: [] });
    expect((screen.getByRole('button', { name: '+ Register application' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: '+ New change' })).toBeNull();
    shell.reset();
    show(['VIEWER'], { applications: apps, changes: [], activity: [] });
    expect((screen.getByRole('button', { name: '+ Register application' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('leaves + New change to each application\'s own page, not the Applications list', () => {
    show(['AUTHOR'], { applications: apps, changes: [], activity: [] });
    shell.reset();
    ui.showOverview();
    expect(screen.queryByRole('button', { name: '+ New change' })).toBeNull();
    expect(screen.getByRole('button', { name: '+ Register application' })).toBeTruthy();
  });

  it('keeps the data-action hooks the shell uses to open dialogs', () => {
    show(['AUTHOR'], { applications: apps, changes: [], activity: [] });
    expect(screen.getByRole('button', { name: '+ Register application' }).dataset['action']).toBe('new-application');
    shell.reset();
    ui.showChanges();
    expect(screen.getByRole('button', { name: 'Create a change' }).dataset['action']).toBe('new-change');
  });

  it('labels each change by its stage without implying readiness', () => {
    show(['VIEWER'], { applications: apps, activity: [], changes: [
      change('1', { disposition: 'READY' }), change('2', { assuranceError: { message: 'down' } }),
      change('3', { latestAssessment: { applicability: 'STALE_INPUTS' } }), change('4', { assessmentStatus: 'RUNNING' }), change('5')
    ] });
    shell.reset();
    ui.showChanges();
    const pills = [...document.querySelectorAll('tbody .pill')].map(pill => [pill.textContent, pill.className]);
    expect(pills).toEqual([['Ready', 'pill tone-ready'], ['Assurance unavailable', 'pill tone-gap'], ['Re-check needed', 'pill tone-waiting'], ['Check running', 'pill tone-active'], ['No requirements', 'pill tone-draft']]);
  });

  it('shows the changes waiting for the signed-in roles inside their application cards, and server text only as text', () => {
    const activity = [1, 2, 3, 4, 5].map(n => ({ action: 'CHANGE_CREATED', detail: '<img src=x onerror=alert(1)>', createdAt: '2026-11-2' + n + 'T10:00:00Z', actor: 'a' }));
    const changes = [change('1', { obligationCount: 2, inReviewCount: 2 }), change('2', { disposition: 'READY' }), change('3', { title: '<b>x</b>' })];
    show(['POLICY_AUTHORITY'], { applications: apps, changes, activity });
    // There is no separate list: each waiting change is a notice on its own application's card.
    expect(screen.queryByRole('heading', { name: 'Waiting for you' })).toBeNull();
    const card = screen.getByRole('link', { name: 'VendorPay' }).closest('article')!;
    const waiting = within(card).getByRole('group', { name: 'Waiting for you in VendorPay' });
    expect(within(waiting).getByText('1 change waiting for you')).toBeTruthy();
    expect(within(waiting).getByRole('link', { name: 'Review: Change 1' }).getAttribute('href')).toBe('#/changes/1');
    expect(within(waiting).getAllByRole('link')).toHaveLength(1);
    expect(screen.getByText('1 change is waiting for you, on its application below.')).toBeTruthy();
    expect(document.querySelectorAll('.activity')).toHaveLength(4);
    expect(screen.getAllByText('<img src=x onerror=alert(1)>')).toHaveLength(4);
    expect(document.querySelector('img')).toBeNull();
    shell.reset();
    show(['AUTHOR'], { applications: apps, changes, activity: [] });
    expect(screen.getByRole('link', { name: 'Add requirements: <b>x</b>' }).getAttribute('href')).toBe('#/changes/3');
    expect(document.querySelector('b')).toBeNull();
    shell.reset();
    show(['VIEWER'], { applications: apps, changes, activity: [] });
    expect(screen.queryByRole('group', { name: 'Waiting for you in VendorPay' })).toBeNull();
    expect(screen.getByText('Viewers follow progress here. Nothing needs your action.')).toBeTruthy();
  });

  it('puts each waiting change on its own application, keeps other cards as they are, and shows three at most', () => {
    const two = [...apps, { id: 'a2', name: 'Payroll' }, { id: 'a3', name: 'Ledger' }];
    const changes = [change('1'), change('2', { applicationId: 'a2' }), change('3', { applicationId: 'a2' }), change('4', { applicationId: 'a2' }),
      change('5', { applicationId: 'a2' }), change('6', { applicationId: 'a2' })];
    show(['AUTHOR'], { applications: two, changes, activity: [] });
    const group = (name: string) => screen.queryByRole('group', { name: `Waiting for you in ${name}` });
    expect(within(group('VendorPay')!).getAllByRole('link').map(link => link.getAttribute('href'))).toEqual(['#/changes/1']);
    const payroll = group('Payroll')!;
    expect(within(payroll).getByText('5 changes waiting for you')).toBeTruthy();
    expect(within(payroll).getAllByRole('link').map(link => link.getAttribute('href'))).toEqual(['#/changes/2', '#/changes/3', '#/changes/4', '#/applications/a2']);
    expect(within(payroll).getByRole('link', { name: '2 more on Payroll' })).toBeTruthy();
    expect(group('Ledger')).toBeNull();
    const ledger = screen.getByRole('link', { name: 'Ledger' }).closest('article')!;
    expect(within(ledger).getByText('0 changes')).toBeTruthy();
  });

  it('does not repeat the text of a superseded draft in activity', () => {
    show(['VIEWER'], { applications: apps, changes: [], activity: [{ action: 'OBLIGATION_UPDATED', detail: 'old draft wording', createdAt: '2026-11-20T10:00:00Z', actor: 'a' }] });
    const recent = screen.getByRole('heading', { name: 'Recent activity' }).closest('section')!;
    expect(within(recent).getByText('Previous draft retained in activity record.')).toBeTruthy();
    expect(within(recent).queryByText('old draft wording')).toBeNull();
  });
});

describe('application summary cards and filters', () => {
  const summaryApps = [
    { id: 'a1', name: 'VendorPay', policyAuthorities: 1 }, { id: 'a2', name: 'Payroll', policyAuthorities: 0 },
    { id: 'a4', name: 'Billing', policyAuthorities: 2 }, { id: 'a5', name: 'Refunds', policyAuthorities: 1 },
    { id: 'a3', name: 'Ledger', archived: true, archivedAt: '2026-11-26T09:00:00Z', policyAuthorities: 0 },
  ];
  const summaryChanges = [change('1'), change('2', { disposition: 'READY' }), change('3', { applicationId: 'a3', disposition: 'NOT_READY' }),
    change('4', { applicationId: 'a4', disposition: 'READY' }), change('5', { applicationId: 'a5', disposition: 'NOT_READY' }), change('6', { applicationId: 'a5', disposition: 'READY' })];
  const summary = { total: 5, withChanges: 4, archived: 1, withoutPolicyAuthority: 2 };
  const workspace = (over: Record<string, unknown> = {}) => ({ applications: summaryApps, changes: summaryChanges, activity: [], applicationSummary: summary, ...over });
  const shown = () => [...document.querySelectorAll('.app-card .app-link')].map(link => link.textContent);
  const NAMES = ['Total applications: 5', 'Applications with changes: 4', 'Archived applications: 1', 'Applications without a Policy Authority: 2'];
  const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

  it('replaces the change outcome cards with the four application counts the server sent', () => {
    show(['AUTHOR'], workspace());
    expect(screen.queryByRole('heading', { name: 'Where changes stand' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Application summary' })).toBeTruthy();
    expect(NAMES.map(name => [button(name).getAttribute('aria-pressed'), button(name).disabled])).toEqual(NAMES.map(() => ['false', false]));
    // With no filter, the list is as before: active applications only.
    expect(shown()).toEqual(['VendorPay', 'Payroll', 'Billing', 'Refunds']);
    expect(screen.queryByRole('button', { name: 'Clear filter' })).toBeNull();
  });

  it('filters the applications by the card clicked, marks that card, and clears back to the usual list', () => {
    show(['AUTHOR'], workspace());
    const cases: [string, string[], string][] = [
      [NAMES[2]!, ['Ledger'], 'Showing 1 archived application.'],
      [NAMES[1]!, ['VendorPay', 'Billing', 'Refunds', 'Ledger'], 'Showing 4 applications with changes.'],
      [NAMES[3]!, ['Payroll', 'Ledger'], 'Showing 2 applications without a Policy Authority.'],
      [NAMES[0]!, ['VendorPay', 'Payroll', 'Billing', 'Refunds', 'Ledger'], 'Showing all 5 applications, archived included.'],
    ];
    for (const [name, apps, status] of cases) {
      fireEvent.click(button(name));
      expect(shown()).toEqual(apps);
      expect(NAMES.filter(other => button(other).getAttribute('aria-pressed') === 'true')).toEqual([name]);
      expect(screen.getByRole('status').textContent).toBe(status);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
    expect(shown()).toEqual(['VendorPay', 'Payroll', 'Billing', 'Refunds']);
    expect(NAMES.map(name => button(name).getAttribute('aria-pressed'))).toEqual(['false', 'false', 'false', 'false']);
    // Clicking the selected card again also clears it.
    fireEvent.click(button(NAMES[2]!));
    fireEvent.click(button(NAMES[2]!));
    expect(shown()).toEqual(['VendorPay', 'Payroll', 'Billing', 'Refunds']);
  });

  it('says so when no application matches, and offers to clear', () => {
    show(['AUTHOR'], workspace({ applications: summaryApps.slice(0, 4), applicationSummary: { ...summary, total: 4, archived: 0 } }));
    fireEvent.click(button('Archived applications: 0'));
    expect(shown()).toEqual([]);
    expect(screen.getByText('No application matches this filter.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
    expect(shown()).toHaveLength(4);
  });

  it('cannot count or filter by Policy Authority when roles are not held per application, or without the server\'s counts', () => {
    show(['AUTHOR'], workspace({ applicationSummary: { ...summary, withoutPolicyAuthority: null } }));
    expect(button('Applications without a Policy Authority: not available').disabled).toBe(true);
    expect(button(NAMES[0]!).disabled).toBe(false);
    shell.reset();
    show(['AUTHOR'], workspace({ applicationSummary: undefined }));
    expect(screen.getAllByRole('button', { name: /: not available$/ }).map(b => (b as HTMLButtonElement).disabled)).toEqual([true, true, true, true]);
  });

  it("shows each application's own status on its card, from its changes", () => {
    show(['VIEWER'], workspace());
    fireEvent.click(button(NAMES[0]!));
    const card = (name: string) => within(screen.getByRole('link', { name }).closest('article')!);
    const statuses: [string, string][] = [['VendorPay', 'In progress'], ['Payroll', 'No changes'], ['Billing', 'Ready'], ['Refunds', 'Not ready'], ['Ledger', 'Archived']];
    for (const [name, status] of statuses) expect(card(name).getByText(status, { exact: true })).toBeTruthy();
    // The registration badge is no longer repeated on every card: the status says more.
    expect(screen.queryByText('REGISTERED')).toBeNull();
  });
});

describe('application pages', () => {
  const many = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `p${index + 1}`, name: `App ${index + 1}`, policyAuthorities: index % 2 }));
  const workspace = (apps: unknown[], over: Record<string, unknown> = {}) =>
    ({ applications: apps, changes: [], activity: [], applicationSummary: { total: apps.length, withChanges: 0, archived: 0, withoutPolicyAuthority: 0 }, ...over });
  const shown = () => [...document.querySelectorAll('.app-card .app-link')].map(link => link.textContent);

  it('shows six applications a page, with page controls only past six', () => {
    show(['AUTHOR'], workspace(many(6)));
    expect(shown()).toHaveLength(6);
    expect(screen.queryByRole('navigation', { name: 'Application pages' })).toBeNull();
    shell.reset();
    show(['AUTHOR'], workspace(many(8)));
    expect(shown()).toEqual(['App 1', 'App 2', 'App 3', 'App 4', 'App 5', 'App 6']);
    const pages = screen.getByRole('navigation', { name: 'Application pages' });
    expect(pages.textContent).toContain('Showing 1–6 of 8 applications');
    fireEvent.click(within(pages).getByRole('button', { name: 'Next page' }));
    expect(shown()).toEqual(['App 7', 'App 8']);
    expect(within(pages).getByRole('button', { name: 'Page 2' }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(within(pages).getByRole('button', { name: 'Page 1' }));
    expect(shown()).toHaveLength(6);
  });

  it('pages the filtered list, and starts again at page one when the filter changes', () => {
    show(['AUTHOR'], workspace(many(14), { applicationSummary: { total: 14, withChanges: 0, archived: 0, withoutPolicyAuthority: 7 } }));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(shown()[0]).toBe('App 7');
    fireEvent.click(screen.getByRole('button', { name: 'Applications without a Policy Authority: 7' }));
    expect(shown()).toEqual(['App 1', 'App 3', 'App 5', 'App 7', 'App 9', 'App 11']);
    expect(screen.getByRole('button', { name: 'Page 1' }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(screen.getByRole('button', { name: 'Page 2' }));
    expect(shown()).toEqual(['App 13']);
  });
});
