import { useState, type FormEvent, type ReactNode } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';

/**
 * Authority review of one evaluation's obligations: each with the facts behind it, their exact quotes and the evidence
 * they came from. Actions follow the role on the application and today's review rules (the server decides; buttons
 * only appear where they can work). Every action carries the version shown, so an old page cannot act on a newer
 * version; after each action the page reloads what the server now says. Decisions need a reason.
 */
interface Citation { readonly label: string; readonly evidenceKind: string; readonly title: string; readonly quote: string; readonly externalRef: string; readonly url: string | null }
interface Fact { readonly id: string; readonly statement: string; readonly kind: string; readonly step: string; readonly citations: readonly Citation[] }
export interface ReviewObligation {
  readonly id: string; readonly version: number; readonly statement: string; readonly criticality: string; readonly reviewState: string;
  readonly proposedBy: string; readonly title: string; readonly category: string; readonly suggestedSeverity: string | null; readonly verificationIntent: string;
  readonly acceptanceCriteria: readonly string[]; readonly affectedComponents: readonly string[]; readonly affectedApis: readonly string[]; readonly origin: string;
  readonly facts: readonly Fact[]; readonly lastAction: { readonly action: string; readonly actor: string; readonly rationale: string; readonly at: string } | null;
}
export interface ReviewData {
  readonly evaluation: { readonly id: string; readonly applicationId: string; readonly changeId: string; readonly changeTitle: string; readonly pullNumber: number;
    readonly headSha: string; readonly status: string; readonly prUrl: string };
  readonly myRoles: readonly string[]; readonly obligations: readonly ReviewObligation[];
  readonly flags: readonly { readonly kind: string; readonly detail: string; readonly raisedBy: string; readonly candidate: string | null }[];
  readonly dropped: readonly { readonly title: string; readonly reason: string }[];
  readonly counts: Record<string, number>; readonly canFreeze: boolean;
}
const STATE: Record<string, [string, string]> = {
  DRAFT: ['Draft', 'pill'], IN_REVIEW: ['In review', 'pill tone-waiting'], CLARIFICATION_REQUIRED: ['Question asked', 'pill tone-waiting'],
  ACCEPTED: ['Accepted', 'pill tone-ready'], REJECTED: ['Rejected', 'pill tone-not-ready'],
};
const LEVELS = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];

