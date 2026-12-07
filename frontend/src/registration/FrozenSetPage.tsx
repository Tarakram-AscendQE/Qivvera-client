import { useState } from 'react';
import { apiUrl } from '../app/api-origin';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import type { ReviewData } from './ReviewPage';

/**
 * The frozen obligation set: what a Policy Authority approved for one pull request's exact head commit, with the
 * SHA-256 of its canonical body checked again on this read. Never edited; downloadable as JSON with its digest.
 */
export interface FrozenSetData {
  readonly id: string; readonly evaluationId: string; readonly version: number; readonly headSha: string; readonly digest: string; readonly digestVerified: boolean;
  readonly approvedBy: string; readonly rationale: string; readonly approvedAt: string;
  readonly indexVersions: Record<string, { readonly status: string; readonly version: string | null; readonly failureCode: string | null }>;
  readonly body: { readonly pullRequest: { readonly repository: string; readonly number: number; readonly url: string };
    readonly obligations: readonly { readonly id: string; readonly version: number; readonly title: string; readonly statement: string; readonly criticality: string;
      readonly decision: string; readonly decidedBy: string | null; readonly origin: string }[] };
}
const SOURCE: Record<string, string> = { CODE_GRAPH: 'Code graph', POLICY_GRAPH: 'Policy graph', API_DOCS: 'API description', JIRA: 'Jira', XRAY: 'Xray' };

export function FrozenSetPage({ set }: { set: FrozenSetData }) {
  const accepted = set.body.obligations.filter(o => o.decision === 'ACCEPTED');
  return (
    <div className="registration">
      <a className="back" href={`#/evaluations/${set.evaluationId}`}>← Evaluation</a>
      <div className="heading"><div><h1>Frozen obligation set</h1>
        <p className="sub"><a href={set.body.pullRequest.url} target="_blank" rel="noreferrer noopener">{set.body.pullRequest.repository} #{set.body.pullRequest.number}</a> at <code title={set.headSha}>{set.headSha}</code> · version {set.version}</p></div></div>
      <section className="panel" aria-label="Integrity"><div className="panel-body">
        <p>{set.digestVerified ? <span className="pill tone-ready">Digest verified</span> : <span className="pill tone-not-ready">Digest does not match</span>}{' '}
          <code className="small">{set.digest}</code></p>
        <p className="small muted">Frozen by {set.approvedBy} on {new Date(set.approvedAt).toLocaleString()}: "{set.rationale}". A frozen set never changes; a new commit needs a new evaluation.</p>
        {set.digestVerified ? <a className="button" href={apiUrl(`/api/frozen-sets/${set.id}/export`)} download>Download JSON</a> : <p className="form-error">The stored set no longer matches its digest; it cannot be downloaded.</p>}
      </div></section>
      <section className="panel" aria-labelledby="frozen-obligations"><div className="panel-body table-wrap">
        <h2 id="frozen-obligations">Obligations ({accepted.length} accepted, {set.body.obligations.length - accepted.length} rejected)</h2>
        <table className="change-table" aria-label="Frozen obligations">
          <thead><tr><th scope="col">Obligation</th><th scope="col">Decision</th><th scope="col">Criticality</th><th scope="col">Decided by</th></tr></thead>
          <tbody>{set.body.obligations.map(o => (
            <tr key={o.id}><td>{o.title}<div className="small muted">{o.statement}</div></td>
              <td><span className={o.decision === 'ACCEPTED' ? 'pill tone-ready' : 'pill tone-not-ready'}>{o.decision === 'ACCEPTED' ? 'Accepted' : 'Rejected'}</span></td>
              <td>{o.criticality}</td><td>{o.decidedBy ?? '—'}</td></tr>))}</tbody>
        </table>
      </div></section>
      <section className="panel" aria-labelledby="frozen-index"><div className="panel-body table-wrap">
        <h2 id="frozen-index">What the agents read</h2>
        {Object.keys(set.indexVersions).length ? <table className="change-table" aria-label="Index versions">
          <thead><tr><th scope="col">Source</th><th scope="col">Status</th><th scope="col">Version</th></tr></thead>
          <tbody>{Object.entries(set.indexVersions).map(([target, v]) => (
            <tr key={target}><td>{SOURCE[target] ?? target}</td><td>{v.status}{v.failureCode ? ` (${v.failureCode})` : ''}</td><td><code className="small">{v.version ?? '—'}</code></td></tr>))}</tbody>
        </table> : <p className="small muted">No index runs were recorded for this evaluation.</p>}
      </div></section>
    </div>
  );
}

/** On the review page, for a Policy Authority once every obligation is decided: freeze exactly what is shown. */
export function FreezePanel({ api, data, onFrozen }: { api: Api; data: ReviewData; onFrozen: (setId: string) => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!data.canFreeze) return null;
  async function freeze() {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const set = await api(`/api/evaluations/${data.evaluation.id}/freeze`, { method: 'POST',
        data: { rationale: reason.trim(), expected: data.obligations.map(o => ({ id: o.id, version: o.version })) } }) as { id: string };
      onFrozen(set.id);
    } catch (err) { if (!isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  const accepted = data.obligations.filter(o => o.reviewState === 'ACCEPTED').length;
  return (
    <section className="panel" aria-labelledby="freeze-heading"><div className="panel-body">
      <h2 id="freeze-heading">Freeze this set</h2>
      <p className="small">Every obligation is decided: {accepted} accepted, {data.obligations.length - accepted} rejected. Freezing records exactly these versions for commit <code>{data.evaluation.headSha.slice(0, 7)}</code>; it cannot be undone.</p>
      <div className="form-error" role="alert">{error}</div>
      <div className="form-field"><label htmlFor="freeze-reason">Reason *</label>
        <textarea id="freeze-reason" value={reason} maxLength={2000} onChange={e => setReason(e.currentTarget.value)} aria-describedby="freeze-hint" />
        <p id="freeze-hint" className="small muted">At least 10 characters. It is part of the frozen record.</p></div>
      <div className="form-actions"><button type="button" className="button primary" disabled={busy || reason.trim().length < 10} onClick={() => void freeze()}>{busy ? 'Freezing…' : 'Freeze set'}</button></div>
    </div></section>
  );
}
