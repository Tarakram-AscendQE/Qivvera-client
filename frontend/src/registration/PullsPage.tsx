import { useState } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { IndexPanel } from './IndexPanel';

/**
 * Open pull requests of an application's development repository (prototype screen 3), each with its status for its
 * current head commit, and the Evaluate panel: the change it implements, the exact commit, and the AI-processing
 * confirmation that names the model. A new request key per choice keeps a double click to one evaluation.
 */
export interface PullRow {
  readonly number: number; readonly title: string; readonly author: string; readonly headRef: string; readonly headSha: string;
  readonly status: 'NEEDS_EVALUATION' | 'IN_PROGRESS' | 'AWAITING_REVIEW' | 'EVALUATION_FAILED' | 'OBLIGATIONS_FROZEN' | 'NEW_COMMITS';
  readonly evaluationId: string | null; readonly evaluatedSha?: string; readonly changeId?: string;
}
export interface PullsData {
  readonly repository: string; readonly llmModel: string | null; readonly myRoles: readonly string[];
  readonly pulls: readonly PullRow[]; readonly changes: readonly { readonly id: string; readonly title: string }[];
}
export const STATUS: Record<PullRow['status'], [string, string]> = {
  NEEDS_EVALUATION: ['Needs evaluation', 'pill'], IN_PROGRESS: ['Evaluation in progress', 'pill tone-active'],
  AWAITING_REVIEW: ['Awaiting review', 'pill tone-waiting'], EVALUATION_FAILED: ['Evaluation failed', 'pill tone-not-ready'],
  OBLIGATIONS_FROZEN: ['Obligations frozen', 'pill tone-ready'], NEW_COMMITS: ['New commits since evaluation', 'pill tone-waiting'],
};
const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9]/g, '').slice(0, 40);

export function PullsPage({ api, applicationId, data, onEvaluating }: { api: Api; applicationId: string; data: PullsData; onEvaluating: (evaluationId: string) => void }) {
  const author = data.myRoles.includes('AUTHOR');
  const [selected, setSelected] = useState<PullRow | null>(null);
  const [changeId, setChangeId] = useState(data.changes[0]?.id ?? '');
  const [confirmed, setConfirmed] = useState(false);
  const [requestKey, setRequestKey] = useState(newKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const choose = (pull: PullRow) => {
    setSelected(pull); setConfirmed(false); setRequestKey(newKey()); setError('');
    // Evaluate again: the change this pull request was last evaluated for, when it is still listed.
    if (pull.changeId && data.changes.some(c => c.id === pull.changeId)) setChangeId(pull.changeId);
  };

  async function start() {
    if (!selected || !changeId || !confirmed || busy) return;
    setBusy(true); setError('');
    try {
      const evaluation = await api(`/api/changes/${changeId}/evaluations`, { method: 'POST',
        data: { pullNumber: selected.number, expectedHeadSha: selected.headSha, aiConfirmed: true, requestKey } }) as { id: string };
      onEvaluating(evaluation.id);
    } catch (err) {
      if (!isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  }

  return (
    <div className="registration">
      <a className="back" href={`#/applications/${applicationId}`}>← Application</a>
      <div className="heading"><div><h1>Open pull requests</h1><p className="sub">From <code>{data.repository}</code>. Status is for each pull request's current head commit.</p></div></div>
      <div className="form-error" role="alert">{error}</div>
      <section className="panel" aria-label="Pull requests"><div className="panel-body table-wrap">
        {data.pulls.length ? (
          <table className="change-table" aria-label="Open pull requests">
            <thead><tr><th scope="col">Pull request</th><th scope="col">Head commit</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Action</span></th></tr></thead>
            <tbody>{data.pulls.map(pull => (
              <tr key={pull.number} aria-current={selected?.number === pull.number ? 'true' : undefined}>
                <td><a href={`https://github.com/${data.repository}/pull/${pull.number}`} target="_blank" rel="noreferrer noopener">#{pull.number} {pull.title}</a><div className="small muted">{pull.headRef} · {pull.author}</div></td>
                <td><code title={pull.headSha}>{pull.headSha.slice(0, 7)}</code></td>
                <td><span className={STATUS[pull.status][1]}>{STATUS[pull.status][0]}</span>{pull.status === 'NEW_COMMITS' && pull.evaluatedSha ? <div className="small muted">Last evaluated at {pull.evaluatedSha.slice(0, 7)}</div> : null}</td>
                <td>{['IN_PROGRESS', 'AWAITING_REVIEW', 'OBLIGATIONS_FROZEN'].includes(pull.status)
                  ? <a className="button" href={`#/evaluations/${pull.evaluationId}`}>{pull.status === 'IN_PROGRESS' ? 'Open' : 'View'}</a>
                  : <div className="actions">
                      {pull.status === 'EVALUATION_FAILED' ? <a className="button" href={`#/evaluations/${pull.evaluationId}`}>View</a> : null}
                      <button type="button" className="button" disabled={!author} title={author ? undefined : 'Only an Author of this application can evaluate'} onClick={() => choose(pull)}
                        aria-label={`${pull.status === 'NEEDS_EVALUATION' ? 'Evaluate' : 'Evaluate again'} pull request #${pull.number}`}>{pull.status === 'NEEDS_EVALUATION' ? 'Evaluate' : 'Evaluate again'}</button>
                    </div>}</td>
              </tr>))}</tbody>
          </table>
        ) : <p>No open pull requests in {data.repository}.</p>}
      </div></section>

      <IndexPanel api={api} applicationId={applicationId} />

      {selected ? (
        <section className="panel" aria-labelledby="evaluate-heading"><div className="panel-body">
          <h2 id="evaluate-heading">Evaluate pull request #{selected.number}</h2>
          <p className="small muted">{selected.title}</p>
          {data.changes.length ? (
            <div className="form-field"><label htmlFor="evaluate-change">Change this pull request implements</label>
              <select id="evaluate-change" value={changeId} onChange={event => { setChangeId(event.currentTarget.value); setRequestKey(newKey()); }}>
                {data.changes.map(change => <option key={change.id} value={change.id}>{change.title}</option>)}
              </select></div>
          ) : <p>Capture a change for this application first.</p>}
          <div className="form-field"><span id="evaluate-commit-label">Commit evaluated</span><p aria-labelledby="evaluate-commit-label"><code>{selected.headSha}</code></p>
            <p className="small muted">Qivvera evaluates exactly this commit. If the pull request gets new commits, start a new evaluation; nothing carries over.</p></div>
          <label className="acknowledge"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.currentTarget.checked)} />
            {' '}Send this change's code excerpts, Jira, Xray and policy text to <strong>{data.llmModel ?? 'the configured model'}</strong> (the application's OpenRouter key) to propose obligations.</label>
          <div className="form-actions">
            <button type="button" className="button" onClick={() => setSelected(null)} disabled={busy}>Cancel</button>
            <button type="button" className="button primary" onClick={() => void start()} disabled={busy || !confirmed || !changeId} aria-describedby="evaluate-why">{busy ? 'Starting…' : 'Start evaluation'}</button>
          </div>
          <p id="evaluate-why" className="small muted">{confirmed ? 'Ready to start.' : 'Confirm the AI processing above to start.'}</p>
        </div></section>
      ) : null}
    </div>
  );
}
