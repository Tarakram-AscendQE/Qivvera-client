import { useState, type FormEvent, type KeyboardEvent } from 'react';
import { isSessionEnded } from '../shell-contract';
import { QivveraLoader } from '../shared/QivveraLoader';
import { SignInBrand } from './SignInStory';

/**
 * Sign-in. `signIn` opens the session and draws the workspace; while it runs the button is disabled.
 * An error is shown unless the API client already replaced this view (ended or stale session).
 *
 * The form is the same as before (email and password, both required, a show/hide toggle for the password); the
 * page around it is the brand side (SignInStory.tsx) and a card with a moving border. Only the sign-in methods the
 * server offers are shown: there is no SSO, password reset or "keep me signed in". Styles: static/theme.css (Sign-in).
 */
export function SignInPage({ error, signIn }: { error: string; signIn: (fields: Record<string, string>) => Promise<void> }) {
  const [message, setMessage] = useState(error);
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [capsLock, setCapsLock] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
    setBusy(true);
    try {
      await signIn(fields);
    } catch (failure) {
      if (!isSessionEnded(failure)) setMessage((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const caps = (event: KeyboardEvent<HTMLInputElement>) => setCapsLock(event.getModifierState('CapsLock'));

  return (
    <main className="signin" id="main">
      <SignInBrand />
      <section className="signin-panel">
        <div className="signin-card">
          <form id="login-form" onSubmit={event => void submit(event)}>
            <h2>Welcome to Qivvera</h2>
            <p className="signin-sub">Sign in to organize applications, changes, and assurance obligations.</p>
            <div className="form-error" role="alert">{message}</div>
            <div className="signin-field">
              <input id="email" name="email" type="email" placeholder=" " autoComplete="username" required />
              <svg className="signin-field-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 7l9 6 9-6" /></svg>
              <label htmlFor="email">Email address</label>
              <span className="signin-valid" aria-hidden="true"><svg viewBox="0 0 12 12"><path d="M2 6.5l2.5 2.5L10 3.5" /></svg></span>
            </div>
            <div className="signin-field">
              <input id="password" name="password" type={passwordVisible ? 'text' : 'password'} placeholder=" " autoComplete="current-password"
                maxLength={256} required onKeyUp={caps} onKeyDown={caps} />
              <svg className="signin-field-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
              <label htmlFor="password">Password</label>
              <button type="button" className="signin-eye" id="toggle-password" aria-label={passwordVisible ? 'Hide password' : 'Show password'}
                aria-pressed={passwordVisible} onClick={() => setPasswordVisible(visible => !visible)}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /><path className="slash" d="M3 3l18 18" /></svg>
              </button>
            </div>
            <p className={`signin-caps${capsLock ? ' show' : ''}`} role="status">{capsLock ? 'Caps Lock is on.' : ''}</p>
            <button className="signin-submit" type="submit" disabled={busy}>
              {busy
                ? <span className="signin-submit-label" key="busy"><QivveraLoader size={16} tone="current" />Signing in…</span>
                : <span className="signin-submit-label" key="idle">Open workspace <span className="signin-arrow" aria-hidden="true">→</span></span>}
            </button>
            <div className="signin-note">
              <p className="signin-note-tag"><em>Increment 10</em>Assurance workflow improvements</p>
              <p>Review requirements, run supported checks, and inspect scope-bound conclusions. Use non-sensitive review data. For access or password help, contact the workspace operator who provided your account.</p>
            </div>
          </form>
        </div>
      </section>
    </main>
  );
}
