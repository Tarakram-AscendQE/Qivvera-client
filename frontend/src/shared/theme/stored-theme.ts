/**
 * The theme a person chose, kept in this browser under one key. `applyStoredTheme` runs once at start-up, before the
 * first render, so a page reloaded in the dark theme does not flash light first; the account menu's Theme item
 * reads and writes the same key afterwards. A stored value that is not a theme, or storage the browser refuses,
 * means the light theme: this is a display preference, so there is nothing to fail closed on.
 */
export const THEME_STORAGE_KEY = 'qivvera-theme';

export function applyStoredTheme(storage: Pick<Storage, 'getItem'> = localStorage): void {
  let stored: string | null = null;
  try {
    stored = storage.getItem(THEME_STORAGE_KEY);
  } catch {
    stored = null;
  }
  document.documentElement.classList.toggle('dark', stored === 'dark');
}

export type StoredTheme = 'light' | 'dark';

/** The theme on screen now (the `dark` class on <html>). */
export function currentTheme(): StoredTheme {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

/**
 * Shows a theme and remembers it under THEME_STORAGE_KEY (the account menu's Theme item). If the browser refuses
 * storage, the theme still changes for this visit.
 */
export function setStoredTheme(theme: StoredTheme, storage: Pick<Storage, 'setItem'> = localStorage): void {
  document.documentElement.classList.toggle('dark', theme === 'dark');
  try {
    storage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Not remembered; the switch still applies to this page.
  }
}

/** What transitionTheme needs of the document: the page root, and the View Transitions API where the browser has it. */
export interface ThemeStage {
  readonly documentElement: HTMLElement;
  readonly startViewTransition?: (update: () => void) => { readonly finished: Promise<unknown> };
}

const prefersReducedMotion = (): boolean => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Switches the theme with a wave: the browser snapshots the page, the switch runs (`render` lets React draw what
 * depends on the theme in the same step), and the new theme is revealed in a circle growing from the top-right corner,
 * where the account menu's Theme item is (the `theme-wave` keyframes in theme.css; CSS only, so the strict CSP holds).
 * The `theme-wave` class marks the transition as the theme's for its duration. With reduced motion, or in a browser
 * without view transitions, the switch is immediate.
 */
export function transitionTheme(theme: StoredTheme, render: () => void, stage: ThemeStage = document, reduceMotion = prefersReducedMotion()): void {
  const apply = () => { setStoredTheme(theme); render(); };
  if (reduceMotion || typeof stage.startViewTransition !== 'function') { apply(); return; }
  const root = stage.documentElement;
  root.classList.add('theme-wave');
  const transition = stage.startViewTransition(apply);
  void transition.finished.finally(() => root.classList.remove('theme-wave'));
}
