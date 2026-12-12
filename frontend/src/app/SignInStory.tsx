import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Logo } from './Logo';

/**
 * The sign-in page's brand side: the wordmark, the headline and its lede (read by everyone), and decoration hidden
 * from assistive technology (aria-hidden, marked data-story): an evidence network drawn on a canvas that lights up
 * around the pointer, a sample change card whose four requirements are checked one by one, and the Qivvera workflow
 * (change → obligations → evidence → gaps → disposition) lit in step with the card. The card's change and
 * requirements are a fixed illustration, not records. The animation state lives here, so the form never redraws.
 *
 * Strict CSP (style-src 'self'): nothing here sets an inline style. The network and the pointer spotlight are
 * pixels on the canvas; every other motion is a CSS class change with its keyframes in static/theme.css. With
 * reduced motion (or no matchMedia, as in tests) the story shows its finished state and the network stays still.
 */

type NodeState = '' | 'on' | 'warn';
type RowState = 'pending' | 'ok' | 'gap';

interface StoryFrame {
  readonly nodes: readonly NodeState[];
  /** Per segment: '' empty, 'firing' (the beam runs and the line fills), 'filled'. */
  readonly segments: readonly ('' | 'firing' | 'filled')[];
  readonly rows: readonly RowState[];
  readonly active: number | null;
  /** How long this frame shows, in milliseconds. */
  readonly ms: number;
}

const REQUIREMENTS: readonly (readonly [string, string, RowState])[] = [
  ['REQ-142', 'Idempotency key enforced', 'ok'],
  ['REQ-157', 'Audit trail on every retry', 'ok'],
  ['REQ-163', 'Backoff under 30s on card rails', 'gap'],
  ['REQ-170', 'No card data in logs', 'ok'],
];
const STEPS = ['Change', 'Obligations', 'Evidence', 'Gaps', 'Disposition'] as const;
const BEAM_MS = 650;

/** The story as frames: light the change, carry it to obligations and evidence, check each requirement, end on the disposition. */
export function storyFrames(): readonly StoryFrame[] {
  const frames: StoryFrame[] = [];
  let nodes: NodeState[] = ['on', '', '', '', ''];
  let segments: ('' | 'firing' | 'filled')[] = ['', '', '', ''];
  let rows: RowState[] = REQUIREMENTS.map(() => 'pending');
  const push = (ms: number, active: number | null = null) => frames.push({ nodes: [...nodes], segments: [...segments], rows: [...rows], active, ms });
  const fire = (segment: number, node: number, state: NodeState = 'on') => {
    segments[segment] = 'firing'; push(BEAM_MS);
    segments[segment] = 'filled'; nodes[node] = state;
  };
  push(700);
  fire(0, 1); push(400);
  fire(1, 2);
  REQUIREMENTS.forEach(([, , result], index) => {
    push(800, index);
    rows = rows.map((row, at) => (at === index ? result : row));
    if (result === 'gap') fire(2, 3, 'warn');
  });
  push(500);
  fire(3, 4); push(3600);
  // Start over from nothing lit.
  nodes = ['', '', '', '', '']; segments = ['', '', '', '']; rows = REQUIREMENTS.map(() => 'pending');
  return frames;
}

const motionAllowed = () => typeof matchMedia === 'function' && !matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Plays the frames in a loop; with reduced motion, the last (finished) frame only. */
function useStory(): StoryFrame {
  const frames = useRef(storyFrames()).current;
  const [index, setIndex] = useState(() => (motionAllowed() ? 0 : frames.length - 1));
  useEffect(() => {
    if (!motionAllowed()) return undefined;
    const timer = setTimeout(() => setIndex(at => (at + 1) % frames.length), frames[index]?.ms ?? 1000);
    return () => clearTimeout(timer);
  }, [index, frames]);
  return frames[index] ?? frames[frames.length - 1]!;
}

