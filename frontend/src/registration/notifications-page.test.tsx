import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NOTIFICATIONS_CHANGED } from '../app/NotificationBell';
import type { Api } from '../shell-contract';
import { NotificationsPage, type NotificationsData } from './NotificationsPage';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const note = (over: Partial<NotificationsData['notifications'][number]>) => ({ id: 'n1', kind: 'REVIEW_WAITING', ref: 'e1', message: 'Something happened.', createdAt: '2026-12-15T10:00:00.000Z', readAt: null, ...over });
const data = (notifications: NotificationsData['notifications'][number][], unread = notifications.filter(n => !n.readAt).length): NotificationsData => ({ unread, notifications });

describe('the notifications page', () => {
  it('names every kind in words, including those added for decisions, withdrawals, speculation and verification', () => {
    const kinds = ['REVIEW_WAITING', 'CLARIFICATION_ASKED', 'CLARIFICATION_ANSWERED', 'SET_FROZEN', 'OBLIGATION_ACCEPTED', 'OBLIGATION_REJECTED', 'OBLIGATION_WITHDRAWN', 'SPECULATION_READY',
      'VERIFICATION_LINKS_READY', 'VERIFICATION_STOPPED', 'VERIFICATION_FAILED', 'COVERAGE_READY', 'COVERAGE_FAILED', 'PLAN_READY', 'PLAN_STALE', 'RUN_ENDED', 'RESULT_READY', 'CONFLICT_FOUND'];
    render(<NotificationsPage api={vi.fn()} initial={data(kinds.map((kind, i) => note({ id: `n${i}`, kind, message: `Message ${i}` })))} />);
    const shown = screen.getAllByRole('listitem').map(item => item.querySelector('.note-kind')!.textContent);
    expect(shown).toEqual(['Review waiting', 'Question asked', 'Question answered', 'Set frozen', 'Accepted', 'Rejected', 'Withdrawn', 'Speculation ready',
      'Verification ready', 'Verification stopped', 'Verification failed', 'Coverage ready', 'Coverage failed', 'Plan ready', 'Plan out of date', 'Test run ended', 'Result ready', 'Test disagrees']);
  });

  it('shows an unknown kind as it is, so a newer server never breaks an older page', () => {
    render(<NotificationsPage api={vi.fn()} initial={data([note({ kind: 'SOMETHING_NEW', message: 'From the future.' })])} />);
    expect(screen.getByText('SOMETHING_NEW')).toBeTruthy();
    expect(screen.getByText('From the future.')).toBeTruthy();
  });

  it('opens the review page, and the frozen set for a freeze', () => {
    render(<NotificationsPage api={vi.fn()} initial={data([note({ id: 'a', ref: 'ev-1', kind: 'OBLIGATION_ACCEPTED' }), note({ id: 'b', ref: 'ev-2', kind: 'SET_FROZEN' })])} />);
    const [accepted, frozen] = screen.getAllByRole('listitem');
    expect(within(accepted!).getByRole('link', { name: /Open/ }).getAttribute('href')).toBe('#/evaluations/ev-1/review');
    expect(within(frozen!).getByRole('link', { name: /Open/ }).getAttribute('href')).toBe('#/evaluations/ev-2');
  });

  it('opens the frozen set\'s page for a verification notice, whose ref is the set', () => {
    const kinds = ['VERIFICATION_LINKS_READY', 'VERIFICATION_STOPPED', 'VERIFICATION_FAILED', 'COVERAGE_READY', 'COVERAGE_FAILED', 'PLAN_READY', 'PLAN_STALE', 'RUN_ENDED', 'RESULT_READY', 'CONFLICT_FOUND'];
    render(<NotificationsPage api={vi.fn()} initial={data(kinds.map((kind, i) => note({ id: `v${i}`, ref: `set-${i}`, kind })))} />);
    const links = screen.getAllByRole('listitem').map(item => within(item).getByRole('link', { name: /Open/ }).getAttribute('href'));
    expect(links).toEqual(kinds.map((_, i) => `#/frozen-sets/set-${i}`));
  });

  it('says what is unread in words, marks new ones with text, and offers Mark read only for them', () => {
    render(<NotificationsPage api={vi.fn()} initial={data([note({ id: 'a', message: 'New one.' }), note({ id: 'b', message: 'Old one.', readAt: '2026-12-15T11:00:00.000Z' })])} />);
    expect(screen.getByText('1 unread')).toBeTruthy();
    const [fresh, old] = screen.getAllByRole('listitem');
    expect(within(fresh!).getByText('New')).toBeTruthy();
    expect(within(fresh!).getByRole('button', { name: 'Mark "New one." as read' })).toBeTruthy();
    expect(within(old!).queryByText('New')).toBeNull();
    expect(within(old!).queryByRole('button')).toBeNull();
  });

  it('says so when there is nothing', () => {
    render(<NotificationsPage api={vi.fn()} initial={data([])} />);
    expect(screen.getByText('No notifications.')).toBeTruthy();
    expect(screen.getByText('Nothing unread.')).toBeTruthy();
  });

  it('marks one read, reloads the list, tells the bell, and says what happened', async () => {
    const api = vi.fn<Api>(async (path, options) => {
      if (path === '/api/notifications/n1/read') return {};
      if (path === '/api/notifications') return data([note({ id: 'n1', readAt: '2026-12-15T12:00:00.000Z' })], 0);
      throw new Error(`unexpected ${path} ${JSON.stringify(options)}`);
    });
    const heard = vi.fn();
    window.addEventListener(NOTIFICATIONS_CHANGED, heard);
    render(<NotificationsPage api={api} initial={data([note({})])} />);
    fireEvent.click(screen.getByRole('button', { name: /Mark .* as read/ }));
    await waitFor(() => expect(screen.getByText('Nothing unread.')).toBeTruthy());
    expect(heard).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status').textContent).toContain('Marked as read');
    expect(api).toHaveBeenCalledWith('/api/notifications/n1/read', { method: 'POST', data: {} });
    window.removeEventListener(NOTIFICATIONS_CHANGED, heard);
  });

  it('shows the server\'s words when marking fails, and keeps the notification as it was', async () => {
    const api = vi.fn<Api>().mockRejectedValue(new Error('Notification not found.'));
    render(<NotificationsPage api={api} initial={data([note({})])} />);
    fireEvent.click(screen.getByRole('button', { name: /Mark .* as read/ }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Notification not found.'));
    expect(screen.getByText('1 unread')).toBeTruthy();
  });
});
