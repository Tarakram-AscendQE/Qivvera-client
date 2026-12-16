import { useState } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { IndexPanel } from './IndexPanel';
import { NEEDS_OWN_CHANGE, NewChangeForPull } from './NewChangeForPull';
import { BackLink } from '../shared/BackLink';

/**
 * Open pull requests of an application's development repository (prototype screen 3), each with its status for its
 * current head commit, and the Evaluate panel: the change it implements, the exact commit, and the AI-processing
 * confirmation that names the model. A new request key per choice keeps a double click to one evaluation.
 *
 * Opened for one change (the step right after capturing it, or from its page) the page picks that change's one pull
 * request: free rows offer Select, a row another change is using stays listed but cannot be picked, and the evaluation is
 * bound to the change. The server enforces one pull request per change (CHANGE_HAS_OTHER_PULL); "used by another change"
 * is this page's reading of each row's latest evaluation, and an abandoned one leaves the pull request free.
 */
export interface PullRow {
  readonly number: number; readonly title: string; readonly author: string; readonly headRef: string; readonly headSha: string;
  readonly status: 'NEEDS_EVALUATION' | 'IN_PROGRESS' | 'AWAITING_REVIEW' | 'EVALUATION_FAILED' | 'OBLIGATIONS_FROZEN' | 'NEW_COMMITS';
  readonly evaluationId: string | null; readonly evaluatedSha?: string; readonly changeId?: string;
  /** OBLIGATIONS_FROZEN only: the frozen set of that evaluation (its latest version), for a direct link. */
  readonly frozenSetId?: string | null;
  /** The latest evaluation of the current head commit, when it was cancelled, failed or interrupted (change page: Restart). */
  readonly stopped?: StoppedEvaluation;
}
export interface StoppedEvaluation {
  readonly evaluationId: string; readonly status: 'CANCELLED' | 'FAILED' | 'INTERRUPTED'; readonly changeId: string;
  /** The model its consent named, whether the signed-in person gave that consent, and whether it already published requirements. */
  readonly llmModel: string; readonly consentedByMe: boolean; readonly published: boolean;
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
/** Statuses that leave a pull request free: never evaluated, or its evaluation stopped (failed, cancelled, interrupted). */
const FREE: readonly PullRow['status'][] = ['NEEDS_EVALUATION', 'EVALUATION_FAILED'];
const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9]/g, '').slice(0, 40);

