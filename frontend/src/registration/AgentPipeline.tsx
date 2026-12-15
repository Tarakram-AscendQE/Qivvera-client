import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { RejectedStatements } from './RejectedStatements';
import { buildPipeline, eventWords, STEP_INFO, stepLabel, totals, type NodeState, type PipeNode, type StepRow } from './pipeline-model';

/**
 * The evaluation as a live picture (theme.css, "Evaluation page"): a progress bar, the agent steps as a flow of nodes
 * joined by edges, what is happening now, the activity log and the totals. Node states come only from the recorded step
 * rows (pipeline-model.ts) and the run's outcome; nothing here estimates progress or time left. Clicking a node shows only
 * that step's log lines. Everything is HTML, SVG and CSS: the strict CSP allows no inline style, and no library is needed.
 * A screen reader gets the nodes as buttons with their state, the polite activity log and the step table.
 */
export interface FeedEvent { readonly seq: number; readonly kind: string; readonly message: string; readonly at: string; readonly stepKey?: string | null }
/** How the run stands: still going, finished with obligations, cancelled, or stopped (failed, interrupted, superseded). */
export type RunOutcome = 'live' | 'finished' | 'cancelled' | 'stopped';
interface Props {
  readonly steps: readonly StepRow[]; readonly events: readonly FeedEvent[]; readonly outcome: RunOutcome; readonly startedAt: string;
  readonly rejected?: readonly string[];
  /** Proposed obligations, once the review data is read; null while unknown. */
  readonly obligations: number | null;
  /** What the "now" line says once the run is over (the page knows the status words). */
  readonly endNote: string;
  /** The step whose log lines alone are shown, or null for all. */
  readonly filter: string | null;
  readonly onFilter: (stepKey: string | null) => void;
}

const STEP_STATUS: Record<string, string> = { RUNNING: 'Running', DONE: 'Done', FAILED: 'Failed', SKIPPED: 'Skipped', QUEUED: 'Queued' };

/** Each step's colour family (theme.css .k-*) and icon. Steps the service may add later fall back to a neutral one. */
const TONE: Readonly<Record<string, string>> = {
  start: 'read', index: 'learn', 'agent.change_analyst': 'und', 'agent.business_analyst': 'rules', 'agent.policy_analyst': 'pol',
  'agent.risk_historian': 'inc', 'agent.api_contract_analyst': 'api', 'agent.code_impact_analyst': 'pol', 'agent.test_coverage_analyst': 'rules',
  'agent.obligation_writer': 'write', validate: 'check', 'agent.speculator': 'idea', 'agent.speculation_critic': 'idea', publish: 'ready',
};
export const toneOf = (stepKey: string | null | undefined): string => `k-${(stepKey && TONE[stepKey]) || 'sys'}`;

const ICON: Readonly<Record<string, ReactNode>> = {
  read: <><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5M9 13h6M9 17h4" /></>,
  learn: <><path d="M3 7l9-4 9 4-9 4z" /><path d="M7 9v5c0 1.5 2.2 3 5 3s5-1.5 5-3V9" /></>,
  und: <><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></>,
  rules: <><path d="M4 6h16M4 12h10M4 18h7" /><path d="M17 15l2 2 3-4" /></>,
  pol: <path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" />,
  inc: <><path d="M12 3l9.5 17h-19z" /><path d="M12 10v4M12 17.5h.01" /></>,
  api: <path d="M8 7l-5 5 5 5M16 7l5 5-5 5" />,
  write: <><path d="M4 20h4L19 9l-4-4L4 16z" /><path d="M13 7l4 4" /></>,
  check: <><path d="M9 12l2 2 4-4" /><circle cx="12" cy="12" r="9" /></>,
  idea: <><path d="M9 18h6M10 21h4" /><path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z" /></>,
  ready: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  sys: <circle cx="12" cy="12" r="4" />,
};

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const query = matchMedia('(prefers-reduced-motion: reduce)'), on = () => setReduced(query.matches);
    query.addEventListener('change', on);
    return () => query.removeEventListener('change', on);
  }, []);
  return reduced;
}

