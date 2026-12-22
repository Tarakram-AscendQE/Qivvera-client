import { useEffect, useRef, useState } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';

/**
 * The versions of obligations for this change at this commit (docs/obligation-versions.md): which one is active, a way to
 * open another, make it the active one (going back is the same button), or generate again. Plain facts from the server and fixed
 * sentences only. Nothing happens by itself: each button is one request, and what the page shows afterwards is read again from the server.
 * A server without versions, or a failed read, shows nothing at all.
 */
export interface Version {
  readonly id: string; readonly number: number; readonly status: string; readonly isActive: boolean; readonly requestedBy: string;
  readonly createdAt: string; readonly obligations: number; readonly sent: number;
}
/** `llmModel` is what the application is set to use now (the model a new version would send to), or null. */
interface Listing { readonly versions: readonly Version[]; readonly locked: boolean; readonly llmModel: string | null }
interface Props { readonly api: Api; readonly changeId: string; readonly evaluationId: string; readonly pullNumber: number; readonly headSha: string; readonly author: boolean }

const WORDS: Record<string, string> = { QUEUED: 'Queued', INDEXING: 'Indexing', ANALYSING: 'Analysing', AWAITING_REVIEW: 'Ready', IN_REVIEW: 'Sent for review', FROZEN: 'Frozen',
  FAILED: 'Failed', INTERRUPTED: 'Interrupted', CANCELLED: 'Cancelled', SUPERSEDED: 'Replaced' };
const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
const RUNNING = ['QUEUED', 'INDEXING', 'ANALYSING'];
const isListing = (value: unknown): value is Listing => Array.isArray((value as Listing | null)?.versions);

export function VersionsPanel({ api, changeId, evaluationId, pullNumber, headSha, author }: Props) {
  const [list, setList] = useState<Listing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    let current = true;
    api(`/api/changes/${changeId}/versions`).then(answer => { if (current && alive.current && isListing(answer)) setList(answer); }, () => { /* nothing to show */ });
    return () => { current = false; };
  }, [api, changeId, evaluationId]);

  if (!list || (list.versions.length < 2 && !author)) return null;
  const { versions, locked } = list, active = versions.find(g => g.isActive) ?? null, running = versions.some(g => RUNNING.includes(g.status));
  const frozen = versions.some(g => g.status === 'FROZEN');
  const model = list.llmModel ?? '';
  const canGenerate = author && !locked && !running && !frozen && !!model;

  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError('');
    try { await work(); }
    catch (err) {
      if (!alive.current || isSessionEnded(err)) return;
      setError(err instanceof Error ? err.message : String(err));
      // A refusal means this list was out of date: read it again.
      if ((err as { status?: unknown }).status === 409) { try { const fresh = await api(`/api/changes/${changeId}/versions`); if (alive.current && isListing(fresh)) setList(fresh); } catch { /* keep what is shown */ } }
    } finally { if (alive.current) setBusy(false); }
  }
  const activate = (g: Version) => run(async () => {
    await api(`/api/evaluations/${g.id}/activate`, { method: 'POST', data: { expectedActiveId: active?.id ?? null } });
    if (alive.current) location.hash = `#/evaluations/${g.id}/review`;
  });
  const generate = () => run(async () => {
    const started = await api(`/api/changes/${changeId}/evaluations`, { method: 'POST', data: { pullNumber, expectedHeadSha: headSha, aiConfirmed: true, requestKey: newKey() } }) as { id: string };
    if (alive.current) location.hash = `#/evaluations/${started.id}`;
  });

  return (
    <section className="panel rv-versions" aria-labelledby="versions-heading"><div className="panel-body">
      <h2 id="versions-heading">Versions ({versions.length})</h2>
      <p className="small muted">Each run of the agents for this commit is a version. Only the active one can be edited and sent for review; the others are kept.
        {locked ? ' The active one was sent for review, so it cannot be changed or replaced here.' : ''}</p>
      <ul>{versions.map(g => (
        <li key={g.id}>
          <strong>Version {g.number}</strong>{g.isActive ? <> <span className="pill tone-ready">Active</span></> : null}{g.id === evaluationId ? <span className="small muted"> · shown here</span> : null}
          <span className="small muted"> · {WORDS[g.status] ?? g.status} · {g.obligations} {g.obligations === 1 ? 'obligation' : 'obligations'}{g.sent ? `, ${g.sent} sent` : ''} · {g.requestedBy} · {g.createdAt.slice(0, 16).replace('T', ' ')}</span>
          {' '}{g.id === evaluationId ? null : <a href={g.status === 'AWAITING_REVIEW' || g.status === 'IN_REVIEW' || g.status === 'FROZEN' ? `#/evaluations/${g.id}/review` : `#/evaluations/${g.id}`}>Open<span className="sr-only"> version {g.number}</span></a>}
          {author && !g.isActive && !locked && !frozen && g.status === 'AWAITING_REVIEW'
            ? <> <button type="button" className="button" disabled={busy} onClick={() => void activate(g)}>Make active<span className="sr-only">: version {g.number}</span></button></> : null}
        </li>))}</ul>
      <div className="form-error" role="alert">{error}</div>
      {canGenerate ? (
        <div className="rv-regenerate">
          <label className="small"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} /> I confirm that this change's sources may be sent to <strong>{model}</strong> to generate the obligations again.</label>
          <div className="form-actions"><button type="button" className="button" disabled={busy || !confirmed} aria-busy={busy || undefined} onClick={() => void generate()}>{busy ? 'Starting…' : 'Generate again'}</button></div>
        </div>) : null}
    </div></section>
  );
}
