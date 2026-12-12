/**
 * The theme a person chose, kept in this browser under one key. `applyStoredTheme` runs once at start-up, before the
 * first render, so a page reloaded in the dark theme does not flash light first; the sidebar's SunMoonThemeToggle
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