/** The current time, ticking every second only while the run is live. */
function useNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { if (!live) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [live]);
  return now;
}
export const clock = (ms: number): string => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const took = (ms: number): string => (ms < 60_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)}s` : clock(ms));

/** The words under a node's name, from its recorded state; a step that never ran says why. */
function statusOf(node: PipeNode, row: StepRow | undefined, outcome: RunOutcome, now: number): { text: ReactNode; kind: string } {
  const attempt = node.attempt > 1 ? ` · attempt ${node.attempt}` : '';
  const started = row?.startedAt ? Date.parse(row.startedAt) : NaN, finished = row?.finishedAt ? Date.parse(row.finishedAt) : NaN;
  switch (node.state) {
    case 'running': return { kind: 'work', text: <><em>Working</em>{Number.isFinite(started) ? ` · ${clock(now - started)}` : ''}{attempt}</> };
    case 'done': return { kind: 'done', text: node.key === 'publish' ? 'Complete' : `Done${Number.isFinite(started) && Number.isFinite(finished) ? ` · ${took(finished - started)}` : ''}${attempt}` };
    case 'skipped': return { kind: 'skip', text: node.failureCode === 'SWITCHED_OFF' ? 'Switched off' : 'Skipped' };
    case 'failed': return { kind: 'fail', text: `Failed${attempt}${node.optional ? ' · run continued' : ''}` };
    case 'stopped': return { kind: 'cancel', text: 'Stopped' };
    default: return outcome === 'cancelled' ? { kind: 'cancel', text: 'Cancelled' } : outcome === 'live' ? { kind: '', text: 'Waiting' } : { kind: 'cancel', text: 'Not run' };
  }
}

function Badge({ state }: { state: NodeState }) {
  const path = state === 'done' || state === 'skipped' ? 'M5 12.5l4.5 4.5L19 7.5' : state === 'failed' ? 'M7 7l10 10M17 7L7 17' : state === 'stopped' ? 'M6 12h12' : null;
  return <span className="ev-badge" aria-hidden="true">{path ? <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg> : null}</span>;
}

function Node({ node, row, outcome, now, index, selected, onPick }: {
  node: PipeNode; row: StepRow | undefined; outcome: RunOutcome; now: number; index: number; selected: boolean; onPick: (key: string) => void;
}) {
  const { text, kind } = statusOf(node, row, outcome, now);
  const tone = TONE[node.key] ?? 'sys';
  const result = node.state === 'done' && node.calls > 0 ? `${node.calls} lookup${node.calls === 1 ? '' : 's'}` : '';
  return (
    <button type="button" className={`ev-node ${toneOf(node.key)}${kind ? ` ${kind}` : ''}${node.key === 'publish' ? ' final' : ''}${node.optional ? ' opt' : ''}${selected ? ' sel' : ''}`}
      data-step={node.key} data-i={index} aria-pressed={selected} title={STEP_INFO[node.key]?.doing ?? node.label} onClick={() => onPick(node.key)}>
      <Badge state={node.state} />
      <span className="ev-top">
        <span className="ev-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{ICON[tone]}</svg></span>
        <span className="ev-t">{node.label}</span>
      </span>
      <span className="ev-s">{text}</span>
      {result ? <span className="ev-r">{result}</span> : null}
      {node.state === 'running' ? <span className="ev-p" aria-hidden="true"><i /></span> : null}
    </button>
  );
}

/** Edge paths measured from the drawn nodes: left to right on wide screens, top to bottom when the flow stacks. */
function useEdgePaths(graph: RefObject<HTMLDivElement | null>, ids: readonly string[]): { paths: Readonly<Record<string, string>>; width: number } {
  const [layout, setLayout] = useState<{ paths: Readonly<Record<string, string>>; width: number }>({ paths: {}, width: 0 });
  const key = ids.join('|');
  useLayoutEffect(() => {
    const el = graph.current;
    if (!el) return;
    const measure = () => {
      const G = el.getBoundingClientRect(), paths: Record<string, string> = {};
      const box = (step: string) => el.querySelector<HTMLElement>(`[data-step="${step}"]`)?.getBoundingClientRect();
      for (const id of key.split('|')) {
        const [from, to] = id.split('>'), A = from ? box(from) : undefined, B = to ? box(to) : undefined;
        if (!A || !B || !A.width || !B.width) continue;
        if (B.left >= A.right - 4) {
          const x1 = A.right - G.left, y1 = A.top + A.height / 2 - G.top, x2 = B.left - G.left, y2 = B.top + B.height / 2 - G.top, dx = (x2 - x1) / 2;
          paths[id] = `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
        } else {
          const x1 = A.left + A.width / 2 - G.left, y1 = A.bottom - G.top, x2 = B.left + B.width / 2 - G.left, y2 = B.top - G.top, dy = (y2 - y1) / 2;
          paths[id] = `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`;
        }
      }
      setLayout(old => (old.width === G.width && JSON.stringify(old.paths) === JSON.stringify(paths) ? old : { paths, width: G.width }));
    };
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [graph, key]);
  return layout;
}

