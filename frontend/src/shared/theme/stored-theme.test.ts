import { afterEach, describe, expect, it } from 'vitest';
import { THEME_STORAGE_KEY, applyStoredTheme } from './stored-theme';

afterEach(() => {
  document.documentElement.classList.remove('dark');
  localStorage.clear();
});

describe('applyStoredTheme', () => {
  it('turns the dark theme on before the first paint when it was chosen', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    applyStoredTheme();
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });

  it('stays light when light, nothing or something else is stored', () => {
    for (const stored of ['light', null, 'sepia']) {
      if (stored === null) localStorage.removeItem(THEME_STORAGE_KEY);
      else localStorage.setItem(THEME_STORAGE_KEY, stored);
      document.documentElement.classList.add('dark');
      applyStoredTheme();
      expect(document.documentElement.classList.contains('dark')).toBe(false);
    }
  });

  it('stays light when the browser refuses storage', () => {
    const refusing = { getItem: () => { throw new Error('SecurityError'); } };
    applyStoredTheme(refusing);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });
});
