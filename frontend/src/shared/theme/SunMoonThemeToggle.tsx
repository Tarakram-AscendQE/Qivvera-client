/**
 * A round light/dark theme switch: the moon sets and the sun rises along one arc (or the reverse), over a night or
 * day sky in the brand's navy and blue. Adapted from the 21st.dev "sun-moon-theme-toggle" to this codebase's rules:
 * no Tailwind or icon package (the sun and moon are drawn here), and no inline styles or injected <style> under the
 * strict CSP. The resting look, the sky, the twinkling stars and the page colour fade are classes in static/theme.css
 * ("Theme toggle"); only the arc flight runs from script, through the Web Animations API, which the CSP allows.
 *
 * It follows the shadcn convention of a `dark` class on <html>. With reduced motion, or where the Web Animations API
 * is missing (as in tests), the theme switches at once. The label names the theme a press switches to.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ButtonHTMLAttributes, MouseEvent, Ref } from 'react';

export type SunMoonTheme = 'light' | 'dark';

export interface SunMoonThemeToggleProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'children' | 'style'> {
  /** Controlled theme. Leave it out to let the toggle manage it. */
  readonly theme?: SunMoonTheme;
  /** The theme when nothing is stored and `syncDocument` is off. */
  readonly defaultTheme?: SunMoonTheme;
  /** Called with the next theme on every switch. */
  readonly onThemeChange?: (theme: SunMoonTheme) => void;
  /** Follow and set the `dark` class on <html>, fading the page colours during the swap. */
  readonly syncDocument?: boolean;
  /** Remember the choice in localStorage under this key. */
  readonly storageKey?: string;
  /** 32, 40 or 50 pixels across. */
  readonly size?: 'sm' | 'md' | 'lg';
  /** Paint the night and day sky inside the button. */
  readonly sky?: boolean;
  /** React 19 passes `ref` as an ordinary prop. */
  readonly ref?: Ref<HTMLButtonElement>;
}

interface CelestialBody { readonly side: -1 | 1; readonly spin: number }

const MOON: CelestialBody = { side: -1, spin: 25 };
const SUN: CelestialBody = { side: 1, spin: 120 };
// The whole swap in milliseconds. The page fade in theme.css (`html.theme-fading`) uses the same length.
const SWAP_MS = 1740;
const ARC_RADIUS = 115;
const QUARTER_TURN = Math.PI / 2;
const KEYFRAME_STEPS = 30;
const SKY_EASING = 'cubic-bezier(0.65, 0, 0.35, 1)';
const STAR_COUNT = 6;

let fadeTimer = 0;

// Both bodies ride one circle centred below the button, like a sky dome: angle 0 is the middle of the button and a
// quarter turn is past its lower corner.
const arcPoint = (side: number, angle: number) =>
  ({ x: side * ARC_RADIUS * Math.sin(angle), y: ARC_RADIUS * (1 - Math.cos(angle)) });

const easeInCubic = (t: number) => t * t * t;

const easeOutBack = (t: number) => {
  const overshoot = 1.4;
  return 1 + (overshoot + 1) * (t - 1) ** 3 + overshoot * (t - 1) ** 2;
};

const settingKeyframes = ({ side, spin }: CelestialBody): Keyframe[] =>
  Array.from({ length: KEYFRAME_STEPS + 1 }, (_, step) => {
    const t = step / KEYFRAME_STEPS;
    const travelled = easeInCubic(t);
    const { x, y } = arcPoint(side, travelled * QUARTER_TURN);
    return {
      offset: t,
      transform: `translate(${x}%, ${y}%) rotate(${side * spin * travelled}deg)`,
      opacity: t < 0.55 ? 1 : (1 - t) / 0.45,
    };
  });

const risingKeyframes = ({ side, spin }: CelestialBody): Keyframe[] =>
  Array.from({ length: KEYFRAME_STEPS + 1 }, (_, step) => {
    const t = step / KEYFRAME_STEPS;
    const remaining = 1 - easeOutBack(t);
    const { x, y } = arcPoint(side, remaining * QUARTER_TURN);
    return {
      offset: t,
      transform: `translate(${x}%, ${y}%) rotate(${side * spin * remaining}deg) scale(${1 - 0.28 * remaining})`,
      opacity: Math.min(1, t / 0.3),
    };
  });

const KEYFRAMES = {
  moonSets: settingKeyframes(MOON),
  moonRises: risingKeyframes(MOON),
  sunSets: settingKeyframes(SUN),
  sunRises: risingKeyframes(SUN),
};

const motionAllowed = () => typeof matchMedia === 'function' && !matchMedia('(prefers-reduced-motion: reduce)').matches;

const readDocumentTheme = (): SunMoonTheme => (document.documentElement.classList.contains('dark') ? 'dark' : 'light');

const isTheme = (value: string | null): value is SunMoonTheme => value === 'light' || value === 'dark';

// The fade is a class rather than an injected <style>, which the CSP would refuse. It is removed after the swap so
// ordinary hover transitions are not slowed.
function applyDocumentTheme(theme: SunMoonTheme): void {
  const root = document.documentElement;
  if (motionAllowed()) {
    root.classList.add('theme-fading');
    window.clearTimeout(fadeTimer);
    fadeTimer = window.setTimeout(() => root.classList.remove('theme-fading'), SWAP_MS + 100);
  }
  root.classList.toggle('dark', theme === 'dark');
}

interface SwapParts {
  readonly moon: HTMLElement | null;
  readonly sun: HTMLElement | null;
  readonly night: HTMLElement | null;
  readonly day: HTMLElement | null;
}

