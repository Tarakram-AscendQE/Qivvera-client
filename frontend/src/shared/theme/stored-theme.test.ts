import { afterEach, describe, expect, it, vi } from 'vitest';
import { THEME_STORAGE_KEY, applyStoredTheme, transitionTheme } from './stored-theme';

afterEach(() => {
  document.documentElement.classList.remove('dark', 'theme-wave');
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

describe('transitionTheme', () => {
  /** A document with the View Transitions API: it keeps the update until the test runs it, as the browser does after its snapshot. */
  function stage() {
    let update: (() => void) | null = null, done: () => void = () => {};
    const finished = new Promise<void>(resolve => { done = resolve; });
    const startViewTransition = vi.fn((next: () => void) => { update = next; return { finished }; });
    return { value: { documentElement: document.documentElement, startViewTransition }, run: () => update!(), finish: done, startViewTransition };
  }

  it('spreads the new theme as a wave: the switch happens inside the view transition, then the wave mark is cleared', async () => {
    const render = vi.fn();
    const wave = stage();
    transitionTheme('dark', render, wave.value, false);
    expect(wave.startViewTransition).toHaveBeenCalledTimes(1);
    expect(document.documentElement.classList.contains('theme-wave')).toBe(true);
    // The old theme is still on screen until the browser has taken its snapshot.
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    wave.run();
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(render).toHaveBeenCalledTimes(1);
    wave.finish();
    await Promise.resolve(); await Promise.resolve();
    expect(document.documentElement.classList.contains('theme-wave')).toBe(false);
  });

  it('switches at once, with no animation, for reduced motion or a browser without view transitions', () => {
    const render = vi.fn();
    const wave = stage();
    transitionTheme('dark', render, wave.value, true);
    expect(wave.startViewTransition).not.toHaveBeenCalled();
    expect([document.documentElement.classList.contains('dark'), render.mock.calls.length]).toEqual([true, 1]);
    transitionTheme('light', render, { documentElement: document.documentElement }, false);
    expect([document.documentElement.classList.contains('dark'), render.mock.calls.length]).toEqual([false, 2]);
    expect(document.documentElement.classList.contains('theme-wave')).toBe(false);
  });
});