/** Drifting points joined by faint links, brighter near the pointer, with a soft blue spotlight that follows it. */
function EvidenceNetwork({ host }: { host: RefObject<HTMLElement | null> }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const area = host.current, element = canvas.current;
    if (!area || !element || typeof matchMedia !== 'function') return undefined;
    const context = element.getContext('2d');
    if (!context) return undefined;
    const still = !motionAllowed();
    let width = 0, height = 0, frame = 0;
    let points: { x: number; y: number; vx: number; vy: number; r: number }[] = [];
    const pointer = { x: -999, y: -999 }, light = { x: 0, y: 0 };
    const size = () => {
      const box = area.getBoundingClientRect(), ratio = devicePixelRatio || 1;
      width = box.width; height = box.height;
      element.width = width * ratio; element.height = height * ratio;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      light.x = width * .35; light.y = height * .55;
      points = Array.from({ length: Math.round(width * height / 16000) }, () => ({ x: Math.random() * width, y: Math.random() * height,
        vx: (Math.random() - .5) * .25, vy: (Math.random() - .5) * .25, r: Math.random() * 1.6 + .6 }));
    };
    const draw = () => {
      context.clearRect(0, 0, width, height);
      // The spotlight eases toward the pointer (or rests left of centre).
      const target = pointer.x < 0 ? { x: width * .35, y: height * .55 } : pointer;
      light.x += (target.x - light.x) * .08; light.y += (target.y - light.y) * .08;
      const glow = context.createRadialGradient(light.x, light.y, 0, light.x, light.y, 310);
      glow.addColorStop(0, 'rgba(61,92,255,.28)'); glow.addColorStop(.62, 'rgba(61,92,255,0)');
      context.fillStyle = glow; context.fillRect(0, 0, width, height);
      for (const p of points) {
        if (!still) { p.x += p.vx; p.y += p.vy; }
        if (p.x < 0 || p.x > width) p.vx *= -1;
        if (p.y < 0 || p.y > height) p.vy *= -1;
      }
      points.forEach((a, i) => {
        for (const b of points.slice(i + 1)) {
          const distance = Math.hypot(a.x - b.x, a.y - b.y);
          if (distance < 120) {
            context.strokeStyle = `rgba(120,150,255,${(1 - distance / 120) * .25})`; context.lineWidth = 1;
            context.beginPath(); context.moveTo(a.x, a.y); context.lineTo(b.x, b.y); context.stroke();
          }
        }
        const near = Math.hypot(a.x - pointer.x, a.y - pointer.y) < 160;
        context.fillStyle = near ? 'rgba(95,212,255,.95)' : 'rgba(170,190,255,.6)';
        context.beginPath(); context.arc(a.x, a.y, a.r + (near ? 1 : 0), 0, Math.PI * 2); context.fill();
      });
      if (!still) frame = requestAnimationFrame(draw);
    };
    const move = (event: PointerEvent) => { const box = area.getBoundingClientRect(); pointer.x = event.clientX - box.left; pointer.y = event.clientY - box.top; if (still) draw(); };
    const leave = () => { pointer.x = pointer.y = -999; if (still) draw(); };
    const resize = () => { size(); if (still) draw(); };
    size(); draw();
    area.addEventListener('pointermove', move); area.addEventListener('pointerleave', leave); addEventListener('resize', resize);
    return () => { cancelAnimationFrame(frame); area.removeEventListener('pointermove', move); area.removeEventListener('pointerleave', leave); removeEventListener('resize', resize); };
  }, [host]);
  return <canvas ref={canvas} className="signin-net" data-story="" aria-hidden="true" />;
}

const Check = () => <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6.5l2.5 2.5L10 3.5" /></svg>;
const Alert = () => <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6 2.5v4.2M6 9.2h.01" /></svg>;
const ICONS: Readonly<Record<(typeof STEPS)[number], ReactNode>> = {
  Change: <><circle cx="6" cy="6" r="2.5" /><circle cx="18" cy="18" r="2.5" /><path d="M6 8.5v4a4 4 0 0 0 4 4h5.5" /></>,
  Obligations: <><path d="M9 6h11M9 12h11M9 18h11" /><path d="M4 6h.01M4 12h.01M4 18h.01" /></>,
  Evidence: <><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5M9 14l2 2 4-4" /></>,
  Gaps: <><path d="M12 3l9.5 17h-19z" /><path d="M12 10v4M12 17.5h.01" /></>,
  Disposition: <><path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" /><path d="M9 12l2 2 4-4" /></>,
};

/** The sample change card: four requirements, each checked in turn, and how many have evidence. */
function LiveCard({ frame }: { frame: StoryFrame }) {
  const verified = frame.rows.filter(row => row === 'ok').length;
  return (
    <div className="signin-live" data-story="" aria-hidden="true">
      <div className="signin-live-head"><span><b>CHG-2481</b> Payments retry policy</span><span><span className="signin-ticker">{verified}</span> / 4 verified</span></div>
      <div className="signin-bar"><i className={`w${verified}`} /></div>
      {REQUIREMENTS.map(([id, text], index) => {
        const state = frame.rows[index] ?? 'pending';
        return (
          <div className={`signin-row${frame.active === index ? ' active' : ''}`} key={id}>
            <span className="signin-row-id">{id}</span><span className="signin-row-text">{text}</span>
            <span className={`signin-chip ${state}`} key={state}>
              {state === 'pending' ? <><span className="signin-spin" />Checking</> : state === 'ok' ? <><Check />Evidence linked</> : <><Alert />Gap found</>}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** The workflow line under the hero, lit in step with the card. */
function Pipeline({ frame }: { frame: StoryFrame }) {
  return (
    <div className="signin-flow" data-story="" aria-hidden="true">
      {STEPS.map((step, index) => (
        <span className="signin-flow-step" key={step}>
          {index > 0 ? <span className={`signin-seg${index === 3 ? ' amber' : ''} ${frame.segments[index - 1] ?? ''}`}><i className="done" /><i className="beam" /></span> : null}
          <span className={`signin-node ${frame.nodes[index] ?? ''}`}>
            <svg viewBox="0 0 24 24">{ICONS[step]}</svg><span>{step.toUpperCase()}</span>
          </span>
        </span>
      ))}
    </div>
  );
}

/** The whole brand side: the pointer moves over this section, which the network fills. */
export function SignInBrand() {
  const frame = useStory();
  const section = useRef<HTMLElement>(null);
  return (
    <section className="signin-brand" ref={section}>
      <EvidenceNetwork host={section} />
      <div className="signin-grid" aria-hidden="true" />
      <div className="signin-logo"><Logo /></div>
      <div className="signin-hero">
        <p className="signin-badge"><b>New</b><span className="signin-shiny">Increment 10: assurance workflow improvements</span></p>
        <h1 className="signin-title">
          <span className="w">Confidence</span> <span className="w">needs</span> <span className="w">more</span> <span className="w">than</span>{' '}
          <span className="w">a</span> <span className="w signin-strike">green pipeline.</span>
        </h1>
        <p className="signin-lede">Start with the change. Establish what must be true. Keep the evidence, and the uncertainty, visible.</p>
        <div className="signin-live-wrap"><LiveCard frame={frame} /></div>
      </div>
      <Pipeline frame={frame} />
    </section>
  );
}
