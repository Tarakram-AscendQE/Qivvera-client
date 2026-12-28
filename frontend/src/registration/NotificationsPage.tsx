import { useEffect, useRef, useState } from 'react';
import { NOTIFICATIONS_CHANGED } from '../app/NotificationBell';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';

/** The signed-in person's notifications: who is waiting for them, and where to act. Newest first. */
export interface NotificationsData {
  readonly unread: number;
  readonly notifications: readonly { readonly id: string; readonly kind: string; readonly ref: string; readonly message: string; readonly createdAt: string; readonly readAt: string | null }[];
}
type Notification = NotificationsData['notifications'][number];

/** What each kind is called. An unknown kind (a newer server) is shown as it is, never hidden. */
const KIND: Record<string, string> = {
  REVIEW_WAITING: 'Review waiting', CLARIFICATION_ASKED: 'Question asked', CLARIFICATION_ANSWERED: 'Question answered', SET_FROZEN: 'Set frozen',
  OBLIGATION_ACCEPTED: 'Accepted', OBLIGATION_REJECTED: 'Rejected', OBLIGATION_WITHDRAWN: 'Withdrawn', SPECULATION_READY: 'Speculation ready',
  VERIFICATION_LINKS_READY: 'Verification ready', VERIFICATION_STOPPED: 'Verification stopped', VERIFICATION_FAILED: 'Verification failed',
  COVERAGE_READY: 'Coverage ready', COVERAGE_FAILED: 'Coverage failed',
  PLAN_READY: 'Plan ready', PLAN_STALE: 'Plan out of date', RUN_ENDED: 'Test run ended', RESULT_READY: 'Result ready', CONFLICT_FOUND: 'Test disagrees'
};

/** The verification notices name a frozen set, so they open its page; the rest name an evaluation. */
const FROZEN_SET_KINDS = new Set(['VERIFICATION_LINKS_READY', 'VERIFICATION_STOPPED', 'VERIFICATION_FAILED', 'COVERAGE_READY', 'COVERAGE_FAILED',
  'PLAN_READY', 'PLAN_STALE', 'RUN_ENDED', 'RESULT_READY', 'CONFLICT_FOUND']);
const openHref = (n: Notification) =>
  FROZEN_SET_KINDS.has(n.kind) ? `#/frozen-sets/${n.ref}` : n.kind === 'SET_FROZEN' ? `#/evaluations/${n.ref}` : `#/evaluations/${n.ref}/review`;

/**
 * One list, newest first. What is new is marked in words ("New") as well as by its edge, "Mark read" exists only for what is
 * unread, and after marking one the focus moves on (to the next unread, else the heading) so a keyboard user is not dropped at
 * the top of the page. The bell in the header is told so its count follows.
 */
export function NotificationsPage({ api, initial }: { api: Api; initial: NotificationsData }) {
  const [data, setData] = useState(initial);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [focusNext, setFocusNext] = useState<string | null>(null);   // a notification id, or 'heading'
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!focusNext) return;
    if (focusNext === 'heading') heading.current?.focus();
    else [...(root.current?.querySelectorAll<HTMLElement>('[data-note]') ?? [])].find(item => item.dataset['note'] === focusNext)?.querySelector('button')?.focus();
    setFocusNext(null);
  }, [focusNext, data]);

  async function markRead(n: Notification) {
    setError(''); setStatus('');
    const unread = data.notifications.filter(x => !x.readAt).map(x => x.id), at = unread.indexOf(n.id);
    const after = unread[at + 1] ?? unread[at - 1];                      // the next unread, else the one before it
    try {
      await api(`/api/notifications/${n.id}/read`, { method: 'POST', data: {} });
      setData(await api('/api/notifications') as NotificationsData);
      setStatus('Marked as read.');
      setFocusNext(after ?? 'heading');
      window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED));
    } catch (err) { if (!isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <div className="registration notes-page" ref={root}>
      <div className="heading"><div><h1 ref={heading} tabIndex={-1}>Notifications</h1><p className="sub">{data.unread ? `${data.unread} unread` : 'Nothing unread.'}</p></div></div>
      <div className="form-error" role="alert">{error}</div>
      <p role="status" className="small muted notes-status">{status}</p>
      <section className="panel" aria-label="Notifications"><div className="panel-body">
        {data.notifications.length ? (
          <ul className="note-list">{data.notifications.map(n => (
            <li key={n.id} data-note={n.id} className={n.readAt ? 'note' : 'note note-new'}>
              <div className="note-head">
                <span className="note-kind">{KIND[n.kind] ?? n.kind}</span>
                {n.readAt ? null : <span className="pill tone-active">New</span>}
                <time className="small muted" dateTime={n.createdAt}>{new Date(n.createdAt).toLocaleString()}</time>
              </div>
              <p className="note-message">{n.message}</p>
              <div className="note-actions">
                <a className="button" href={openHref(n)} aria-label={`Open: ${n.message}`}>Open</a>
                {n.readAt ? null : <button type="button" className="button" onClick={() => void markRead(n)} aria-label={`Mark "${n.message}" as read`}>Mark read</button>}
              </div>
            </li>))}</ul>
        ) : <p>No notifications.</p>}
      </div></section>
    </div>
  );
}
