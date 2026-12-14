import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ApplicationChanges } from './ApplicationChanges';
import { SourcesStrip, type SourceRow } from './SourcesStrip';
import { CHANGE_FILTERS, changeStage, matchesFilter } from './stage';
import type { WorkspaceChange } from './rows';

const change = (id: string, title: string, over: Partial<WorkspaceChange> = {}): WorkspaceChange => ({ id, title, applicationId: 'a1', sourceRevision: 'abcdef1234567890', obligationCount: 0, ...over });
const draft = change('c1', 'Bank approval', { obligationCount: 3, draftCount: 3 });                               // waiting on the Author
const review = change('c2', 'Retry on timeout', { obligationCount: 2, inReviewCount: 2 });                       // waiting on the Policy Authority
const ready = change('c3', 'Audit log', { obligationCount: 1, acceptedCount: 1, disposition: 'READY' });
const failed = change('c4', 'Mask numbers', { obligationCount: 1, acceptedCount: 1, disposition: 'NOT_READY' });
const author = { author: true, authority: false }, viewer = { author: false, authority: false };
const show = (changes: WorkspaceChange[], roles = author, archived = false) => render(<ApplicationChanges appId="a1" archived={archived} changes={changes} roles={roles} />);

describe('application changes', () => {
  it('puts the changes waiting for you first, says how many, and links to the first', () => {
    show([review, ready, draft]);
    const band = document.querySelector('.ac-callout')!;
    expect(band.textContent).toContain('1 change is waiting for you.');
    expect(within(band as HTMLElement).getByRole('link', { name: 'Bank approval' }).getAttribute('href')).toBe('#/changes/c1');
    const titles = [...document.querySelectorAll('.ac-list .ac-title')].map(a => a.textContent);
    expect(titles).toEqual(['Bank approval', 'Retry on timeout', 'Audit log']);       // yours first, then the original order
    expect(document.querySelector('.ac-row.is-mine')!.textContent).toContain('Your turn');
  });

  it('names where each change stands: four labelled steps, the status in words, and who acts next', () => {
    show([review, ready]);
    const rows = document.querySelectorAll('.ac-row');
    const reviewRow = rows[0] as HTMLElement, readyRow = rows[1] as HTMLElement;
    expect(within(reviewRow).getByRole('list', { name: 'Stage 2 of 4: Requirements' })).toBeTruthy();
    expect(reviewRow.textContent).toContain('Waiting for review');
    expect(reviewRow.textContent).toContain('Waiting on Policy Authority');
    expect(reviewRow.textContent).not.toContain('Your turn');
    expect(readyRow.querySelectorAll('.ac-track .is-done')).toHaveLength(4);       // a ready change has every step behind it
    expect(readyRow.textContent).toContain('Ready');
  });

  it('counts by state, filters with the same rules as the Changes page, and says when nothing matches', () => {
    show([draft, review, ready, failed]);
    const chips = screen.getByRole('group', { name: 'Show changes' });
    expect(within(chips).getAllByRole('button').map(b => b.textContent)).toEqual(['All 4', 'Needs my action 2', 'In progress 2', 'Ready 1', 'Not ready 1']);
    fireEvent.click(within(chips).getByRole('button', { name: /^Ready/ }));
    expect([...document.querySelectorAll('.ac-title')].map(a => a.textContent)).toEqual(['Audit log']);
    expect(within(chips).getByRole('button', { name: /^Ready/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(chips).getByRole('button', { name: /^All/ }));
    expect(document.querySelectorAll('.ac-row')).toHaveLength(4);
  });

  it('a Viewer sees the changes but nothing is "waiting for you"', () => {
    show([draft, review], viewer);
    expect(document.querySelector('.ac-callout')).toBeNull();
    expect(screen.queryByRole('button', { name: /Needs my action/ })).toBeNull();
    expect(document.querySelectorAll('.ac-row')).toHaveLength(2);
  });

  it('with no changes, explains what a change is and offers the first one (Authors only, not for an archived application)', () => {
    show([]);
    const start = screen.getByRole('button', { name: 'Describe your first change' }) as HTMLButtonElement;
    expect([start.dataset['action'], start.dataset['app'], start.disabled]).toEqual(['new-change', 'a1', false]);
    expect(screen.getByText(/A change is something you are about to ship/)).toBeTruthy();
    document.body.innerHTML = '';
    show([], viewer);
    expect((screen.getByRole('button', { name: 'Describe your first change' }) as HTMLButtonElement).disabled).toBe(true);
    document.body.innerHTML = '';
    show([], author, true);
    expect((screen.getByRole('button', { name: 'Describe your first change' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shares its filter rules with the Changes page', () => {
    const stages = [draft, review, ready, failed].map(changeStage);
    expect(CHANGE_FILTERS.map(([id]) => id)).toEqual(['all', 'mine', 'progress', 'ready', 'not-ready']);
    expect(stages.filter(s => matchesFilter('progress', s, author))).toHaveLength(2);
    expect(stages.filter(s => matchesFilter('mine', s, { author: false, authority: true }))).toHaveLength(1);   // only the one in review
  });
});

describe('sources strip', () => {
  const ok = (kind: string, label: string): SourceRow => ({ kind, label, status: 'OK', summary: `${label} detail`, checkedAt: '2026-12-11T12:00:00Z' });
  it('is one closed line with a chip per source; details open on request', () => {
    render(<SourcesStrip rows={[ok('JIRA', 'Jira'), ok('OPENROUTER', 'AI model')]} />);
    expect(screen.getByText('2 confirmed at registration')).toBeTruthy();
    expect(within(screen.getByRole('list', { name: 'Sources' })).getAllByRole('listitem')).toHaveLength(2);
    const toggle = screen.getByRole('button', { name: 'Show details' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById('ss-body')!.hasAttribute('inert')).toBe(true);
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Hide details' }).getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById('ss-body')!.hasAttribute('inert')).toBe(false);
    expect(screen.getAllByText(/Credential stored encrypted/)).toHaveLength(2);
  });
  it('opens by itself when a source needs attention, so a problem is not hidden', () => {
    render(<SourcesStrip rows={[ok('JIRA', 'Jira'), { ...ok('OPENROUTER', 'AI model'), status: 'KEY_CHANGED' }]} />);
    expect(screen.getByText('1 need attention')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Hide details' })).toBeTruthy();
    expect(screen.getByText(/cannot be read with this deployment's current key/)).toBeTruthy();
  });
});