function swapBodies(parts: SwapParts, flight: { current: Animation[] }, next: SunMoonTheme): void {
  // A second press mid-flight asks for the previous theme, which is the running swap played backwards from here.
  if (flight.current.length > 0) {
    for (const animation of flight.current) animation.reverse();
    return;
  }
  const { moon, sun, night, day } = parts;
  if (!moon || !sun || typeof moon.animate !== 'function' || !motionAllowed()) return;
  const toLight = next === 'light';
  const setting = (toLight ? moon : sun).animate(toLight ? KEYFRAMES.moonSets : KEYFRAMES.sunSets, {
    duration: SWAP_MS * 0.65,
    fill: 'both',
  });
  const rising = (toLight ? sun : moon).animate(toLight ? KEYFRAMES.sunRises : KEYFRAMES.moonRises, {
    duration: SWAP_MS * 0.64,
    delay: SWAP_MS * 0.36,
    fill: 'both',
  });
  const pair = [setting, rising];
  if (night && day) {
    const skyOptions: KeyframeAnimationOptions = { duration: SWAP_MS, easing: SKY_EASING, fill: 'both' };
    pair.push(
      night.animate([{ opacity: toLight ? 1 : 0 }, { opacity: toLight ? 0 : 1 }], skyOptions),
      day.animate([{ opacity: toLight ? 0 : 1 }, { opacity: toLight ? 1 : 0 }], skyOptions),
    );
  }
  flight.current = pair;
  // When the flight ends the animations are cancelled, and the resting classes for the new theme take over.
  Promise.all(pair.map(animation => animation.finished)).then(
    () => {
      if (flight.current !== pair) return;
      flight.current = [];
      for (const animation of pair) animation.cancel();
    },
    (error: unknown) => {
      if (!(error instanceof DOMException && error.name === 'AbortError')) throw error;
    },
  );
}

const MoonIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" fill="currentColor" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
  </svg>
);

const SunIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
  </svg>
);

export function SunMoonThemeToggle({
  theme: controlledTheme,
  defaultTheme = 'light',
  onThemeChange,
  syncDocument = true,
  storageKey,
  size = 'md',
  sky = true,
  ref,
  className,
  onClick,
  ...rest
}: SunMoonThemeToggleProps) {
  const isControlled = controlledTheme !== undefined;
  const [internalTheme, setInternalTheme] = useState<SunMoonTheme>(defaultTheme);
  const [mounted, setMounted] = useState(false);
  const theme = controlledTheme ?? internalTheme;
  const moonRef = useRef<HTMLSpanElement>(null);
  const sunRef = useRef<HTMLSpanElement>(null);
  const nightRef = useRef<HTMLSpanElement>(null);
  const dayRef = useRef<HTMLSpanElement>(null);
  const flight = useRef<Animation[]>([]);
  const committed = useRef({ theme, mounted });
  const initialized = useRef(false);

  // Read the starting theme once: a stored choice first, then the page, then the default. A stored value that is
  // not a theme is ignored.
  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    if (!isControlled) {
      const stored = storageKey ? localStorage.getItem(storageKey) : null;
      const initial = isTheme(stored) ? stored : syncDocument ? readDocumentTheme() : defaultTheme;
      setInternalTheme(initial);
      if (syncDocument && initial !== readDocumentTheme()) document.documentElement.classList.toggle('dark', initial === 'dark');
    }
    setMounted(true);
  }, [isControlled, defaultTheme, storageKey, syncDocument]);

  // Another control (or another toggle) may change the page's theme; follow it.
  useEffect(() => {
    if (!syncDocument || isControlled) return undefined;
    const observer = new MutationObserver(() => setInternalTheme(readDocumentTheme()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, [syncDocument, isControlled]);

  useLayoutEffect(() => {
    const before = committed.current;
    committed.current = { theme, mounted };
    if (before.mounted && before.theme !== theme) {
      swapBodies({ moon: moonRef.current, sun: sunRef.current, night: nightRef.current, day: dayRef.current }, flight, theme);
    }
  }, [theme, mounted]);

  useEffect(() => {
    const pending = flight;
    return () => {
      for (const animation of pending.current) animation.cancel();
    };
  }, []);

  const toggle = (event: MouseEvent<HTMLButtonElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    const next: SunMoonTheme = theme === 'dark' ? 'light' : 'dark';
    if (!isControlled) setInternalTheme(next);
    if (storageKey) localStorage.setItem(storageKey, next);
    if (syncDocument) applyDocumentTheme(next);
    onThemeChange?.(next);
  };

  const classes = ['theme-toggle', `size-${size}`, mounted ? 'is-ready' : '', sky ? 'has-sky' : '', className ?? '']
    .filter(Boolean)
    .join(' ');

  return (
    <button
      {...rest}
      ref={ref}
      type="button"
      className={classes}
      data-state={theme}
      aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
      onClick={toggle}
    >
      {sky && (
        <>
          <span ref={nightRef} className="theme-sky theme-sky-night" aria-hidden="true">
            {Array.from({ length: STAR_COUNT }, (_, index) => <span key={index} className="theme-star" />)}
          </span>
          <span ref={dayRef} className="theme-sky theme-sky-day" aria-hidden="true" />
        </>
      )}
      <span ref={moonRef} className="theme-body theme-moon" aria-hidden="true"><MoonIcon /></span>
      <span ref={sunRef} className="theme-body theme-sun" aria-hidden="true"><SunIcon /></span>
    </button>
  );
}
