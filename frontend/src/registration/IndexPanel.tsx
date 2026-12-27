import { useCallback, useEffect, useRef, useState } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';

/**
 * What the agents service last indexed for an application, source by source, and Index now for Authors.
 * Loaded when shown; a late answer for a page that has gone is dropped. Status and outcomes are in words.
 */
interface Run {
  readonly target: string; readonly status: string; readonly startedAt?: string; readonly finishedAt?: string | null;
  readonly note?: string | null; readonly failureCode?: string | null; readonly toVersion?: string | null;
}
export interface IndexStatus { readonly agentsConfigured: boolean; readonly myRoles: readonly string[]; readonly targets: readonly Run[] }
const SOURCE: Record<string, string> = {
  CODE_GRAPH: 'Code graph', POLICY_GRAPH: 'Policy graph', API_DOCS: 'API description', JIRA: 'Jira stories, bugs and incidents', XRAY: 'Xray tests',
  AUTOMATION_GRAPH: 'Automation code and tests',
};
const STATUS: Record<string, [string, string]> = {
  DONE: ['Indexed', 'pill tone-ready'], RUNNING: ['Indexing…', 'pill tone-active'], FAILED: ['Failed', 'pill tone-not-ready'],
  SKIPPED: ['Skipped', 'pill tone-waiting'], NEVER: ['Not indexed yet', 'pill'],
};

export function IndexPanel({ api, applicationId }: { api: Api; applicationId: string }) {
  const [status, setStatus] = useState<IndexStatus | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const load = useCallback(async () => {
    try {
      const next = await api(`/api/applications/${applicationId}/index-status`) as IndexStatus;
      if (alive.current) setStatus(next);
    } catch (err) { if (alive.current && !isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
  }, [api, applicationId]);
  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; }; }, [load]);

  async function indexNow() {
    if (busy) return;
    setBusy(true); setError(''); setMessage('');
    try {
      await api(`/api/applications/${applicationId}/index`, { method: 'POST', data: {} });
      if (!alive.current) return;
      setMessage('Index requested. Each source appears here as it finishes; reload to see the latest.');
      await load();
    } catch (err) { if (alive.current && !isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
    finally { if (alive.current) setBusy(false); }
  }

  const author = status?.myRoles.includes('AUTHOR') ?? false;
  return (
    <section className="panel" aria-labelledby="index-heading"><div className="panel-body table-wrap">
      <h2 id="index-heading">Indexes</h2>
      <p className="small muted">What the agents read from: the code and policy graphs, the API description, Jira and Xray history, and the automation repository’s tests.</p>
      <div className="form-error" role="alert">{error}</div>
      <p role="status" className="small">{message}</p>
      {status ? (
        <table className="change-table" aria-label="Index status by source">
          <thead><tr><th scope="col">Source</th><th scope="col">Status</th><th scope="col">Last run</th><th scope="col">Details</th></tr></thead>
          <tbody>{status.targets.map(run => {
            const [label, tone] = STATUS[run.status] ?? [run.status, 'pill'];
            return (
              <tr key={run.target}>
                <td>{SOURCE[run.target] ?? run.target}</td>
                <td><span className={tone}>{label}</span></td>
                <td>{run.startedAt ? new Date(run.finishedAt ?? run.startedAt).toLocaleString() : '—'}</td>
                <td className="small">{run.note ?? ''}{run.failureCode ? <span className="muted"> ({run.failureCode})</span> : null}</td>
              </tr>);
          })}</tbody>
        </table>
      ) : <p className="small muted">Loading index status…</p>}
      {status && !status.agentsConfigured ? <p className="small muted">This deployment has no agents service, so nothing can be indexed yet.</p> : null}
      {status?.agentsConfigured && author ? (
        <div className="form-actions"><button type="button" className="button" onClick={() => void indexNow()} disabled={busy}>{busy ? 'Requesting…' : 'Index now'}</button></div>
      ) : null}
    </div></section>
  );
}
