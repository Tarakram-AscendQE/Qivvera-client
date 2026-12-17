import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeShell, fakeWorkspaceServices } from '../test-utils';
import { createWorkspaceUI, type WorkspaceUI } from './workspace-module';

const shell = fakeShell();
const app = { id: 'a1', name: 'VendorPay', description: '', repositoryUrl: '', createdAt: '2026-11-01T10:00:00Z' };
const changes = [{ id: 'c1', title: 'Mine', applicationId: 'a1' }, { id: 'c2', title: 'Other', applicationId: 'a2' }];

let ui: WorkspaceUI;
function setup(roles: string[], workspace: Record<string, unknown>) {
  ui = createWorkspaceUI({ ...fakeWorkspaceServices(), S: { session: { email: 'u@example.test', roles }, workspace } as never, shell, can: role => roles.includes(role) });
}

beforeEach(() => { shell.mockClear(); });
afterEach(() => shell.reset());

describe('application registry', () => {
  it('invites only an Author to register the first application', () => {
    setup(['VIEWER'], { applications: [], changes: [], activity: [] });
    ui.showOverview();
    expect(shell).toHaveBeenCalledWith(expect.anything(), 'overview', 'Workspace');
    expect((screen.getByRole('button', { name: 'Register application' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows an application with its own changes and an honest source status', () => {
    setup(['AUTHOR'], { applications: [app], changes, activity: [] });
    ui.showApplication('a1');
    expect(shell).toHaveBeenCalledWith(expect.anything(), 'overview', 'VendorPay');
    expect(within(document.querySelector<HTMLElement>('.details')!).getByText('Not supplied')).toBeTruthy();
    expect(screen.getByText('Reference only. Source access has not been verified.')).toBeTruthy();
    expect(within(document.querySelector<HTMLElement>('.ac-list')!).getByRole('link', { name: 'Mine' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Other' })).toBeNull();
    const newChange = screen.getByRole('button', { name: '+ Register change request' });
    expect([newChange.dataset['action'], newChange.dataset['app']]).toEqual(['new-change', 'a1']);
  });

  it('says on each card whether GitHub is connected, at registration or through PR assurance', () => {
    const applications = [{ ...app, id: 'a1', name: 'Registered', githubSource: true },
      { ...app, id: 'a2', name: 'No usable source', githubSource: false },
      { ...app, id: 'a3', name: 'PR assurance only', githubSource: false, github: {} }];
    setup(['AUTHOR'], { applications, changes: [], activity: [] });
    ui.showOverview();
    expect([...document.querySelectorAll('.app-card .app-source')].map(source => source.textContent))
      .toEqual(['GitHub connected', 'Source not connected', 'GitHub connected']);
  });

  it('refuses an unknown application instead of drawing an empty page', () => {
    setup(['AUTHOR'], { applications: [app], changes, activity: [] });
    expect(() => ui.showApplication('missing')).toThrow('Application not found.');
    expect(shell).not.toHaveBeenCalled();
  });
});

describe('changes and activity', () => {
  it('groups changes under their own application, each once, in application order, with no way to start a change from this page', () => {
    const payroll = { ...app, id: 'a2', name: 'Payroll' }, ledger = { ...app, id: 'a3', name: 'Ledger' };
    const grouped = [{ id: 'c1', title: 'Pay change', applicationId: 'a2', obligationCount: 0 }, { id: 'c2', title: 'Vendor one', applicationId: 'a1', obligationCount: 0 },
      { id: 'c3', title: 'Vendor two', applicationId: 'a1', obligationCount: 1, acceptedCount: 1 }, { id: 'c4', title: 'Vendor done', applicationId: 'a1', disposition: 'READY' }];
    setup(['AUTHOR'], { applications: [app, payroll, ledger], changes: grouped, activity: [] });
    ui.showChanges();
    expect(screen.getByRole('heading', { level: 1, name: 'Changes' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '+ Register change request' })).toBeNull();
    expect(document.querySelector('[data-action="new-change"]')).toBeNull();
    // One section per application with changes, headed by its name, in the applications' order; none for Ledger.
    const sections = screen.getAllByRole('region');
    expect(sections.map(section => section.getAttribute('aria-label') ?? within(section).getAllByRole('heading')[0]!.textContent)).toEqual(['VendorPay 3', 'Payroll 1']);
    const vendorPay = screen.getByRole('region', { name: /^VendorPay/ });
    expect(within(vendorPay).getByRole('link', { name: 'VendorPay' }).getAttribute('href')).toBe('#/applications/a1');
    // The change rows: list items holding a link (the tracker's steps are list items too, without one).
    const rows = (section: HTMLElement) => within(section).getAllByRole('listitem').filter(item => within(item).queryAllByRole('link').length);
    const titles = (section: HTMLElement) => rows(section).map(item => within(item).getAllByRole('link')[0]!.textContent);
    // Yours first (both open ones are the Author's turn), then the rest; each change appears exactly once.
    expect(titles(vendorPay)).toEqual(['Vendor one', 'Vendor two', 'Vendor done']);
    expect(titles(screen.getByRole('region', { name: /^Payroll/ }))).toEqual(['Pay change']);
    expect(within(vendorPay).getByText('2 changes are waiting for you.')).toBeTruthy();
    expect(within(rows(vendorPay)[0]!).getByRole('link', { name: 'Vendor one' }).getAttribute('href')).toBe('#/changes/c2');
    // Each row keeps its status and tracker.
    const done = rows(vendorPay)[2]!;
    expect(within(done).getByText('Ready')).toBeTruthy();
    expect(within(done).getByRole('list', { name: 'Stage 4 of 4: Result' })).toBeTruthy();
    // A filter applies to every section and hides the ones it empties.
    fireEvent.click(screen.getByRole('button', { name: 'Ready · 1' }));
    expect(screen.getAllByRole('region').map(section => within(section).getAllByRole('heading')[0]!.textContent)).toEqual(['VendorPay 1']);
    expect(titles(screen.getByRole('region', { name: /^VendorPay/ }))).toEqual(['Vendor done']);
  });

  it('keeps a change whose application is not listed, in its own section, rather than dropping it', () => {
    setup(['VIEWER'], { applications: [app], changes, activity: [] });
    ui.showChanges();
    expect(screen.getAllByRole('region').map(section => within(section).getAllByRole('heading')[0]!.textContent)).toEqual(['VendorPay 1', 'Other changes 1']);
    expect(within(screen.getByRole('region', { name: /^Other changes/ })).getByRole('link', { name: 'Other' }).getAttribute('href')).toBe('#/changes/c2');
    expect(screen.queryByText(/waiting for you/)).toBeNull();
  });

  it('offers the records export and states that activity is not certified evidence', () => {
    setup(['VIEWER'], { applications: [], changes: [], activity: [] });
    ui.showActivity();
    expect(screen.getByRole('link', { name: 'Export records ↓' }).getAttribute('href')).toBe('/api/export');
    expect(screen.getByText('The latest 100 saved actions. These are working records, not certified assurance evidence.')).toBeTruthy();
  });
});

describe('archiving applications', () => {
  const archivedApp = { ...app, id: 'a2', name: 'Old test app', archived: true, archivedAt: '2026-11-26T09:00:00Z', archivedBy: 'author@example.test' };

  it('offers a menu per card to Authors and Policy Authorities, and hides archived cards until asked', () => {
    setup(['POLICY_AUTHORITY'], { applications: [app, archivedApp], changes, activity: [], applicationSummary: { total: 2, withChanges: 2, archived: 1, withoutPolicyAuthority: null } });
    ui.showOverview();
    expect(screen.queryByRole('link', { name: 'Old test app' })).toBeNull();
    const menu = screen.getByRole('button', { name: 'More actions for VendorPay' });
    expect(menu.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(menu);
    const item = screen.getByRole('menuitem', { name: 'Archive application' });
    expect([item.dataset['action'], item.dataset['id']]).toEqual(['archive-application', 'a1']);
    fireEvent.click(screen.getByRole('button', { name: 'Archived applications: 1' }));
    expect(screen.getByRole('link', { name: 'Old test app' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Old test app' }));
    expect(screen.getByRole('menuitem', { name: 'Restore application' }).dataset['action']).toBe('restore-application');
  });

  it('offers Edit application to Authors when applications are registered with integrations, never on archived ones', () => {
    const capabilities = { obligationWorkflow: true };
    setup(['AUTHOR'], { applications: [app, archivedApp], changes, activity: [], capabilities, applicationSummary: { total: 2, withChanges: 2, archived: 1, withoutPolicyAuthority: null } });
    ui.showOverview();
    fireEvent.click(screen.getByRole('button', { name: 'More actions for VendorPay' }));
    expect(screen.getByRole('menuitem', { name: 'Edit application' }).getAttribute('href')).toBe('#/applications/a1/edit');
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Edit application', 'Archive application']);
    fireEvent.click(screen.getByRole('button', { name: 'Archived applications: 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Old test app' }));
    expect(screen.queryByRole('menuitem', { name: 'Edit application' })).toBeNull();
    shell.reset();
    // A Policy Authority cannot change integrations; without the registration flow there is no form to open.
    setup(['POLICY_AUTHORITY'], { applications: [app], changes, activity: [], capabilities });
    ui.showOverview();
    fireEvent.click(screen.getByRole('button', { name: 'More actions for VendorPay' }));
    expect(screen.queryByRole('menuitem', { name: 'Edit application' })).toBeNull();
    shell.reset();
    setup(['AUTHOR'], { applications: [app], changes, activity: [] });
    ui.showOverview();
    fireEvent.click(screen.getByRole('button', { name: 'More actions for VendorPay' }));
    expect(screen.queryByRole('menuitem', { name: 'Edit application' })).toBeNull();
  });

  it('gives a Viewer no menu', () => {
    setup(['VIEWER'], { applications: [app], changes, activity: [] });
    ui.showOverview();
    expect(screen.queryByRole('button', { name: /More actions/ })).toBeNull();
  });

  it('marks an archived application and blocks new changes on its page', () => {
    setup(['AUTHOR'], { applications: [archivedApp], changes: [], activity: [] });
    ui.showApplication('a2');
    expect(screen.getByText(/It is hidden from lists and cannot get new changes. Its history is kept./)).toBeTruthy();
    expect((screen.getByRole('button', { name: '+ Register change request' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('confirms before archiving and sends only the optional reason', async () => {
    const api = vi.fn(async () => ({}));
    document.body.insertAdjacentHTML('beforeend', '<dialog id="modal"></dialog>');
    ui = createWorkspaceUI({ ...fakeWorkspaceServices(), api, S: { session: { email: 'u@example.test', roles: ['AUTHOR'] }, workspace: { applications: [app], changes: [], activity: [] } } as never, shell, can: role => role === 'AUTHOR' });
    ui.openArchiveApplication('a1', true);
    expect(await screen.findByRole('heading', { name: 'Archive “VendorPay”?' })).toBeTruthy();
    expect(screen.getByText(/Nothing is deleted/)).toBeTruthy();
    expect(api).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'Rehearsal data' } });
    fireEvent.click(screen.getByRole('button', { name: 'Archive application' }));
    await waitFor(() => expect(api).toHaveBeenCalledWith('/api/applications/a1/archive', { method: 'POST', data: { reason: 'Rehearsal data' } }));
    document.querySelector('#modal')?.remove();
  });
});
