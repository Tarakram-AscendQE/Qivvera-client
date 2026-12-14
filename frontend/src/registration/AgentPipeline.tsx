import { useEffect, useMemo, useRef, useState } from 'react';
import { RejectedStatements } from './RejectedStatements';
import { buildPipeline, STEP_INFO, stepLabel, totals, type NodeState, type PipeNode, type StepRow } from './pipeline-model';

/**
 * The evaluation as a live picture: each step is a node, data flows along the edges into whichever step is running,
 * and the newest events stream into a console under it. Replaces the old Steps table and Timeline.
 * Everything is SVG + CSS (theme.css, "Agent pipeline"): the strict CSP allows no inline <style>, and no library is needed.
 * The picture is decorative (aria-hidden); a screen reader gets the step table and the polite live feed instead.
 */
export interface FeedEvent { readonly seq: number; readonly kind: string; readonly message: string; readonly at: string }
interface Props { readonly steps: readonly StepRow[]; readonly events: readonly FeedEvent[]; readonly live: boolean; readonly statusLabel: string; readonly startedAt: string; readonly rejected?: readonly string[] }

const STEP_STATUS: Record<string, string> = { RUNNING: 'Running', DONE: 'Done', FAILED: 'Failed', SKIPPED: 'Skipped', QUEUED: 'Queued' };
const SUBTITLE: Record<NodeState, string> = { waiting: 'Waiting', running: 'Working', done: 'Done', failed: 'Failed', skipped: 'Skipped', stopped: 'Stopped' };
const FEED_LINES = 6;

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

function Glyph({ state }: { state: NodeState }) {
  if (state === 'done') return <path className="pl-glyph" d="M-3.6 0.4 L-1 3 L3.8 -3" />;
  if (state === 'failed') return <path className="pl-glyph" d="M-3 -3 L3 3 M3 -3 L-3 3" />;
  if (state === 'skipped' || state === 'stopped') return <path className="pl-glyph" d="M-3.5 0 H3.5" />;
  if (state === 'running') return <circle className="pl-spin" r="4.6" pathLength="100" />;
  return <circle className="pl-wait" r="2.2" />;
}

/** Words for a failed, stopped or skipped step (the failure code is in the step table and the banner); otherwise the lookups so far. */
const detailOf = (node: PipeNode): string => node.state === 'failed' || node.state === 'stopped' || node.state === 'skipped' || node.calls === 0 ? SUBTITLE[node.state]
  : `${node.calls} lookup${node.calls === 1 ? '' : 's'}`;

function Node({ node }: { node: PipeNode }) {
  const detail = detailOf(node);
  return (
    <g className={`pl-node is-${node.state}`} transform={`translate(${node.x} ${node.y})`}>
      <title>{`${node.label}: ${STEP_INFO[node.key]?.doing ?? ''}`}</title>
      <rect className="pl-box" width={node.w} height={node.h} rx="10" />
      {node.state === 'running' ? <rect className="pl-halo" width={node.w} height={node.h} rx="10" /> : null}
      <g transform={`translate(${node.w - 3} 3)`}><circle className="pl-badge" r="8.5" /><Glyph state={node.state} /></g>
      <text className="pl-label" x={12} y={node.h / 2 - 3}>{node.label}</text>
      <text className="pl-sub" x={12} y={node.h / 2 + 13}>{detail}{node.attempt > 1 ? ` · attempt ${node.attempt}` : ''}</text>
    </g>
  );
}

function Feed({ events, live }: { events: readonly FeedEvent[]; live: boolean }) {
  const seen = useRef(events.at(-1)?.seq ?? 0);   // lines that were already there on arrival appear at once; later ones stream in
  const shown = events.slice(-FEED_LINES);
  return (
    <ol className={`pl-feed${live ? ' is-live' : ''}`} aria-live="polite" aria-label="Live activity">
      {shown.length === 0 ? <li className="pl-line pl-quiet">Waiting for the first event…</li> : null}
      {shown.map(e => (
        <li key={e.seq} className={`pl-line${e.seq > seen.current ? ' is-new' : ''}`}>
          <time dateTime={e.at}>{new Date(e.at).toLocaleTimeString()}</time><span className="pl-text">{e.message}</span>
        </li>))}
    </ol>
  );
}

function Elapsed({ startedAt, endedAt, live }: { startedAt: string; endedAt: string | undefined; live: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { if (!live) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [live]);
  const end = live || !endedAt ? now : Date.parse(endedAt), s = Math.max(0, Math.round((end - Date.parse(startedAt)) / 1000));
  return <>{Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}</>;
}

export function AgentPipeline({ steps, events, live, statusLabel, startedAt, rejected }: Props) {
  const pipeline = useMemo(() => buildPipeline(steps, live), [steps, live]);
  const reduced = useReducedMotion();
  const sum = totals(pipeline, steps);
  const running = pipeline.nodes.filter(n => n.state === 'running');
  return (
    <section className="pl-stage" aria-labelledby="pipeline-heading">
      <header className="pl-head">
        <h2 id="pipeline-heading"><span className={`pl-dot${live ? ' is-live' : ''}`} aria-hidden="true" />Evaluation progress</h2>
        <span className="pl-state">{live ? 'LIVE' : statusLabel.toUpperCase()}</span>
      </header>
      <div className="pl-scroll" role="group" aria-label="Workflow diagram" tabIndex={0}>
        <svg className="pl-graph" viewBox={`0 0 ${pipeline.width} ${pipeline.height}`} aria-hidden="true" focusable="false">
          <defs><marker id="pl-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M2 1.5 L7.5 5 L2 8.5" className="pl-arrowhead" /></marker></defs>
          {pipeline.edges.map(e => <path key={e.id} className={`pl-edge is-${e.state}`} d={e.path} markerEnd="url(#pl-arrow)" />)}
          {reduced ? null : pipeline.edges.filter(e => e.state === 'flowing').flatMap(e => [0, 0.45, 0.9].map((delay, i) => (
            <circle key={`${e.id}-${i}`} className="pl-packet" r={i === 0 ? 3 : 2.2} opacity={1 - i * 0.3}>
              <animateMotion dur="1.3s" begin={`${delay}s`} repeatCount="indefinite" path={e.path} />
            </circle>)))}
          {pipeline.nodes.map(n => <Node key={n.key} node={n} />)}
        </svg>
      </div>
      {live ? (
        <ul className="pl-doing" aria-label="What is happening now">
          {running.length ? running.map(n => <li key={n.key}><strong>{n.label}</strong>{STEP_INFO[n.key]?.doing}</li>) : <li>Getting ready…</li>}
        </ul>) : null}
      <Feed events={events} live={live} />
      {events.length > FEED_LINES ? (
        <details className="pl-all"><summary>All {events.length} events</summary>
          <ol>{events.map(e => <li key={e.seq}><time dateTime={e.at}>{new Date(e.at).toLocaleTimeString()}</time> {e.message}</li>)}</ol></details>) : null}
      <RejectedStatements rejected={rejected ?? []} />
      <footer className="pl-stats">
        <div><span>STEPS</span><strong>{sum.done} / {sum.total}</strong></div>
        <div><span>LOOKUPS</span><strong>{sum.calls}</strong></div>
        <div><span>ELAPSED</span><strong><Elapsed startedAt={startedAt} endedAt={events.at(-1)?.at} live={live} /></strong></div>
      </footer>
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
