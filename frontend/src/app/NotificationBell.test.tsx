import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../test-utils';
import type { Api } from '../shell-contract';
import { NOTIFICATIONS_CHANGED, NotificationBell } from './NotificationBell';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const unread = (n: number): Api => vi.fn(async () => ({ unread: n, notifications: [] }));
const link = () => screen.getByRole('link', { name: /^Notifications/ });

describe('the notification bell', () => {
  it('is a plain link to the notifications page when it has nothing to ask', () => {
    render(<NotificationBell />);
    expect(link().getAttribute('href')).toBe('#/notifications');
    expect(link().getAttribute('aria-label')).toBe('Notifications');
    expect(document.querySelector('.bell-count')).toBeNull();
  });

  it('shows how many are unread, in text, and says so in its name', async () => {
    render(<NotificationBell api={unread(3)} />);
    await waitFor(() => expect(link().getAttribute('aria-label')).toBe('Notifications, 3 unread'));
    expect(document.querySelector('.bell-count')!.textContent).toBe('3');
  });

  it('says one unread in the singular and shows nothing for none', async () => {
    const api = vi.fn<Api>().mockResolvedValueOnce({ unread: 1, notifications: [] }).mockResolvedValue({ unread: 0, notifications: [] });
    render(<NotificationBell api={api} />);
    await waitFor(() => expect(link().getAttribute('aria-label')).toBe('Notifications, 1 unread'));
    act(() => { window.dispatchEvent(new Event('hashchange')); });
    await waitFor(() => expect(link().getAttribute('aria-label')).toBe('Notifications'));
    expect(document.querySelector('.bell-count')).toBeNull();
  });

  it('shows 9+ for ten or more, but its name keeps the real number', async () => {
    render(<NotificationBell api={unread(12)} />);
    await waitFor(() => expect(link().getAttribute('aria-label')).toBe('Notifications, 12 unread'));
    expect(document.querySelector('.bell-count')!.textContent).toBe('9+');
  });

  it('asks again when the page changes, when the tab comes back, and when a notification is read', async () => {
    const api = unread(2);
    render(<NotificationBell api={api} />);
    await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    act(() => { window.dispatchEvent(new Event('hashchange')); });
    await waitFor(() => expect(api).toHaveBeenCalledTimes(2));
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(api).toHaveBeenCalledTimes(2);                                   // a hidden tab does not ask
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(api).toHaveBeenCalledTimes(3));
    act(() => { window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED)); });
    await waitFor(() => expect(api).toHaveBeenCalledTimes(4));
    expect((api as ReturnType<typeof vi.fn>).mock.calls.every(([path]) => path === '/api/notifications')).toBe(true);
  });

  it('never lets an older answer replace a newer one', async () => {
    const first = deferred<unknown>(), second = deferred<unknown>();
    const api = vi.fn<Api>().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(<NotificationBell api={api} />);
    act(() => { window.dispatchEvent(new Event('hashchange')); });
    second.resolve({ unread: 5, notifications: [] });
    await waitFor(() => expect(link().getAttribute('aria-label')).toBe('Notifications, 5 unread'));
    first.resolve({ unread: 9, notifications: [] });                         // the slow, older answer arrives last
    await act(async () => { await first.promise; });
    expect(link().getAttribute('aria-label')).toBe('Notifications, 5 unread');
  });

  it('keeps the last count when a refresh fails, and says nothing (it is only a hint)', async () => {
    const api = vi.fn<Api>().mockResolvedValueOnce({ unread: 4, notifications: [] }).mockRejectedValue(new Error('offline'));
    render(<NotificationBell api={api} />);
    await waitFor(() => expect(link().getAttribute('aria-label')).toBe('Notifications, 4 unread'));
    act(() => { window.dispatchEvent(new Event('hashchange')); });
    await waitFor(() => expect(api).toHaveBeenCalledTimes(2));
    await act(async () => { await Promise.resolve(); });
    expect(link().getAttribute('aria-label')).toBe('Notifications, 4 unread');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('ignores a garbled answer instead of showing NaN', async () => {
    const api = vi.fn<Api>().mockResolvedValue({ unread: 'many' });
    render(<NotificationBell api={api} />);
    await waitFor(() => expect(api).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelector('.bell-count')).toBeNull();
    expect(link().getAttribute('aria-label')).toBe('Notifications');
  });

  it('stops listening and ignores a late answer once it is gone (signing out removes it)', async () => {
    const late = deferred<unknown>();
    const api = vi.fn<Api>().mockReturnValue(late.promise);
    const { unmount } = render(<NotificationBell api={api} />);
    unmount();
    late.resolve({ unread: 7, notifications: [] });
    await act(async () => { await late.promise; });
    window.dispatchEvent(new Event('hashchange'));
    expect(api).toHaveBeenCalledTimes(1);
  });

  it('puts the count in the bell without relying on colour or movement to be understood', async () => {
    render(<NotificationBell api={unread(2)} />);
    await waitFor(() => expect(document.querySelector('.bell-count')).not.toBeNull());
    const count = document.querySelector('.bell-count')!;
    expect(count.getAttribute('aria-hidden')).toBe('true');                  // the link's name carries it; the number is not read twice
    fireEvent.focus(link());
    expect(link().getAttribute('title')).toBe('Notifications');
  });
});
