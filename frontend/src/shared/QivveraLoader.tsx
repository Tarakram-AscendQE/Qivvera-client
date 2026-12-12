/**
 * The Qivvera "Q" mark as a loader, in place of a spinner or plain "Loading…" text.
 *
 * Drawn as in the logo (frontend/static/logo.svg): an open ring with its gap at the lower right, and the
 * blue tail as a separate bar from inside the ring out through the gap. A faint copy stays as a track;
 * over it the ring draws clockwise from the gap, then the tail strikes out; the mark holds, then wipes
 * away in the same order. Loaders 40px and up also breathe a soft glow while the mark is whole.
 * Reduced motion shows the still mark, gently fading (qivvera-loader.css).
 *
 * Styles live in qivvera-loader.css next to this file, served as /qivvera-loader.css: the strict CSP
 * (style-src 'self') allows no inline <style>. Sizes are SVG attributes, so no inline style is needed.
 */
type Props = {
  /** Rendered width and height in px. */
  readonly size?: number;
  /** 'brand': navy ring and blue tail, as the logo. 'current': follows the text colour (buttons, pills). */
  readonly tone?: 'brand' | 'current';
  /** Announced to screen readers. Without one the loader is decorative and the text beside it says what is loading. */
  readonly label?: string;
  readonly className?: string;
};

/* Geometry from logo.svg: the ring is centred at (120, 120) with outer radius 106 and inner 78, so its
   stroke runs on radius 92 at width 28, from 66° clockwise to 24° (the gap holds the tail). The tail is
   a 28-wide bar along the 45° diagonal. index.html draws the same paths before the app loads. */
export const Q_VIEWBOX = '8 8 224 224';
export const Q_RING = 'M157.42 204.05 A92 92 0 1 1 204.05 157.42';
export const Q_TAIL = 'M162.43 162.43 L210.51 210.51';
export const Q_STROKE = 28;

export function QivveraLoader({ size = 24, tone = 'brand', label, className }: Props) {
  const a11y = label ? { role: 'status', 'aria-label': label } : { 'aria-hidden': true as const };
  const classes = ['qv-loader', tone === 'current' ? 'qv-loader--current' : '', size >= 40 ? 'qv-loader--glow' : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <span {...a11y} className={classes}>
      <svg viewBox={Q_VIEWBOX} width={size} height={size} fill="none" strokeWidth={Q_STROKE} strokeLinecap="butt" focusable="false">
        <g className="qv-loader__track">
          <path d={Q_RING} />
          <path className="qv-loader__track-tail" d={Q_TAIL} />
        </g>
        <path className="qv-loader__ring" d={Q_RING} pathLength={100} />
        <path className="qv-loader__tail" d={Q_TAIL} pathLength={100} />
      </svg>
    </span>
  );
}

/** A loader with a line of text under it, for a page or a panel that has nothing to show yet. */
export function QivveraLoading({ text, size = 48 }: { readonly text: string; readonly size?: number }) {
  return (
    <div className="qv-loading" role="status">
      <QivveraLoader size={size} />
      <span className="qv-loading__text">{text}</span>
    </div>
  );
}

export default QivveraLoader;
