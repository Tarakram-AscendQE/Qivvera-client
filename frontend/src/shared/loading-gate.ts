import { useEffect, useRef, useState } from 'react';

/**
 * When a loader may show, so fast work never flickers one on and off:
 * - it appears only if the work is still going after `delayMs` (fast work shows nothing at all);
 * - once it has appeared it stays for at least `minimumMs`, even if the work ends sooner.
 */
export interface LoadingTiming {
  readonly delayMs: number;
  readonly minimumMs: number;
}
/** Between pages: most views draw in well under 200 ms and should not show a loader at all. */
export const PAGE_TIMING: LoadingTiming = { delayMs: 180, minimumMs: 500 };
/** A panel already showing its loader: no delay, but no flash either. */
export const PANEL_TIMING: LoadingTiming = { delayMs: 0, minimumMs: 450 };

export interface Clock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
const realClock: Clock = {
  now: () => performance.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

export interface LoadingGate {
  /** Work started (again). */
  start(): void;
  /** Work finished. The loader goes once its minimum time is up. */
  stop(): void;
  /** Hides at once and forgets any timer (the page or panel is going away). */
  dispose(): void;
}

/** Calls `onChange(true|false)` when the loader should appear or go, following `timing`. */
export function createLoadingGate(onChange: (visible: boolean) => void, timing: LoadingTiming, clock: Clock = realClock): LoadingGate {
  let visible = false, shownAt = 0, timer: unknown = null;
  const clear = () => { if (timer !== null) clock.clearTimeout(timer); timer = null; };
  const show = () => { timer = null; visible = true; shownAt = clock.now(); onChange(true); };
  const hide = () => { timer = null; if (visible) { visible = false; onChange(false); } };
  return {
    start() {
      clear();
      if (visible) return;
      if (timing.delayMs <= 0) show();
      else timer = clock.setTimeout(show, timing.delayMs);
    },
    stop() {
      clear();
      if (!visible) return;
      const remaining = timing.minimumMs - (clock.now() - shownAt);
      if (remaining > 0) timer = clock.setTimeout(hide, remaining);
      else hide();
    },
    dispose() { clear(); hide(); }
  };
}

/**
 * React: whether a loader should show while `busy`, with the same timing rules. With PANEL_TIMING it is
 * true from the first render of a busy panel, and stays true for the minimum time after the work ends.
 */
export function useLoadingVisible(busy: boolean, timing: LoadingTiming = PANEL_TIMING): boolean {
  const [visible, setVisible] = useState(busy && timing.delayMs <= 0);
  const gate = useRef<LoadingGate | null>(null);
  gate.current ??= createLoadingGate(setVisible, timing);
  useEffect(() => {
    if (busy) gate.current!.start();
    else gate.current!.stop();
  }, [busy]);
  useEffect(() => () => gate.current?.dispose(), []);
  return visible;
}
