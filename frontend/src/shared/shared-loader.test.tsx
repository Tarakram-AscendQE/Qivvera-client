import { act, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLoadingGate, PAGE_TIMING, useLoadingVisible, type Clock } from './loading-gate';
import { QivveraLoader, QivveraLoading, Q_RING, Q_TAIL, Q_VIEWBOX } from './QivveraLoader';
import html from '../../static/index.html?raw';

/** A clock the test moves by hand. */
function manualClock() {
  let now = 0, next = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock: Clock = {
    now: () => now,
    setTimeout: (run, ms) => { const id = next++; timers.set(id, { at: now + ms, run }); return id; },
    clearTimeout: id => { timers.delete(id as number); }
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at <= now) { timers.delete(id); timer.run(); }
    }
  };
  return { clock, advance };
}

describe('loading gate: a loader never flickers', () => {
  it('fast work shows nothing at all', () => {
    const { clock, advance } = manualClock(), seen: boolean[] = [];
    const gate = createLoadingGate(v => seen.push(v), PAGE_TIMING, clock);
    gate.start();
    advance(120);
    gate.stop();
    advance(1000);
    expect(seen).toEqual([]);
  });

  it('slow work shows the loader after the delay, and it stays for the minimum time once shown', () => {
    const { clock, advance } = manualClock(), seen: boolean[] = [];
    const gate = createLoadingGate(v => seen.push(v), PAGE_TIMING, clock);
    gate.start();
    advance(PAGE_TIMING.delayMs);
    expect(seen).toEqual([true]);
    advance(50);
    gate.stop(); // done 50 ms after it appeared
    advance(PAGE_TIMING.minimumMs - 60);
    expect(seen).toEqual([true]);
    advance(10);
    expect(seen).toEqual([true, false]);
  });

  it('new work while the loader is up keeps it up; dispose hides it at once', () => {
    const { clock, advance } = manualClock(), seen: boolean[] = [];
    const gate = createLoadingGate(v => seen.push(v), { delayMs: 0, minimumMs: 400 }, clock);
    gate.start();
    gate.stop();
    advance(100);
    gate.start(); // the next page started before the loader went
    advance(1000);
    expect(seen).toEqual([true]);
    gate.dispose();
    expect(seen).toEqual([true, false]);
  });
});

describe('useLoadingVisible', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('shows from the first render of a busy panel and keeps the loader for the minimum time after the work ends', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { result, rerender } = renderHook(({ busy }) => useLoadingVisible(busy, { delayMs: 0, minimumMs: 450 }), { initialProps: { busy: true } });
    expect(result.current).toBe(true);
    rerender({ busy: false });
    expect(result.current).toBe(true);
    act(() => { vi.advanceTimersByTime(449); });
    expect(result.current).toBe(true);
    act(() => { vi.advanceTimersByTime(1); });
    expect(result.current).toBe(false);
  });
});

describe('QivveraLoader', () => {
  it('is decorative by default: hidden from screen readers and adds no text', () => {
    const { container } = render(<QivveraLoader />);
    const loader = container.querySelector('.qv-loader')!;
    expect(loader.getAttribute('aria-hidden')).toBe('true');
    expect(loader.textContent).toBe('');
    expect(loader.querySelector('svg')!.getAttribute('width')).toBe('24');
  });

  it('with a label it is a status; it follows the text colour in buttons and glows when large', () => {
    const { getByRole, container } = render(<><QivveraLoader label="Loading the change" size={56} /><QivveraLoader tone="current" size={14} /></>);
    expect(getByRole('status').getAttribute('aria-label')).toBe('Loading the change');
    const [large, small] = container.querySelectorAll('.qv-loader');
    expect(large!.className).toContain('qv-loader--glow');
    expect(small!.className).toContain('qv-loader--current');
    expect(small!.className).not.toContain('qv-loader--glow');
  });

  it('QivveraLoading says what is loading under the mark', () => {
    const { getByRole } = render(<QivveraLoading text="Loading activity…" />);
    expect(getByRole('status').textContent).toBe('Loading activity…');
  });

  it('index.html draws the same Q before the app loads, and links the loader styles', () => {
    expect(html).toContain(`viewBox="${Q_VIEWBOX}"`);
    expect(html.split(`d="${Q_RING}"`)).toHaveLength(3); // track + drawn ring
    expect(html.split(`d="${Q_TAIL}"`)).toHaveLength(3); // track + drawn tail
    expect(html).toContain('<link rel="stylesheet" href="/qivvera-loader.css">');
    expect(html).toContain('Opening workspace…');
  });
});