export function AgentPipeline({ steps, events, outcome, startedAt, rejected, obligations, endNote, filter, onFilter }: Props) {
  const live = outcome === 'live';
  const pipeline = useMemo(() => buildPipeline(steps, live), [steps, live]);
  const rows = useMemo(() => {
    const out = new Map<string, StepRow>();
    for (const s of steps) { const old = out.get(s.stepKey); if (!old || s.attempt >= old.attempt) out.set(s.stepKey, s); }
    return out;
  }, [steps]);
  const reduced = useReducedMotion();
  const now = useNow(live);
  const sum = totals(pipeline, steps);
  const pct = sum.total ? Math.round(sum.done / sum.total * 100) : 0;
  const running = pipeline.nodes.filter(n => n.state === 'running');
  const elapsed = clock((live || !events.at(-1) ? now : Date.parse(events.at(-1)!.at)) - Date.parse(startedAt));

  // Columns of the flow: nodes the model places at the same x run side by side (the parallel lenses).
  const columns = useMemo(() => {
    const out: PipeNode[][] = [];
    for (const node of pipeline.nodes) { const last = out.at(-1); if (last && last[0]!.x === node.x) last.push(node); else out.push([node]); }
    return out;
  }, [pipeline]);
  const graph = useRef<HTMLDivElement>(null);
  const { paths, width } = useEdgePaths(graph, pipeline.edges.map(e => e.id));

  const feed = useRef<HTMLOListElement>(null), seen = useRef(events.at(-1)?.seq ?? 0);
  const shown = filter ? events.filter(e => e.stepKey === filter) : events;
  useEffect(() => { seen.current = events.at(-1)?.seq ?? 0; }, [events]);
  useEffect(() => { const el = feed.current; if (el) el.scrollTop = el.scrollHeight; }, [shown.length, filter]);

  const pick = (key: string) => onFilter(filter === key ? null : key);
  const liveWord = live ? 'Live' : outcome === 'finished' ? 'Finished' : 'Stopped';
  const eta = live ? 'Usually 2–3 minutes' : outcome === 'finished' ? `Finished in ${elapsed}` : `Stopped after ${elapsed}`;
  const nowText = live ? (running.length ? `${STEP_INFO[running.at(-1)!.key]?.doing ?? running.at(-1)!.label}…` : 'Getting ready…') : endNote;
  let order = 0;
  const node = (n: PipeNode) => <Node key={n.key} node={n} row={rows.get(n.key)} outcome={outcome} now={now} index={order++} selected={filter === n.key} onPick={pick} />;

  return (
    <section className={`ev-stage is-${outcome}`} aria-labelledby="pipeline-heading">
      <svg className="ev-bar" aria-hidden="true" focusable="false">
        <defs><linearGradient id="ev-bar-grad" x1="0" y1="0" x2="1" y2="0"><stop offset="0" className="ev-c-blue" /><stop offset=".5" className="ev-c-cyan" /><stop offset="1" className="ev-c-mint" /></linearGradient></defs>
        <rect className="ev-bar-fill" x="0" y="0" height="3" width={`${pct}%`} />
      </svg>
      <div className="ev-s-head">
        <h2><span id="pipeline-heading">Evaluation progress</span> <span className={`ev-live${live ? '' : ' off'}`}><i aria-hidden="true" />{liveWord}</span></h2>
        <span className="ev-eta">{eta}</span>
      </div>

      <div className={`ev-graph cols-${columns.length}${pipeline.nodes.some(n => n.optional) ? ' has-extra' : ''}${pipeline.nodes.filter(n => n.optional).length > 1 ? ' has-two' : ''}`} ref={graph} role="group" aria-label="Evaluation steps: choose one to show only its log lines">
        <svg className="ev-edges" aria-hidden="true" focusable="false">
          <defs><linearGradient id="ev-edge-grad" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={width || 1} y2="0"><stop offset="0" className="ev-c-cyan" /><stop offset="1" className="ev-c-mint" /></linearGradient></defs>
          {pipeline.edges.map(e => paths[e.id] ? <path key={e.id} className={`ev-edge ${e.state === 'done' ? 'done' : e.state === 'flowing' ? 'flow' : live || outcome === 'finished' ? '' : 'dim'}`} d={paths[e.id]} /> : null)}
          {reduced ? null : pipeline.edges.filter(e => e.state === 'flowing' && paths[e.id]).map(e => (
            <circle key={`${e.id}-comet`} className="ev-comet" r="3.2"><animateMotion dur="1.4s" repeatCount="indefinite" path={paths[e.id]} /></circle>))}
        </svg>
        {columns.map(column => column.length > 1
          ? <div key={column[0]!.key} className="ev-par">{column.map(node)}</div>
          : node(column[0]!))}
      </div>

      <div className="ev-now">
        {running.length ? <div className="ev-chips">{running.map(n => <span key={n.key} className={`ev-chip ${toneOf(n.key)}`}><i aria-hidden="true" />{n.label}</span>)}</div> : null}
        <div className="ev-now-txt">{nowText}</div>
      </div>

      <div className="ev-lower">
        <div className="ev-log">
          <div className="ev-log-h"><span id="ev-log-title">Activity log</span>
            {filter ? <span className="ev-filter">Showing {stepLabel(filter)}<button type="button" aria-label="Show all steps" onClick={() => onFilter(null)}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></span> : null}
          </div>
          <ol id="ev-log" ref={feed} className={`ev-feed${live ? ' is-live' : ''}`} aria-live="polite" aria-labelledby="ev-log-title" tabIndex={0}>
            {shown.length === 0 ? <li className="ev-quiet">{filter ? 'No log lines for this step yet.' : 'Waiting for the first event…'}</li> : null}
            {shown.map(e => (
              <li key={e.seq} className={`${toneOf(e.stepKey)}${e.seq > seen.current ? ' is-new' : ''}`}>
                <time dateTime={e.at}>{new Date(e.at).toLocaleTimeString()}</time>
                <span className="ev-tag">{e.stepKey ? stepLabel(e.stepKey) : 'Evaluation'}</span>
                <span className="ev-m">{eventWords(e)}</span>
              </li>))}
          </ol>
        </div>
        <dl className="ev-stats">
          <div className="ev-stat"><dt>Steps</dt><dd>{sum.done} <span>/ {sum.total}</span></dd></div>
          <div className="ev-stat"><dt>Lookups</dt><dd>{sum.calls}</dd></div>
          <div className="ev-stat"><dt>Obligations found</dt><dd>{obligations ?? <><span aria-hidden="true">—</span><span className="sr-only">not known yet</span></>}</dd></div>
          <div className="ev-stat"><dt>Elapsed</dt><dd>{elapsed}</dd></div>
        </dl>
      </div>
      <RejectedStatements rejected={rejected ?? []} />
      <div className="sr-only">
        <table aria-label="Workflow steps">
          <thead><tr><th scope="col">Step</th><th scope="col">Attempt</th><th scope="col">Status</th><th scope="col">Lookups</th></tr></thead>
          <tbody>{steps.map(s => (
            <tr key={`${s.stepKey}-${s.attempt}`}><td>{stepLabel(s.stepKey)}</td><td>{s.attempt}</td>
              <td>{STEP_STATUS[s.status] ?? s.status}{s.failureCode ? ` (${s.failureCode})` : ''}</td><td>{s.toolCalls ?? 0}</td></tr>))}</tbody>
        </table>
      </div>
    </section>
  );
}
