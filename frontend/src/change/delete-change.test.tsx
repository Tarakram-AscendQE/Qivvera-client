import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dialogHost } from '../dialogs/dialog-host';
import { fakeShell, fakeWorkspaceServices } from '../test-utils';
import { ApplicationChanges } from '../workspace/ApplicationChanges';
import { activeWorkspace, activityLabel, deletedChanges, type WorkspaceChange, type WorkspaceSummary } from '../workspace/rows';
import { createWorkspaceUI, type WorkspaceUI } from '../workspace/workspace-module';

const shell = fakeShell();
const me = 'me@example.test';
const app = { id: 'a1', name: 'VendorPay', description: '', repositoryUrl: '', createdAt: '2026-11-01T10:00:00Z' };
const kept: WorkspaceChange = { id: 'c1', title: 'Bank approval', applicationId: 'a1', obligationCount: 1, draftCount: 1 };
const gone: WorkspaceChange = { id: 'c2', title: 'Wrong application', applicationId: 'a1', archived: true, archivedAt: '2026-12-14T09:00:00Z', archivedBy: 'author@example.test' };
const goneInArchivedApp: WorkspaceChange = { ...gone, id: 'c3', applicationId: 'a9' };
const change = (over: Record<string, unknown> = {}) => ({
  id: 'chg-1', title: 'Approvals', applicationId: 'a1', isCurrentRevision: true, currentRevisionId: 'r1', sourceRevision: 'abc',
  revision: { id: 'r1', number: 1 }, revisions: [{ id: 'r1', number: 1, createdAt: '2026-11-01T10:00:00Z' }],
  obligations: [{ id: 'o'.padEnd(36, '0'), version: 1, statement: 'Statement', reviewStatus: 'DRAFT', authority: 'CANDIDATE', state: 'CANDIDATE', criticality: 'HIGH', proposedBy: me }], ...over
});
const deleted = { archived: true, archivedAt: '2026-12-14T09:00:00Z', archivedBy: 'author@example.test' };

let ui: WorkspaceUI;
function show(roles: string[], over: Record<string, unknown> = {}, capabilities: Record<string, unknown> = {}) {
  const S = {
    session: { email: me, roles, reviewMode: 'independent' }, tab: 'obligations', runs: [], assuranceContext: null, assuranceError: null, sources: [], sourceError: null,
    workspace: { applications: [app], changes: [], activity: [], capabilities }, change: change(over), ...{}
  };
  ui = createWorkspaceUI({ ...fakeWorkspaceServices(), S: S as never, shell, can: role => roles.includes(role) });
  ui.showChange(false);
}

beforeEach(() => { shell.mockClear(); });
afterEach(() => shell.reset());

describe('the delete button', () => {
  it('is offered to Authors and Policy Authorities, with the change it deletes', () => {
    for (const role of ['AUTHOR', 'POLICY_AUTHORITY']) {
      show([role]);
      const button = screen.getByRole('button', { name: 'Delete change' });
      expect([button.dataset['action'], button.dataset['id']]).toEqual(['delete-change', 'chg-1']);
      expect(button.parentElement!.firstElementChild).toBe(button);   // the main action stays last
      shell.reset();
    }
  });

  it('is not offered to a Viewer', () => {
    show(['VIEWER']);
    expect(screen.queryByRole('button', { name: 'Delete change' })).toBeNull();
  });
});

describe('a deleted change', () => {
  it('says who deleted it and when, offers Restore and no Delete, and offers no edit, review or run', () => {
    show(['AUTHOR', 'POLICY_AUTHORITY'], deleted, { obligationWorkflow: true, prAssurance: true });
    const notice = document.querySelector<HTMLElement>('.cp-deleted')!;
    expect(notice.textContent).toContain('Deleted change · read-only');
    expect(notice.textContent).toContain('by author@example.test');
    expect(within(notice).getByRole('button', { name: 'Restore change' }).dataset['id']).toBe('chg-1');
    expect(screen.queryByRole('button', { name: 'Delete change' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Request review' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit draft' })).toBeNull();
    expect(screen.queryByRole('button', { name: '+ Add obligation' })).toBeNull();   // never offered in the dynamic flow
    expect(screen.queryByRole('button', { name: 'Pull requests' })).toBeNull();
    expect(document.querySelector('.cp-hero')).toBeNull();
    // The "What to do next" card is no longer drawn; the deleted-change notice carries the explanation.
    expect(notice.textContent).toContain('Its requirements, evaluations and evidence are kept.');
  });

  it('shows a Viewer the notice but no way to restore it', () => {
    show(['VIEWER'], deleted);
    expect(document.querySelector('.cp-deleted')!.textContent).toContain('Deleted change · read-only');
    expect(screen.queryByRole('button', { name: 'Restore change' })).toBeNull();
  });
});

