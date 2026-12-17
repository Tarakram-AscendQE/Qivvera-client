import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeShell, fakeWorkspaceServices } from '../test-utils';
import { createWorkspaceUI, type WorkspaceUI } from './workspace-module';

const shell = fakeShell();
const apps = [{ id: 'a1', name: 'VendorPay' }];
const change = (id: string, over: Record<string, unknown> = {}) => ({ id, title: 'Change ' + id, applicationId: 'a1', sourceRevision: 'abcdef1234567890', obligationCount: 0, ...over });

/** The hero's one-line summary, read as a whole (its counts are bold). */
const lead = () => document.querySelector('.home-hero .sub')?.textContent;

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
    expect((screen.getByRole('button', { name: 'Register application' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: '+ Register change request' })).toBeNull();
    shell.reset();
    show(['VIEWER'], { applications: apps, changes: [], activity: [] });
    expect((screen.getByRole('button', { name: 'Register application' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('leaves + Register change request to each application\'s own page, not the Applications list', () => {
    show(['AUTHOR'], { applications: apps, changes: [], activity: [] });
    shell.reset();
    ui.showOverview();
    expect(screen.queryByRole('button', { name: '+ Register change request' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Register application' })).toBeTruthy();
  });

  it('keeps the data-action hooks the shell uses to open dialogs', () => {
    show(['AUTHOR'], { applications: apps, changes: [], activity: [] });
    expect(screen.getByRole('button', { name: 'Register application' }).dataset['action']).toBe('new-application');
  });

  it('starts no change from the Changes page: no button, and an empty list points to the Workspace', () => {
    show(['AUTHOR'], { applications: apps, changes: [], activity: [] });
    shell.reset();
    ui.showChanges();
    expect(screen.queryByRole('button', { name: /new change|create a change/i })).toBeNull();
    expect(document.querySelector('[data-action="new-change"]')).toBeNull();
    expect(screen.getByRole('link', { name: 'Workspace' }).getAttribute('href')).toBe('#/overview');
  });

  it('labels each change by its stage without implying readiness', () => {
    show(['VIEWER'], { applications: apps, activity: [], changes: [
      change('1', { disposition: 'READY' }), change('2', { assuranceError: { message: 'down' } }),
      change('3', { latestAssessment: { applicability: 'STALE_INPUTS' } }), change('4', { assessmentStatus: 'RUNNING' }), change('5')
    ] });
    shell.reset();
    ui.showChanges();
    const pills = within(screen.getByRole('region', { name: /^VendorPay/ })).getAllByRole('listitem').filter(item => item.classList.contains('ac-row'))
      .map(item => item.querySelector('.pill')!).map(pill => [pill.textContent, pill.className]);
    expect(pills).toEqual([['Ready', 'pill tone-ready'], ['Assurance unavailable', 'pill tone-gap'], ['Re-check needed', 'pill tone-waiting'], ['Check running', 'pill tone-active'], ['No requirements', 'pill tone-draft']]);
  });

  it('shows one active-change count on each application card, without listing the changes, and server text only as text', () => {
    const activity = [1, 2, 3, 4, 5].map(n => ({ action: 'CHANGE_CREATED', detail: '<img src=x onerror=alert(1)>', createdAt: '2026-11-2' + n + 'T10:00:00Z', actor: 'a' }));
    const changes = [change('1', { obligationCount: 2, inReviewCount: 2 }), change('2', { disposition: 'READY' }), change('3', { title: '<b>x</b>' })];
    show(['POLICY_AUTHORITY'], { applications: apps, changes, activity });
    expect(screen.queryByRole('heading', { name: 'Waiting for you' })).toBeNull();
    const card = screen.getByRole('link', { name: 'VendorPay' }).closest('article')!;
    // Changes 1 and 3 are still open; change 2 is Ready, so it is no longer active.
    expect(within(card).getByText('You have 2 active changes awaiting attention.')).toBeTruthy();
    // No change titles, statuses or action links on the card: only the application's own link.
    expect(within(card).queryByText('Change 1')).toBeNull();
    expect(within(card).queryByText('Waiting for review')).toBeNull();
    expect(within(card).getAllByRole('link').map(link => link.getAttribute('href'))).toEqual(['#/applications/a1']);
    expect(lead()).toBe('1 change is waiting for you across 1 application.');
    const recent = screen.getByRole('heading', { name: 'Recent activity' }).closest('section')!;
    expect(within(recent).getAllByRole('listitem')).toHaveLength(4);
    expect(screen.getAllByText('<img src=x onerror=alert(1)>')).toHaveLength(4);
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('b')).toBeNull();
    shell.reset();
    // The count is about the application, not the signed-in role: a Viewer sees it too.
    show(['VIEWER'], { applications: apps, changes, activity: [] });
    expect(screen.getByText('You have 2 active changes awaiting attention.')).toBeTruthy();
    expect(screen.getByText('Viewers follow progress here. Nothing needs your action.')).toBeTruthy();
  });

  it('counts each application from its own changes: none, one and several', () => {
    const three = [...apps, { id: 'a2', name: 'Payroll' }, { id: 'a3', name: 'Ledger' }, { id: 'a4', name: 'Billing' }];
    const changes = [change('1'), change('2', { applicationId: 'a2' }), change('3', { applicationId: 'a2' }), change('4', { applicationId: 'a2' }),
      change('5', { applicationId: 'a2', disposition: 'NOT_READY' }), change('6', { applicationId: 'a4', disposition: 'READY' })];
    show(['AUTHOR'], { applications: three, changes, activity: [] });
    const card = (name: string) => screen.getByRole('link', { name }).closest('article')!;
    expect(within(card('VendorPay')).getByText('You have 1 active change.')).toBeTruthy();
    expect(within(card('Payroll')).getByText('You have 4 active changes awaiting attention.')).toBeTruthy();
    expect(within(card('Payroll')).getAllByRole('link')).toHaveLength(1);
    // No changes, or only finished ones: no notice at all.
    expect(within(card('Ledger')).queryByText(/active change/)).toBeNull();
    expect(within(card('Ledger')).getByText('0 changes')).toBeTruthy();
    expect(within(card('Billing')).queryByText(/active change/)).toBeNull();
    expect(within(card('Billing')).getByText('1 change')).toBeTruthy();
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
  const NAMES = ['Total applications: 5', 'Applications with changes: 4', 'Archived applications: 1', 'Applications with no Policy Authority: 2'];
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
    expect(button('Applications with no Policy Authority: not available').disabled).toBe(true);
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

  it('shows eight applications a page, with page controls only past eight', () => {
    show(['AUTHOR'], workspace(many(8)));
    expect(shown()).toHaveLength(8);
    expect(screen.queryByRole('navigation', { name: 'Application pages' })).toBeNull();
    shell.reset();
    show(['AUTHOR'], workspace(many(10)));
    expect(shown()).toEqual(['App 1', 'App 2', 'App 3', 'App 4', 'App 5', 'App 6', 'App 7', 'App 8']);
    const pages = screen.getByRole('navigation', { name: 'Application pages' });
    expect(pages.textContent).toContain('Showing 1–8 of 10 applications');
    fireEvent.click(within(pages).getByRole('button', { name: 'Next page' }));
    expect(shown()).toEqual(['App 9', 'App 10']);
    expect(within(pages).getByRole('button', { name: 'Page 2' }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(within(pages).getByRole('button', { name: 'Page 1' }));
    expect(shown()).toHaveLength(8);
  });

  it('pages the filtered list, and starts again at page one when the filter changes', () => {
    show(['AUTHOR'], workspace(many(20), { applicationSummary: { total: 20, withChanges: 0, archived: 0, withoutPolicyAuthority: 10 } }));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(shown()[0]).toBe('App 9');
    fireEvent.click(screen.getByRole('button', { name: 'Applications with no Policy Authority: 10' }));
    expect(shown()).toEqual(['App 1', 'App 3', 'App 5', 'App 7', 'App 9', 'App 11', 'App 13', 'App 15']);
    expect(screen.getByRole('button', { name: 'Page 1' }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(screen.getByRole('button', { name: 'Page 2' }));
    expect(shown()).toEqual(['App 17', 'App 19']);
  });
});

describe('workspace home, redesigned', () => {
  const homeApps = [
    { id: 'a1', name: 'VendorPay Demo', policyAuthorities: 1 }, { id: 'a2', name: 'Payroll', policyAuthorities: 0 },
    { id: 'a3', name: 'Ledger', policyAuthorities: 0 }, { id: 'a9', name: 'Old', archived: true, archivedAt: '2026-11-26T09:00:00Z', policyAuthorities: 0 },
  ];
  const homeChanges = [change('1'), change('2'), change('3', { applicationId: 'a2' }), change('4', { applicationId: 'a3', disposition: 'READY' })];
  const workspace = (over: Record<string, unknown> = {}) => ({ applications: homeApps, changes: homeChanges, activity: [],
    applicationSummary: { total: 4, withChanges: 3, archived: 1, withoutPolicyAuthority: 3 }, ...over });
  const shown = () => [...document.querySelectorAll('.app-card .app-link')].map(link => link.textContent);
  const views = () => within(screen.getByRole('group', { name: 'Show applications' })).getAllByRole('button');
  const view = (name: RegExp) => views().find(b => name.test(b.textContent ?? ''))!;

  it('greets, and sums the changes waiting for you across their applications', () => {
    show(['POLICY_AUTHORITY'], workspace({ changes: [change('1', { obligationCount: 2, inReviewCount: 2 }), change('3', { applicationId: 'a2', obligationCount: 1, inReviewCount: 1 })] }));
    expect(document.querySelector('.home-hero .hello')?.textContent).toMatch(/^Good (morning|afternoon|evening)$/);
    expect(screen.getByRole('heading', { level: 1, name: 'Your turn' })).toBeTruthy();
    expect(lead()).toBe('2 changes are waiting for you across 2 applications.');
  });

  it('switches between all, needing attention and nothing waiting, with a count on each', () => {
    show(['AUTHOR'], workspace());
    expect(views().map(b => [b.textContent, b.getAttribute('aria-pressed')])).toEqual([['All3', 'true'], ['Needs attention2', 'false'], ['Nothing waiting1', 'false']]);
    fireEvent.click(view(/^Needs attention/));
    expect(shown()).toEqual(['VendorPay Demo', 'Payroll']);
    fireEvent.click(view(/^Nothing waiting/));
    expect(shown()).toEqual(['Ledger']);
    // The heading carries no count; the name filter sits beside it.
    const heading = screen.getByRole('heading', { level: 2, name: 'Applications' });
    expect(heading.textContent).toBe('Applications');
    expect(heading.nextElementSibling?.querySelector('input')?.getAttribute('aria-label') ?? heading.nextElementSibling?.textContent).toContain('Filter applications by name');
  });

  it('a summary card and the view switch share one filter: either one replaces the other', () => {
    show(['AUTHOR'], workspace());
    fireEvent.click(view(/^Needs attention/));
    fireEvent.click(screen.getByRole('button', { name: 'Archived applications: 1' }));
    expect(shown()).toEqual(['Old']);
    expect(views().map(b => b.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'false']);
    fireEvent.click(view(/^All/));
    expect(shown()).toEqual(['VendorPay Demo', 'Payroll', 'Ledger']);
    expect(screen.getByRole('button', { name: 'Archived applications: 1' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('filters by name, as typed, and says so when nothing matches', () => {
    show(['AUTHOR'], workspace());
    fireEvent.change(screen.getByLabelText('Filter applications by name'), { target: { value: 'pay' } });
    expect(shown()).toEqual(['VendorPay Demo', 'Payroll']);
    fireEvent.change(screen.getByLabelText('Filter applications by name'), { target: { value: 'zzz' } });
    expect(shown()).toEqual([]);
    expect(screen.getByText('No application matches this filter.')).toBeTruthy();
  });

  it('marks each card with its Policy Authority state, and says when nothing is waiting', () => {
    show(['VIEWER'], workspace());
    const card = (name: string) => within(screen.getByRole('link', { name }).closest('article')!);
    expect(card('VendorPay Demo').getByText('Policy Authority set')).toBeTruthy();
    expect(card('Payroll').getByText('No Policy Authority')).toBeTruthy();
    expect(card('Ledger').getByText('Nothing waiting right now.')).toBeTruthy();
    expect(card('VendorPay Demo').queryByText('Nothing waiting right now.')).toBeNull();
    // Without roles per application there is no Policy Authority state to show.
    shell.reset();
    show(['VIEWER'], workspace({ applications: [{ id: 'a1', name: 'VendorPay Demo' }] }));
    expect(within(screen.getByRole('link', { name: 'VendorPay Demo' }).closest('article')!).queryByText(/Policy Authority/)).toBeNull();
  });

  it('offers an Author a register tile after the cards, and a link to add a missing description', () => {
    show(['AUTHOR'], workspace({ capabilities: { obligationWorkflow: true } }));
    const tile = screen.getByRole('button', { name: /^Register application Track changes/ });
    expect(tile.dataset['action']).toBe('new-application');
    const card = within(screen.getByRole('link', { name: 'Payroll' }).closest('article')!);
    expect(card.getByRole('link', { name: 'Add a description' }).getAttribute('href')).toBe('#/applications/a2/edit');
    shell.reset();
    show(['VIEWER'], workspace({ capabilities: { obligationWorkflow: true } }));
    expect(screen.queryByRole('button', { name: /^Register application Track changes/ })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Add a description' })).toBeNull();
    expect(screen.getAllByText('No description yet.').length).toBeGreaterThan(0);
  });

  it('keeps a long description to one line on its card, with the whole text on hover and for screen readers', () => {
    const long = 'Digital lending app of Northwind Finance Ltd. Personal loans and instant top-up loans for existing borrowers, with Key Facts Statement and APR disclosure.';
    show(['VIEWER'], workspace({ applications: [{ id: 'a1', name: 'LendWise', description: long, policyAuthorities: 1 }] }));
    const desc = within(screen.getByRole('link', { name: 'LendWise' }).closest('article')!).getByText(long);
    expect(desc.classList.contains('app-desc')).toBe(true);
    expect(desc.getAttribute('title')).toBe(long);
  });

  it('draws recent activity as a timeline by day, with the text and who wrote it but no endpoint', () => {
    const today = new Date().toISOString();
    show(['VIEWER'], workspace({ activity: [
      { action: 'OBLIGATION_PROPOSED', detail: 'Generated by Qivvera agents (planner): GET /api/payments/:id must return a payment object', createdAt: today, actor: 'author@example.test' },
      { action: 'CHANGE_CREATED', detail: 'Release held payments', createdAt: '2026-01-05T10:00:00Z', actor: 'author@example.test' },
    ] }));
    const recent = screen.getByRole('heading', { name: 'Recent activity' }).closest('section')!;
    expect(within(recent).getByText('Today')).toBeTruthy();
    const [first, second] = within(recent).getAllByRole('listitem');
    expect(within(first!).getByText('Candidate obligation added')).toBeTruthy();
    // The requirement's text only: the endpoint it opens with is not shown in the list.
    expect(within(first!).getByText('must return a payment object')).toBeTruthy();
    expect(first!.textContent).not.toContain('/api/payments');
    expect(first!.querySelector('code')).toBeNull();
    expect(within(first!).getByText('Qivvera agents')).toBeTruthy();
    expect(within(second!).getByText('Release held payments')).toBeTruthy();
    expect(within(second!).getByText('author@example.test')).toBeTruthy();
  });
});
