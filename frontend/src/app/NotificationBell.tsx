import { useEffect, useRef, useState } from 'react';
import type { Api } from '../shell-contract';
import { BellGlyph } from './TopbarParts';

/** Sent by anything that changes what the signed-in person has read (the notifications page), so the bell asks again. */
export const NOTIFICATIONS_CHANGED = 'qivvera:notifications-changed';

const MOST_SHOWN = 9;

/**
 * The header bell: a link to the notifications page that also says how many are unread (spec: review notifications).
 * The count is only a hint, so a failed or garbled answer keeps the last number and says nothing. It asks when the page
 * loads, when the route changes, when a hidden tab becomes visible and after "Mark read", never on a timer. Only the newest
 * answer counts, and nothing is written after the bell is gone (signing out removes the whole frame). The number is shown as
 * text and the link's name carries the real count, so it is understood without colour or movement; the badge's small pop
 * and the bell's ring stop under prefers-reduced-motion.
 */
export function NotificationBell({ api }: { api?: Api | undefined }) {
  const [state, setState] = useState({ unread: 0, ring: false });
  const newest = useRef(0);

  useEffect(() => {
    if (!api) return undefined;
    let alive = true;
    const ask = () => {
      const mine = ++newest.current;
      api('/api/notifications').then(body => {
        const unread = (body as { unread?: unknown } | null)?.unread;
        if (!alive || mine !== newest.current || typeof unread !== 'number' || !Number.isInteger(unread) || unread < 0) return;
        setState(before => ({ unread, ring: unread > before.unread }));
      }, () => { /* a hint only: keep the last count */ });
    };
    const whenVisible = () => { if (document.visibilityState !== 'hidden') ask(); };
    ask();
    window.addEventListener('hashchange', ask);
    window.addEventListener(NOTIFICATIONS_CHANGED, ask);
    document.addEventListener('visibilitychange', whenVisible);
    return () => {
      alive = false;
      window.removeEventListener('hashchange', ask);
      window.removeEventListener(NOTIFICATIONS_CHANGED, ask);
      document.removeEventListener('visibilitychange', whenVisible);
    };
  }, [api]);

  const { unread, ring } = state;
  const shown = unread > MOST_SHOWN ? `${MOST_SHOWN}+` : String(unread);
  return (
    <a className={`topbar-icon bell${ring ? ' bell-ring' : ''}`} href="#/notifications" title="Notifications"
      aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'} onAnimationEnd={event => { if (event.animationName === 'bell-ring') setState(before => ({ ...before, ring: false })); }}>
      <BellGlyph />
      {unread ? <span key={shown} className="bell-count" aria-hidden="true">{shown}</span> : null}
    </a>
  );
}
