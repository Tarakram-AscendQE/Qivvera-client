import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../test-utils';
import { ErrorPage } from './ErrorPages';
import { Frame } from './Frame';
import { createPageHost, type PageHost } from './page-host';
import { SignInPage } from './SignInPage';

let host: PageHost;
beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  host = createPageHost(document.querySelector('#root')!);
});
afterEach(() => host.unmount());

function Broken(): never {
  throw new Error('Invalid time value');
}

describe('page host', () => {
  it('draws synchronously and replaces the whole page, keeping no state from the previous one', () => {
    host.render(<input aria-label="Name" defaultValue="" />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'typed' } });
    host.render(<input aria-label="Name" defaultValue="" />);
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('');
  });

  it('throws a screen render error to the caller and draws the frame without the screen', () => {
    const frame = (content: React.ReactNode) => <section aria-label="frame">{content}</section>;
    expect(() => host.showScreen(<Broken />, frame)).toThrow('Invalid time value');
    expect(screen.getByRole('region', { name: 'frame' }).childNodes.length).toBe(0);
    host.showScreen(<p>Next screen</p>, frame);
    expect(screen.getByText('Next screen')).toBeTruthy();
  });
});

describe('frame', () => {
  const workspace = { capabilities: { resolutionWorkflow: true, verificationTemplates: true }, release: '0.11.0', storage: 'postgres' };

  it('marks the current page, shows only enabled sections and names the roles', () => {
    host.render(<Frame active="changes" label="Changes" email="author@example.test" roles={['AUTHOR', 'POLICY_AUTHORITY', 'VIEWER']} workspace={workspace}><p>Body</p></Frame>);
    const links = within(screen.getByRole('navigation', { name: 'Main navigation' })).getAllByRole('link').map(link => [link.textContent, link.getAttribute('aria-current')]);
    expect(links).toEqual([['Workspace', null], ['Changes', 'page'], ['Resolutions', null], ['Activity', null], ['Verification templates', null], ['Guide', null], ['Support', null]]);
    expect([...document.querySelectorAll('.nav-label')].map(label => label.textContent)).toEqual(['Work', 'Connect', 'Help']);
    expect(new Set([...document.querySelectorAll('.nav a svg')].map(svg => svg.innerHTML)).size).toBe(7);
    expect(screen.getByText('Author · Policy authority · Viewer')).toBeTruthy();
    expect(screen.getByText('AU')).toBeTruthy();
    expect(screen.getByText('Release 0.11.0 · PostgreSQL')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'How Qivvera decides' }).getAttribute('href')).toBe('#/guide');
    expect(document.querySelector('.breadcrumb')!.textContent).toBe('Qivvera   /   Changes');
    expect(document.querySelector('#main > p')!.textContent).toBe('Body');
  });

  it('leaves PR assurance out of the sidebar in the dynamic flow, and keeps it when the obligation workflow is off', () => {
    const names = () => within(screen.getByRole('navigation', { name: 'Main navigation' })).getAllByRole('link').map(link => link.textContent);
    host.render(<Frame active="overview" label="Workspace" email="author@example.test" roles={['AUTHOR']} workspace={{ ...workspace, capabilities: { prAssurance: true, obligationWorkflow: true } }}><p>Body</p></Frame>);
    expect(names()).not.toContain('PR assurance');
    expect(names()).toContain('Notifications');
    host.render(<Frame active="overview" label="Workspace" email="author@example.test" roles={['AUTHOR']} workspace={{ ...workspace, capabilities: { prAssurance: true } }}><p>Body</p></Frame>);
    expect(names()).toContain('PR assurance');
  });

  it('links the sidebar logo home; the header holds the guide, notifications and the account menu, and no search', () => {
    host.render(<Frame active="overview" label="Workspace" email="author@example.test" roles={['AUTHOR']} workspace={{ ...workspace, capabilities: { obligationWorkflow: true } }}><p>Body</p></Frame>);
    const sidebar = document.getElementById('sidebar')!;
    const home = within(sidebar).getByRole('link', { name: 'Qivvera home' });
    expect(home.getAttribute('href')).toBe('#/overview');
    expect(within(home).getByRole('img', { name: 'QIVVERA' })).toBeTruthy();
    expect(within(sidebar).queryByRole('button', { name: /theme/i })).toBeNull();
    const header = screen.getByRole('banner');
    expect(within(header).queryByRole('button', { name: /Search/ })).toBeNull();
    expect(within(header).queryByRole('searchbox')).toBeNull();
    expect(within(header).getByRole('link', { name: 'How Qivvera decides' }).getAttribute('href')).toBe('#/guide');
    expect(within(header).getByRole('link', { name: 'Notifications' }).getAttribute('href')).toBe('#/notifications');
    // Sign out and the theme live in the account menu now, not loose in the header.
    expect(within(header).queryByRole('button', { name: 'Sign out' })).toBeNull();
    expect(within(header).queryByRole('menuitem', { name: 'Sign out' })).toBeNull();
  });

  it('offers notifications in the header only where the Notifications page exists', () => {
    host.render(<Frame active="overview" label="Workspace" email="author@example.test" roles={['AUTHOR']} workspace={workspace}><p>Body</p></Frame>);
    expect(within(screen.getByRole('banner')).queryByRole('link', { name: 'Notifications' })).toBeNull();
  });

  it('opens the account menu: who is signed in, the theme switch and Sign out; Escape closes it', () => {
    host.render(<Frame active="overview" label="Workspace" email="author@example.test" roles={['AUTHOR']} workspace={workspace}><p>Body</p></Frame>);
    const account = screen.getByRole('button', { name: /author@example\.test/ });
    expect(account.getAttribute('aria-haspopup')).toBe('menu');
    fireEvent.click(account);
    expect(account.getAttribute('aria-expanded')).toBe('true');
    const menu = screen.getByRole('menu', { name: 'Account' });
    expect(within(menu).getByText('Signed in as Author')).toBeTruthy();
    const theme = within(menu).getByRole('menuitem', { name: 'Theme Light' });
    expect(document.activeElement).toBe(theme);
    fireEvent.click(theme);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('qivvera-theme')).toBe('dark');
    expect(within(menu).getByRole('menuitem', { name: 'Theme Dark' })).toBeTruthy();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Theme Dark' }));
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(within(menu).getByRole('menuitem', { name: 'Sign out' }).dataset['action']).toBe('logout');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Sign out' }));
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'Account' })).toBeNull();
    expect(document.activeElement).toBe(account);
    localStorage.removeItem('qivvera-theme');
  });

  it('collapses the sidebar to icons and opens it again, keeps every link named, and remembers the choice', () => {
    localStorage.removeItem('qivvera-sidebar');
    host.render(<Frame active="changes" label="Changes" email="author@example.test" roles={['AUTHOR']} workspace={workspace}><p>Body</p></Frame>);
    const sidebar = document.getElementById('sidebar')!;
    const collapse = within(sidebar).getByRole('button', { name: 'Collapse sidebar' });
    expect([collapse.getAttribute('aria-expanded'), collapse.getAttribute('aria-controls')]).toEqual(['true', 'sidebar']);
    const nav = () => within(screen.getByRole('navigation', { name: 'Main navigation' }));
    expect(nav().getByRole('link', { name: 'Changes' }).getAttribute('title')).toBeNull();
    fireEvent.click(collapse);
    const expand = within(sidebar).getByRole('button', { name: 'Expand sidebar' });
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    expect(localStorage.getItem('qivvera-sidebar')).toBe('collapsed');
    // Icons only: each link keeps its name, and says it on hover.
    const changes = nav().getByRole('link', { name: 'Changes' });
    expect([changes.getAttribute('title'), changes.getAttribute('aria-current')]).toEqual(['Changes', 'page']);
    expect(within(sidebar).getByRole('img', { name: 'QIVVERA' })).toBeTruthy();
    // The next visit starts collapsed; opening it again is remembered too.
    host.render(<p>Elsewhere</p>);
    host.render(<Frame active="changes" label="Changes" email="author@example.test" roles={['AUTHOR']} workspace={workspace}><p>Body</p></Frame>);
    fireEvent.click(within(document.getElementById('sidebar')!).getByRole('button', { name: 'Expand sidebar' }));
    expect(within(document.getElementById('sidebar')!).getByRole('button', { name: 'Collapse sidebar' })).toBeTruthy();
    expect(localStorage.getItem('qivvera-sidebar')).toBe('open');
    localStorage.removeItem('qivvera-sidebar');
  });

  it('shows the error page with retry and support links', () => {
    host.render(<ErrorPage message="Application not found." />);
    expect(screen.getByRole('alert').textContent).toBe('Application not found.');
    expect(screen.getByRole('button', { name: 'Try again' }).dataset['action']).toBe('retry');
  });
});