export function PullsPage({ api, applicationId, fromChangeId, data, onEvaluating }: { api: Api; applicationId: string; fromChangeId?: string | undefined; data: PullsData; onEvaluating: (evaluationId: string) => void }) {
  // Opened from a change: Back returns to it, and it is the change the evaluation is for unless another is chosen.
  const from = data.changes.find(change => change.id === fromChangeId);
  const author = data.myRoles.includes('AUTHOR');
  // For one change: the pull request it already has, and which change (other than it) holds each other row.
  const own = from ? data.pulls.find(pull => pull.changeId === from.id && !FREE.includes(pull.status)) : undefined;
  const holder = (pull: PullRow) => from && pull.changeId && pull.changeId !== from.id && !FREE.includes(pull.status)
    ? data.changes.find(change => change.id === pull.changeId)?.title ?? 'another change' : null;
  const [selected, setSelected] = useState<PullRow | null>(null);
  const NEW = '__new__';
  const [changeId, setChangeId] = useState(from?.id ?? data.changes[0]?.id ?? NEW);
  const [confirmed, setConfirmed] = useState(false);
  const [requestKey, setRequestKey] = useState(newKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // The server refused because the change has moved on past this commit: the way forward is a change of its own.
  const [conflict, setConflict] = useState(false);
  const choose = (pull: PullRow) => {
    setSelected(pull); setConfirmed(false); setRequestKey(newKey()); setError(''); setConflict(false);
    // Evaluate again: the change this pull request was last evaluated for, when it is still listed.
    // Opened for one change, the evaluation is always for that change.
    if (!from && pull.changeId && data.changes.some(c => c.id === pull.changeId)) setChangeId(pull.changeId);
  };

  async function start() {
    if (!selected || !changeId || changeId === NEW || !confirmed || busy) return;
    setBusy(true); setError('');
    try {
      const evaluation = await api(`/api/changes/${changeId}/evaluations`, { method: 'POST',
        data: { pullNumber: selected.number, expectedHeadSha: selected.headSha, aiConfirmed: true, requestKey } }) as { id: string };
      onEvaluating(evaluation.id);
    } catch (err) {
      if (!isSessionEnded(err)) { setError(err instanceof Error ? err.message : String(err)); setConflict(NEEDS_OWN_CHANGE.includes(String((err as { code?: unknown }).code))); }
    } finally { setBusy(false); }
  }

  return (
    <div className="registration">
      {from ? <BackLink href={`#/changes/${from.id}`} to={from.title} /> : <BackLink href={`#/applications/${applicationId}`} to="Application" />}
      <div className="heading"><div><h1>Open pull requests</h1><p className="sub">From <code>{data.repository}</code>. Status is for each pull request's current head commit.</p>
        {from ? <p className="sub">Choose the pull request that implements <strong>{from.title}</strong>. A change takes one pull request; one that another change is using cannot be chosen.</p> : null}</div></div>
      {own ? <div className="notice"><strong>This change already uses pull request #{own.number}.</strong><span>Each change has one pull request, so no other one can be selected for it.</span></div> : null}
      <div className="form-error" role="alert">{error}</div>
      <section className="panel" aria-label="Pull requests"><div className="panel-body table-wrap">
        {data.pulls.length ? (
          <table className="change-table" aria-label="Open pull requests">
            <thead><tr><th scope="col">Pull request</th><th scope="col">Head commit</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Action</span></th></tr></thead>
            <tbody>{data.pulls.map(pull => (
              <tr key={pull.number} aria-current={selected?.number === pull.number ? 'true' : undefined}>
                <td><a href={`https://github.com/${data.repository}/pull/${pull.number}`} target="_blank" rel="noreferrer noopener">#{pull.number} {pull.title}</a><div className="small muted">{pull.headRef} · {pull.author}</div></td>
                <td><code title={pull.headSha}>{pull.headSha.slice(0, 7)}</code></td>
                <td><span className={STATUS[pull.status][1]}>{STATUS[pull.status][0]}</span>{pull.status === 'NEW_COMMITS' && pull.evaluatedSha ? <div className="small muted">Last evaluated at {pull.evaluatedSha.slice(0, 7)}</div> : null}
                  {holder(pull) ? <div className="small muted">Used by {holder(pull)}</div> : null}</td>
                <td>{from && (holder(pull) || (own && own.number !== pull.number))
                  ? (pull.evaluationId ? <a className="button" href={`#/evaluations/${pull.evaluationId}`}>View</a> : null)
                  : ['IN_PROGRESS', 'AWAITING_REVIEW', 'OBLIGATIONS_FROZEN'].includes(pull.status)
                  ? <a className="button" href={`#/evaluations/${pull.evaluationId}`}>{pull.status === 'IN_PROGRESS' ? 'Open' : 'View'}</a>
                  : <div className="actions">
                      {pull.status === 'EVALUATION_FAILED' ? <a className="button" href={`#/evaluations/${pull.evaluationId}`}>View</a> : null}
                      {from && pull.changeId !== from.id
                        ? <button type="button" className="button primary" disabled={!author} title={author ? undefined : 'Only an Author of this application can choose'} onClick={() => choose(pull)}
                            aria-label={`Select pull request #${pull.number}`}>Select</button>
                        : <button type="button" className="button" disabled={!author} title={author ? undefined : 'Only an Author of this application can evaluate'} onClick={() => choose(pull)}
                            aria-label={`${pull.status === 'NEEDS_EVALUATION' ? 'Evaluate' : 'Evaluate again'} pull request #${pull.number}`}>{pull.status === 'NEEDS_EVALUATION' ? 'Evaluate' : 'Evaluate again'}</button>}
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
          {from ? <p>For the change <strong>{from.title}</strong>.</p> : <div className="form-field"><label htmlFor="evaluate-change">Change this pull request implements</label>
            <select id="evaluate-change" value={changeId} onChange={event => { setChangeId(event.currentTarget.value); setRequestKey(newKey()); setError(''); setConflict(false); }}>
              {data.changes.map(change => <option key={change.id} value={change.id}>{change.title}</option>)}
              <option value={NEW}>＋ A new change for this pull request</option>
            </select>
            <p className="small muted">One change holds one line of commits, so give each pull request its own change.</p></div>}
          {conflict && !from ? <div className="notice warning"><strong>This pull request cannot go on that change.</strong><span>That change already belongs to another pull request, or has moved on to a newer commit. <button type="button" className="link-button" onClick={() => { setChangeId(NEW); setConflict(false); setError(''); }}>Create a new change for #{selected.number}</button></span></div> : null}
          {changeId === NEW ? <NewChangeForPull api={api} applicationId={applicationId} pull={selected} onCreated={id => { location.hash = `#/changes/${id}/pulls/${selected.number}`; }} /> : null}
          {changeId !== NEW ? (
            <>
          <div className="form-field"><span id="evaluate-commit-label">Commit evaluated</span><p aria-labelledby="evaluate-commit-label"><code>{selected.headSha}</code></p>
            <p className="small muted">Qivvera evaluates exactly this commit. If the pull request gets new commits, start a new evaluation; nothing carries over.</p></div>
          <label className="acknowledge"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.currentTarget.checked)} />
            {' '}Send this change's code excerpts, Jira, Xray and policy text to <strong>{data.llmModel ?? 'the configured model'}</strong> (the application's OpenRouter key) to propose obligations.</label>
          <div className="form-actions">
            <button type="button" className="button" onClick={() => setSelected(null)} disabled={busy}>Cancel</button>
            <button type="button" className="button primary" onClick={() => void start()} disabled={busy || !confirmed || !changeId || changeId === NEW} aria-describedby="evaluate-why">{busy ? 'Starting…' : 'Start evaluation'}</button>
          </div>
          <p id="evaluate-why" className="small muted">{confirmed ? 'Ready to start.' : 'Confirm the AI processing above to start.'}</p>
            </>
          ) : null}
        </div></section>
      ) : null}
    </div>
  );
}
