import { createRoot } from 'react-dom/client';
import { createLoadingGate, PAGE_TIMING, type LoadingGate } from './loading-gate';
import { QivveraLoading } from './QivveraLoader';

/**
 * The loader between pages: while a route reads its data, the current page stays put under a light veil
 * with the Q loader over the content area. It shows only if the page takes longer than PAGE_TIMING.delayMs,
 * and then for at least PAGE_TIMING.minimumMs, so fast navigation never flickers.
 */
export function createRouteLoading(host: HTMLElement = document.body): LoadingGate {
  const container = document.createElement('div');
  host.appendChild(container);
  const root = createRoot(container);
  const draw = (visible: boolean) => root.render(
    <div className={`qv-route-loading${visible ? ' is-visible' : ''}`} aria-hidden={visible ? undefined : true}>
      {visible ? <QivveraLoading text="Loading…" /> : null}
    </div>
  );
  draw(false);
  return createLoadingGate(draw, PAGE_TIMING);
}

/** Resolves once `ms` have passed since the page started loading, so the first loader is not a flash. */
export function untilPageAge(ms: number, now: () => number = () => performance.now()): Promise<void> {
  const remaining = ms - now();
  return remaining > 0 ? new Promise(resolve => setTimeout(resolve, remaining)) : Promise.resolve();
}