describe('sign-in', () => {
  it('toggles password visibility', () => {
    host.render(<SignInPage error="" signIn={vi.fn()} />);
    const toggle = screen.getByRole('button', { name: 'Show password' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    expect((screen.getByLabelText('Password') as HTMLInputElement).type).toBe('text');
    expect([toggle.getAttribute('aria-label'), toggle.getAttribute('aria-pressed')]).toEqual(['Hide password', 'true']);
    fireEvent.click(toggle);
    expect((screen.getByLabelText('Password') as HTMLInputElement).type).toBe('password');
  });

  it('keeps the same form: one heading, the two labelled fields, and no sign-in methods the server does not offer', () => {
    host.render(<SignInPage error="" signIn={vi.fn()} />);
    expect(screen.getByRole('heading', { level: 2, name: 'Welcome to Qivvera' })).toBeTruthy();
    expect([(screen.getByLabelText('Email address') as HTMLInputElement).required, (screen.getByLabelText('Password') as HTMLInputElement).required]).toEqual([true, true]);
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByText(/SSO|Forgot password|Keep me signed in/)).toBeNull();
    // The workflow illustration is decoration: hidden from assistive technology, never a form control.
    const story = [...document.querySelectorAll('[data-story]')];
    expect(story.length).toBe(3);
    expect(story.map(part => [part.getAttribute('aria-hidden'), part.querySelectorAll('input, button, a').length])).toEqual(story.map(() => ['true', 0]));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Confidence needs more than a green pipeline.');
    // The Increment 10 announcement is gone everywhere (the badge under the logo and the tag in the card's note); the
    // note keeps its access and password help.
    expect(document.body.textContent).not.toMatch(/Increment 10|Assurance workflow improvements/i);
    expect(screen.queryByText('New')).toBeNull();
    expect(screen.getByText(/For access or password help, contact the workspace operator/)).toBeTruthy();
  });

  it('says when Caps Lock is on while typing the password', () => {
    host.render(<SignInPage error="" signIn={vi.fn()} />);
    const password = screen.getByLabelText('Password');
    fireEvent.keyUp(password, { key: 'a', modifierCapsLock: true });
    expect(screen.getByRole('status').textContent).toBe('Caps Lock is on.');
    fireEvent.keyUp(password, { key: 'a', modifierCapsLock: false });
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('disables the button while signing in and shows a failure', async () => {
    const attempt = deferred<void>();
    const signIn = vi.fn(() => attempt.promise);
    host.render(<SignInPage error="Your session ended. Please sign in again." signIn={signIn} />);
    expect(screen.getByRole('alert').textContent).toBe('Your session ended. Please sign in again.');
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'a@example.test' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
    fireEvent.submit(document.querySelector('#login-form')!);
    const button = document.querySelector<HTMLButtonElement>('[type=submit]')!;
    expect([button.disabled, button.textContent]).toEqual([true, 'Signing in…']);
    expect(signIn).toHaveBeenCalledWith({ email: 'a@example.test', password: 'secret' });
    attempt.reject(new Error('Email or password is incorrect.'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Email or password is incorrect.'));
    expect([button.disabled, button.textContent]).toEqual([false, 'Open workspace →']);
  });

  it('shows nothing when the session ended while signing in, because the API client already redrew the page', async () => {
    host.render(<SignInPage error="" signIn={() => Promise.reject(Object.assign(new Error('stale'), { staleSession: true }))} />);
    fireEvent.submit(document.querySelector('#login-form')!);
    await waitFor(() => expect(document.querySelector<HTMLButtonElement>('[type=submit]')!.disabled).toBe(false));
    expect(screen.getByRole('alert').textContent).toBe('');
  });
});
