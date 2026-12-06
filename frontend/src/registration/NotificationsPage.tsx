import { useState } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';

/** The signed-in person's notifications: who is waiting for them, and where to act. Newest first. */
export interface NotificationsData {
  readonly unread: number;
  readonly notifications: readonly { readonly id: string; readonly kind: string; readonly ref: string; readonly message: string; readonly createdAt: string; readonly readAt: string | null }[];
}
const KIND: Record<string, string> = { REVIEW_WAITING: 'Review waiting', CLARIFICATION_ASKED: 'Question asked', CLARIFICATION_ANSWERED: 'Question answered', SET_FROZEN: 'Set frozen' };

export function NotificationsPage({ api, initial }: { api: Api; initial: NotificationsData }) {
  const [data, setData] = useState(initial);
  const [error, setError] = useState('');
  async function markRead(id: string) {
    setError('');
    try {
      await api(`/api/notifications/${id}/read`, { method: 'POST', data: {} });
      setData(await api('/api/notifications') as NotificationsData);
    } catch (err) { if (!isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
  }
  return (
    <div className="registration">
      <div className="heading"><div><h1>Notifications</h1><p className="sub">{data.unread ? `${data.unread} unread` : 'Nothing unread.'}</p></div></div>
      <div className="form-error" role="alert">{error}</div>
      <section className="panel" aria-label="Notifications"><div className="panel-body">
        {data.notifications.length ? (
          <ul className="check-results">{data.notifications.map(n => (
            <li key={n.id}><strong>{KIND[n.kind] ?? n.kind}</strong>{n.readAt ? '' : <span className="pill tone-active"> New</span>} {n.message}{' '}
              <a href={n.kind === 'SET_FROZEN' ? `#/evaluations/${n.ref}` : `#/evaluations/${n.ref}/review`}>Open</a>
              <span className="small muted"> · {new Date(n.createdAt).toLocaleString()}</span>
              {n.readAt ? null : <> <button type="button" className="button" onClick={() => void markRead(n.id)} aria-label={`Mark "${n.message}" as read`}>Mark read</button></>}
            </li>))}</ul>
        ) : <p>No notifications.</p>}
      </div></section>
    </div>
  );
}
