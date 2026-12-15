import { useState, type ReactNode } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { AddObligation } from './AddObligation';
import type { Draft } from './DecisionPanel';
import { ObligationDetail } from './ObligationDetail';
import { ReviewFindings } from './ReviewFindings';
import { SpeculationSection } from './SpeculationSection';
import { ObligationRail, ReviewSummary } from './ReviewSummary';
import { applyFilter, nextNeedingAction, needsAction, speculationView, type Filter, type ReviewData } from './review-model';

export type { ReviewData, ReviewObligation } from './review-model';

/**
 * Authority review of one evaluation's obligations: each with the facts behind it, their exact quotes and the evidence they came
 * from. A summary of the whole review on top, the obligations as a list beside the one being read, and that one in full.
 * Actions follow the role on the application and today's review rules (the server decides; buttons only appear where they can
 * work). Every action carries the version shown, so an old page cannot act on a newer version; after each action the page
 * reloads what the server now says and moves to the next obligation that needs this person. Decisions need a reason.
 */
const DONE: Record<string, string> = { SUBMIT: 'submitted for review', WITHDRAW: 'withdrawn', ACCEPT: 'accepted', REJECT: 'rejected', REQUEST_CLARIFICATION: 'question sent' };

export function ReviewPage({ api, initial, onFreeze }: { api: Api; initial: ReviewData; onFreeze?: (data: ReviewData) => ReactNode }) {
  const [data, setData] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [filter, setFilter] = useState<Filter>('ALL');
  const [picked, setPicked] = useState<string | null>(null);
  const [moved, setMoved] = useState(false);          // the page chose the obligation (after a decision): put focus on it
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const author = data.myRoles.includes('AUTHOR'), authority = data.myRoles.includes('POLICY_AUTHORITY');
  const open = ['AWAITING_REVIEW', 'IN_REVIEW'].includes(data.evaluation.status);

  const shown = applyFilter(data.obligations, filter);
  // Opens on the one that is chosen; else the first that is waiting on this person; else the first.
  const current = shown.find(o => o.id === picked) ?? shown.find(o => needsAction(o, data.myRoles)) ?? shown[0] ?? null;
  const select = (id: string) => { setPicked(id); setMoved(false); };

  async function reload() { const fresh = await api(`/api/evaluations/${data.evaluation.id}/review`) as ReviewData; setData(fresh); return fresh; }
  async function act(o: ReviewData['obligations'][number], action: string, extra: Record<string, unknown> = {}) {
    if (busy) return;
    setBusy(o.id); setError(''); setStatus('');
    try {
      await api(`/api/evaluations/${data.evaluation.id}/obligations/${o.id}/review`, { method: 'POST', data: { action, version: o.version, ...extra } });
      const fresh = await reload();
      setDrafts(old => { const { [o.id]: _gone, ...rest } = old; return rest; });
      const next = ['ACCEPT', 'REJECT', 'REQUEST_CLARIFICATION'].includes(action) ? nextNeedingAction(fresh.obligations, fresh.myRoles, o.id) : undefined;
      setFilter('ALL'); setPicked(next?.id ?? o.id); setMoved(!!next);
      setStatus(`"${o.title}": ${DONE[action]}.${next ? ` Next: "${next.title}".` : ''}`);
    } catch (err) { if (!isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(null); }
  }

  return (
    <div className="registration rv-page">
      <a className="back" href={`#/evaluations/${data.evaluation.id}`}>← Evaluation</a>
      <div className="heading"><div><h1>Review obligations</h1>
        <p className="sub">For change <strong>{data.evaluation.changeTitle}</strong> · <a href={data.evaluation.prUrl} target="_blank" rel="noreferrer noopener">pull request #{data.evaluation.pullNumber}</a> at <code>{data.evaluation.headSha.slice(0, 7)}</code></p></div></div>
      <div className="form-error" role="alert">{error}</div>
      <p role="status" className="small rv-status">{status}</p>
      <ReviewSummary obligations={data.obligations} filter={filter} selectedId={current?.id ?? null} onFilter={f => { setFilter(f); setPicked(null); }} onSelect={select} />
      {!open ? <p className="small muted">This evaluation is {data.evaluation.status.toLowerCase().replace('_', ' ')}; nothing can change here.</p> : null}
      {onFreeze ? onFreeze(data) : null}

      <div className="rv-layout">
        <ObligationRail obligations={shown} selectedId={current?.id ?? null} onSelect={select} />
        {current ? (
          <ObligationDetail key={current.id} o={current} open={open} author={author} authority={authority} busy={!!busy} focusHeading={moved}
            flags={data.flags.filter(f => f.kind !== 'DROPPED_CITATION' && f.candidate === current.title)}
            draft={drafts[current.id] ?? { reason: '', criticality: current.criticality }} onDraft={d => setDrafts(old => ({ ...old, [current.id]: d }))}
            onAct={(action, extra) => void act(current, action, extra)} />) : null}
      </div>
      {authority && open && data.obligations.some(o => needsAction(o, data.myRoles)) && current && !needsAction(current, data.myRoles)
        ? <p className="small muted rv-hint">Other obligations still need a decision: pick one from the list.</p> : null}

      <SpeculationSection view={speculationView(data)} canAct={open && author} />

      {open && author ? <AddObligation api={api} evaluationId={data.evaluation.id} onAdded={async () => { await reload(); setStatus('Obligation added as a draft.'); }} /> : null}
      <ReviewFindings data={data} shownTitles={new Set(data.obligations.map(o => o.title))} />
    </div>
  );
}
