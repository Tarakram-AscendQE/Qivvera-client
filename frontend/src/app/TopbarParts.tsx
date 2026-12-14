/**
 * The header's interactive parts (Frame.tsx): its icons and the account menu (who is signed in, the theme, Sign out).
 * The shell's rules apply: no inline styles under the strict CSP, and Sign out acts through the shell's data-action
 * delegation (app/main.tsx).
 */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { currentTheme, transitionTheme, type StoredTheme } from '../shared/theme/stored-theme';

function Glyph({ children }: { children: ReactNode }) {
  return <svg className="glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>;
}
export const InfoGlyph = () => <Glyph><circle cx="12" cy="12" r="9" /><path d="M12 16v-4M12 8h.01" /></Glyph>;
export const BellGlyph = () => <Glyph><path d="M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8" /><path d="M10 20a2 2 0 0 0 4 0" /></Glyph>;
const ChevronGlyph = () => <Glyph><path d="M6 9l6 6 6-6" /></Glyph>;
const SunGlyph = () => <Glyph><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></Glyph>;
const MoonGlyph = () => <Glyph><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" /></Glyph>;
const SignOutGlyph = () => <Glyph><path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l-5-5 5-5M5 12h11" /></Glyph>;

const roleName = (role: string): string => (role === 'POLICY_AUTHORITY' ? 'Policy authority' : role === 'AUTHOR' ? 'Author' : 'Viewer');

/**
 * The account menu: the avatar, email and roles open a menu with who is signed in, the theme (switches light/dark and
 * is remembered) and Sign out. Closes on Escape (focus back on the button), a click elsewhere, or Sign out; arrow keys
 * move between items.
 */
export function AccountMenu({ email, roles }: { email: string; roles: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const [theme, setTheme] = useState<StoredTheme>(currentTheme);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    setTheme(currentTheme());
    const outside = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', outside);
    root.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    return () => document.removeEventListener('mousedown', outside);
  }, [open]);
  const names = roles.map(roleName).join(' · ');
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    if (event.key === 'Escape') { event.preventDefault(); setOpen(false); trigger.current?.focus(); return; }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = [...(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
  };
  // The new theme spreads from this corner as a wave; the label changes in the same step so it is in the new picture.
  const switchTheme = () => { const next: StoredTheme = theme === 'dark' ? 'light' : 'dark'; transitionTheme(next, () => flushSync(() => setTheme(next))); };
  return (
    <div className="account" ref={root} onKeyDown={onKeyDown}>
      <button ref={trigger} type="button" className="account-button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <span className="avatar" aria-hidden="true">{email.slice(0, 2).toUpperCase()}</span>
        <span className="email"><span>{email}</span><small>{names}</small></span>
        <ChevronGlyph />
      </button>
      {open ? (
        <div className="menu account-menu" role="menu" aria-label="Account">
          <div className="account-head" role="presentation"><strong>{email}</strong><span>Signed in as {names || 'Viewer'}</span></div>
          <button type="button" role="menuitem" onClick={switchTheme}>{theme === 'dark' ? <MoonGlyph /> : <SunGlyph />}<span>Theme</span>{' '}<span className="menu-value">{theme === 'dark' ? 'Dark' : 'Light'}</span></button>
          <button type="button" role="menuitem" className="danger" data-action="logout" onClick={() => setTimeout(() => setOpen(false))}><SignOutGlyph />Sign out</button>
        </div>
      ) : null}
    </div>
  );
}