export function ReviewPage({ api, initial, onFreeze }: { api: Api; initial: ReviewData; onFreeze?: (data: ReviewData) => ReactNode }) {
  const [data, setData] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const author = data.myRoles.includes('AUTHOR'), authority = data.myRoles.includes('POLICY_AUTHORITY');
  const open = ['AWAITING_REVIEW', 'IN_REVIEW'].includes(data.evaluation.status);

  async function reload() { setData(await api(`/api/evaluations/${data.evaluation.id}/review`) as ReviewData); }
  async function act(o: ReviewObligation, action: string, extra: Record<string, unknown> = {}) {
    if (busy) return;
    setBusy(o.id); setError(''); setStatus('');
    try {
      await api(`/api/evaluations/${data.evaluation.id}/obligations/${o.id}/review`, { method: 'POST', data: { action, version: o.version, ...extra } });
      await reload();
      setStatus(`"${o.title}": ${({ SUBMIT: 'submitted for review', WITHDRAW: 'withdrawn', ACCEPT: 'accepted', REJECT: 'rejected', REQUEST_CLARIFICATION: 'question sent' } as Record<string, string>)[action]}.`);
    } catch (err) { if (!isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(null); }
  }

  return (
    <div className="registration">
      <a className="back" href={`#/evaluations/${data.evaluation.id}`}>← Evaluation</a>
      <div className="heading"><div><h1>Review obligations</h1>
        <p className="sub">For change <strong>{data.evaluation.changeTitle}</strong> · <a href={data.evaluation.prUrl} target="_blank" rel="noreferrer noopener">pull request #{data.evaluation.pullNumber}</a> at <code>{data.evaluation.headSha.slice(0, 7)}</code></p></div></div>
      <div className="form-error" role="alert">{error}</div>
      <p role="status" className="small">{status}</p>
      <p className="small muted">{Object.entries(data.counts).filter(([, n]) => n).map(([s, n]) => `${n} ${(STATE[s]?.[0] ?? s).toLowerCase()}`).join(' · ') || 'No obligations yet.'}
        {!open ? ` This evaluation is ${data.evaluation.status.toLowerCase().replace('_', ' ')}; nothing can change here.` : ''}</p>
      {onFreeze ? onFreeze(data) : null}

      {data.obligations.map(o => {
        const [label, tone] = STATE[o.reviewState] ?? [o.reviewState, 'pill'];
        return (
          <section key={o.id} className="panel" aria-labelledby={`ob-${o.id}`}><div className="panel-body">
            <h2 id={`ob-${o.id}`}>{o.title} <span className={tone}>{label}</span></h2>
            <p>{o.statement}</p>
            <p className="small muted">{o.category} · criticality <strong>{o.criticality}</strong>{o.suggestedSeverity ? ` (agents suggested ${o.suggestedSeverity})` : ''} · {o.origin === 'MANUAL' ? 'added by hand' : 'proposed by the agents'} for {o.proposedBy} · version {o.version}</p>
            <h3>Acceptance criteria</h3>
            <ul>{o.acceptanceCriteria.map((c, i) => <li key={i}>{c}</li>)}</ul>
            <p className="small"><strong>How it could be verified:</strong> {o.verificationIntent}</p>
            {o.facts.length ? (<><h3>Evidence</h3>
              <ul>{o.facts.map(f => (
                <li key={f.id}>{f.statement} <span className="small muted">({f.kind.toLowerCase().replace('_', ' ')}, {f.step.replace('agent.', '').replaceAll('_', ' ')})</span>
                  {f.citations.map((c, i) => (
                    <blockquote key={i} className="small"><q>{c.quote}</q> — [{c.label}] {c.url ? <a href={c.url} target="_blank" rel="noreferrer noopener">{c.title}</a> : c.title}</blockquote>))}
                </li>))}</ul></>) : <p className="small muted">No facts: added by hand.</p>}
            {o.lastAction ? <p className="small muted">Last: {o.lastAction.action.toLowerCase().replaceAll('_', ' ')} by {o.lastAction.actor}{o.lastAction.rationale ? ` — "${o.lastAction.rationale}"` : ''}</p> : null}
            {open && author && ['DRAFT', 'CLARIFICATION_REQUIRED'].includes(o.reviewState) ? (
              <div className="form-actions"><button type="button" className="button primary" disabled={!!busy} onClick={() => void act(o, 'SUBMIT')}>Submit for review</button></div>) : null}
            {open && author && o.reviewState === 'IN_REVIEW' ? (
              <div className="form-actions"><button type="button" className="button" disabled={!!busy} onClick={() => void act(o, 'WITHDRAW')}>Withdraw</button></div>) : null}
            {open && authority && o.reviewState === 'IN_REVIEW' ? <Decision o={o} busy={!!busy} onDecide={(action, extra) => void act(o, action, extra)} /> : null}
          </div></section>);
      })}

      {open && author ? <AddObligation api={api} evaluationId={data.evaluation.id} onAdded={async () => { await reload(); setStatus('Obligation added as a draft.'); }} /> : null}

      {data.flags.length || data.dropped.length ? (
        <section className="panel" aria-labelledby="flags-heading"><div className="panel-body">
          <h2 id="flags-heading">What validation found</h2>
          <ul>{data.flags.map((f, i) => <li key={i}><strong>{f.kind.toLowerCase().replaceAll('_', ' ')}</strong> ({f.raisedBy === 'CRITIC' ? 'Critic' : 'code check'}){f.candidate ? ` on "${f.candidate}"` : ''}: {f.detail}</li>)}</ul>
          {data.dropped.length ? (<><h3>Not sent to review</h3><ul>{data.dropped.map((d, i) => <li key={i}>{d.title}: {d.reason}</li>)}</ul></>) : null}
        </div></section>) : null}
    </div>
  );
}

function Decision({ o, busy, onDecide }: { o: ReviewObligation; busy: boolean; onDecide: (action: string, extra: Record<string, unknown>) => void }) {
  const [reason, setReason] = useState('');
  const [criticality, setCriticality] = useState(o.criticality);
  const ok = reason.trim().length >= 10;
  return (
    <fieldset className="decision"><legend>Your decision</legend>
      <div className="form-field"><label htmlFor={`reason-${o.id}`}>Reason *</label>
        <textarea id={`reason-${o.id}`} value={reason} maxLength={2000} onChange={e => setReason(e.currentTarget.value)} aria-describedby={`reason-hint-${o.id}`} />
        <p id={`reason-hint-${o.id}`} className="small muted">At least 10 characters. It is kept in the obligation's history.</p></div>
      <div className="form-field"><label htmlFor={`crit-${o.id}`}>Criticality if accepted</label>
        <select id={`crit-${o.id}`} value={criticality} onChange={e => setCriticality(e.currentTarget.value)}>{LEVELS.map(l => <option key={l} value={l}>{l}</option>)}</select></div>
      <div className="form-actions">
        <button type="button" className="button primary" disabled={busy || !ok} onClick={() => onDecide('ACCEPT', { rationale: reason.trim(), criticality })}>Accept</button>
        <button type="button" className="button" disabled={busy || !ok} onClick={() => onDecide('REQUEST_CLARIFICATION', { rationale: reason.trim() })}>Ask for clarification</button>
        <button type="button" className="button" disabled={busy || !ok} onClick={() => onDecide('REJECT', { rationale: reason.trim() })}>Reject</button>
      </div>
    </fieldset>
  );
}

function AddObligation({ api, evaluationId, onAdded }: { api: Api; evaluationId: string; onAdded: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget), value = (k: string) => String(form.get(k) ?? '').trim();
    setBusy(true); setError('');
    try {
      await api(`/api/evaluations/${evaluationId}/obligations`, { method: 'POST', data: { title: value('add-title'), statement: value('add-statement'), category: value('add-category'),
        verificationIntent: value('add-verify'), acceptanceCriteria: value('add-criteria').split('\n').map(s => s.trim()).filter(Boolean) } });
      (event.target as HTMLFormElement).reset();
      await onAdded();
    } catch (err) { if (!isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  return (
    <section className="panel" aria-labelledby="add-heading"><div className="panel-body">
      <h2 id="add-heading">Add an obligation by hand</h2>
      <div className="form-error" role="alert">{error}</div>
      <form onSubmit={event => void submit(event)}>
        <div className="form-field"><label htmlFor="add-title">Title *</label><input id="add-title" name="add-title" required maxLength={300} /></div>
        <div className="form-field"><label htmlFor="add-statement">Statement *</label><textarea id="add-statement" name="add-statement" required maxLength={4000} /></div>
        <div className="form-field"><label htmlFor="add-category">Category *</label><input id="add-category" name="add-category" required maxLength={100} /></div>
        <div className="form-field"><label htmlFor="add-verify">How it could be verified *</label><textarea id="add-verify" name="add-verify" required maxLength={2000} /></div>
        <div className="form-field"><label htmlFor="add-criteria">Acceptance criteria * (one per line)</label><textarea id="add-criteria" name="add-criteria" required /></div>
        <div className="form-actions"><button type="submit" className="button" disabled={busy}>{busy ? 'Adding…' : 'Add as draft'}</button></div>
      </form>
    </div></section>
  );
}