describe('deleted changes in the lists', () => {
  it('leave the active workspace, and only those of live applications are offered back', () => {
    const workspace = { applications: [app, { id: 'a9', name: 'Old', archived: true }], changes: [kept, gone, goneInArchivedApp], activity: [] } as unknown as WorkspaceSummary;
    expect(activeWorkspace(workspace).changes.map(c => c.id)).toEqual(['c1']);
    expect(deletedChanges(workspace).map(c => c.id)).toEqual(['c2']);
    const plain = { applications: [app], changes: [kept], activity: [] } as unknown as WorkspaceSummary;
    expect(activeWorkspace(plain)).toBe(plain);
  });

  it('are named in the activity list', () => {
    expect([activityLabel('CHANGE_ARCHIVED'), activityLabel('CHANGE_RESTORED')]).toEqual(['Change deleted', 'Change restored']);
  });

  it('are not counted on the application card', () => {
    ui = createWorkspaceUI({ ...fakeWorkspaceServices(), S: { session: { email: me, roles: ['AUTHOR'] }, workspace: { applications: [app], changes: [kept, gone], activity: [] } } as never, shell, can: () => true });
    ui.showOverview();
    // Neither the greeting's count nor the card's counts the deleted change.
    expect(screen.getAllByText('1 change')).toHaveLength(2);
    expect(screen.queryByText('2 changes')).toBeNull();
  });

  it('get an Archived chip on the application page, with a Restore button each and the stage counts untouched', () => {
    render(<ApplicationChanges appId="a1" archived={false} changes={[kept]} deleted={[gone]} roles={{ author: true, authority: false }} />);
    expect(document.querySelector('#changes-heading .ac-count')!.textContent).toBe('1');
    expect(screen.getByRole('button', { name: 'All 1' })).toBeTruthy();
    const chip = screen.getByRole('button', { name: 'Archived 1' });
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    const titles = () => [...document.querySelectorAll('.ac-list .ac-title')].map(a => a.textContent);
    expect(titles()).toEqual(['Bank approval']);
    fireEvent.click(chip);
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    expect(titles()).toEqual(['Wrong application']);
    const row = screen.getByRole('link', { name: 'Wrong application' }).closest('li')!;
    expect(row.textContent).toContain('Deleted');
    const restore = within(row).getByRole('button', { name: 'Restore' });
    expect([restore.dataset['action'], restore.dataset['id']]).toEqual(['restore-change', 'c2']);
  });

  it('keep the Archived chip when no active change is left, and give a Viewer no Restore', () => {
    render(<ApplicationChanges appId="a1" archived={false} changes={[]} deleted={[gone]} roles={{ author: false, authority: false }} />);
    expect(screen.getByRole('heading', { name: 'No changes yet' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Archived 1' }));
    expect(screen.getByRole('link', { name: 'Wrong application' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
  });

  it('show no Archived chip when nothing was deleted', () => {
    render(<ApplicationChanges appId="a1" archived={false} changes={[kept]} roles={{ author: true, authority: false }} />);
    expect(screen.queryByRole('button', { name: /^Archived/ })).toBeNull();
  });

  it('are listed on the Changes page behind an Archived filter, apart from the stage filters', () => {
    ui = createWorkspaceUI({ ...fakeWorkspaceServices(), S: { session: { email: me, roles: ['AUTHOR'] }, workspace: { applications: [app], changes: [kept, gone], activity: [] } } as never, shell, can: role => role === 'AUTHOR' });
    ui.showChanges();
    const titles = () => [...document.querySelectorAll('.ac-list .ac-title')].map(a => a.textContent);
    expect(screen.getByRole('button', { name: 'All · 1' })).toBeTruthy();
    expect(titles()).toEqual(['Bank approval']);
    fireEvent.click(screen.getByRole('button', { name: 'Archived · 1' }));
    expect(titles()).toEqual(['Wrong application']);
    expect(screen.getByRole('button', { name: 'Restore' }).dataset['id']).toBe('c2');
    fireEvent.click(screen.getByRole('button', { name: 'All · 1' }));
    expect(titles()).toEqual(['Bank approval']);
  });
});

describe('the confirmation', () => {
  function open(archive: boolean) {
    const api = vi.fn(async () => ({}));
    document.body.insertAdjacentHTML('beforeend', '<dialog id="modal"></dialog>');
    const services = fakeWorkspaceServices(), emptyDialog = services.closeDialog;
    services.closeDialog = vi.fn(() => { dialogHost.unmount(); emptyDialog(); });   // like the shell's: unmount the React dialog, then empty it
    ui = createWorkspaceUI({ ...services, api, S: { session: { email: me, roles: ['AUTHOR'] }, workspace: { applications: [app], changes: [kept, gone], activity: [] } } as never, shell, can: () => true });
    ui.openArchiveChange(archive ? 'c1' : 'c2', archive);
    return api;
  }
  afterEach(() => { dialogHost.unmount(); document.querySelector('#modal')?.remove(); });

  it('asks first, then sends only the optional reason to delete', async () => {
    const api = open(true);
    expect(await screen.findByRole('heading', { name: 'Delete “Bank approval”?' })).toBeTruthy();
    expect(screen.getByText(/Nothing is erased/)).toBeTruthy();
    expect(api).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'Created by mistake' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delete change' }));
    await waitFor(() => expect(api).toHaveBeenCalledWith('/api/changes/c1/archive', { method: 'POST', data: { reason: 'Created by mistake' } }));
  });

  it('restores with the same confirmation', async () => {
    const api = open(false);
    expect(await screen.findByRole('heading', { name: 'Restore “Wrong application”?' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Restore change' }));
    await waitFor(() => expect(api).toHaveBeenCalledWith('/api/changes/c2/restore', { method: 'POST', data: { reason: '' } }));
  });
});
