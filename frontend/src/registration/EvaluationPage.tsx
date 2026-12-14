import { useEffect, useRef, useState } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { AgentPipeline } from './AgentPipeline';
import { NextStep } from './NextStep';
import { rejectedFromReview } from './RejectedStatements';
import type { StepRow } from './pipeline-model';

/**
 * One evaluation's progress (prototype screen 4): the pinned commit, its status and the live agent workflow, polled every 2 s
 * while it is not final. Polling stops when the page goes away or the evaluation is final. Cancel is for Authors.
 */
export const POLL_MS = 2000;
export type { StepRow };
export interface EvaluationData {
  readonly id: string; readonly applicationId: string; readonly changeId?: string; readonly changeTitle: string; readonly repository: string; readonly pullNumber: number;
  readonly prTitle: string; readonly prUrl: string; readonly headSha: string; readonly status: string; readonly final: boolean; readonly llmModel: string;
  readonly requestedBy: string; readonly createdAt: string; readonly supersededBy: string | null; readonly myRoles: readonly string[];
  readonly failureCode?: string | null; readonly steps?: readonly StepRow[]; readonly frozenSetId?: string | null;
}
/** Statuses that change only when someone acts: the page stops polling there. */
const SETTLED = ['AWAITING_REVIEW', 'IN_REVIEW', 'FAILED', 'INTERRUPTED'];
const FAILURE: Record<string, string> = {
  EXTERNAL_AI_DISABLED: 'External AI is switched off for this deployment, so the agents did not run and nothing was sent to a model.',
  OUTPUT_INVALID: 'An agent kept answering in a form Qivvera could not check. Evaluate again.',
  TOOL_LIMIT: 'An agent used up its 50 tool calls without finishing. Evaluate again.',
  HEARTBEAT_LOST: 'The agents stopped reporting progress (the service may have restarted). Evaluate again.',
  REVISION_CONFLICT: 'This change moved on to a newer revision while the agents were working, so their requirements could not be saved. Open the change, then evaluate the newest commit of the pull request.',
  RUN_NOT_STARTED: 'The agents never started this evaluation. Evaluate again.',
};
interface EventRow { readonly seq: number; readonly kind: string; readonly message: string; readonly at: string }
const LABEL: Record<string, [string, string]> = {
  QUEUED: ['Queued', 'pill tone-active'], INDEXING: ['Re-indexing', 'pill tone-active'], ANALYSING: ['Agents working', 'pill tone-active'],
  AWAITING_REVIEW: ['Awaiting review', 'pill tone-waiting'], IN_REVIEW: ['In review', 'pill tone-waiting'], FROZEN: ['Obligations frozen', 'pill tone-ready'],
  FAILED: ['Failed', 'pill tone-not-ready'], INTERRUPTED: ['Interrupted', 'pill tone-waiting'], CANCELLED: ['Cancelled', 'pill'], SUPERSEDED: ['Superseded', 'pill'],
};

export function EvaluationPage({ api, initial, initialEvents }: { api: Api; initial: EvaluationData; initialEvents: readonly EventRow[] }) {
  const [evaluation, setEvaluation] = useState(initial);
  const [events, setEvents] = useState(initialEvents);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const last = useRef(initialEvents.at(-1)?.seq ?? 0);

  useEffect(() => {
    if (evaluation.final || SETTLED.includes(evaluation.status)) return;
    let alive = true;
    const timer = setInterval(async () => {
      try {
        const next = await api(`/api/evaluations/${evaluation.id}/events?after=${last.current}`) as { status: string; final: boolean; events: EventRow[] };
        if (!alive) return;
        if (next.events.length) { last.current = next.events.at(-1)!.seq; setEvents(old => [...old, ...next.events]); }
        if (next.status !== evaluation.status || next.final) setEvaluation(await api(`/api/evaluations/${evaluation.id}`) as EvaluationData);
      } catch (err) { if (alive && !isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
    }, POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [api, evaluation.id, evaluation.status, evaluation.final]);

  // Once the double-check has run, read which statements it rejected for missing evidence. Supplementary: if the read fails, nothing is shown.
  const validated = !!evaluation.steps?.some(s => s.stepKey === 'validate' && s.status === 'DONE') || ['AWAITING_REVIEW', 'IN_REVIEW', 'FROZEN'].includes(evaluation.status);
  const [rejected, setRejected] = useState<readonly string[]>([]);
  useEffect(() => {
    if (!validated) return;
    let alive = true;
    api(`/api/evaluations/${evaluation.id}/review`).then(review => { if (alive) setRejected(rejectedFromReview(review as Parameters<typeof rejectedFromReview>[0])); })
      .catch(() => {});
    return () => { alive = false; };
  }, [api, evaluation.id, validated]);

  async function cancel() {
    if (busy) return;
    setBusy(true); setError('');
    try { setEvaluation({ ...(await api(`/api/evaluations/${evaluation.id}/cancel`, { method: 'POST', data: {} }) as EvaluationData), myRoles: evaluation.myRoles, changeTitle: evaluation.changeTitle }); }
    catch (err) { if (!isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  const [label, tone] = LABEL[evaluation.status] ?? [evaluation.status, 'pill'];
  return (
    <div className="registration">
      {evaluation.changeId
        ? <a className="back" href={`#/changes/${evaluation.changeId}`}>← {evaluation.changeTitle}</a>
        : <a className="back" href={`#/applications/${evaluation.applicationId}/pulls`}>← Pull requests</a>}
      <div className="heading"><div><h1>Evaluation of pull request #{evaluation.pullNumber}</h1>
        <p className="sub">For change <strong>{evaluation.changeTitle}</strong> · <a href={evaluation.prUrl} target="_blank" rel="noreferrer noopener">{evaluation.prTitle}</a></p></div></div>
      <div className="form-error" role="alert">{error}</div>
      <section className="panel" aria-label="Evaluation"><div className="panel-body">
        <p><span className={tone}>{label}</span> Commit <code title={evaluation.headSha}>{evaluation.headSha}</code> (fixed for this evaluation)</p>
        <p className="small muted">Started {new Date(evaluation.createdAt).toLocaleString()} by {evaluation.requestedBy} · model {evaluation.llmModel}</p>
        {evaluation.status === 'QUEUED' ? <p className="small muted">Waiting for the agents service to start this evaluation.</p> : null}
        {['FAILED', 'INTERRUPTED'].includes(evaluation.status) ? <p className="form-error">{FAILURE[evaluation.failureCode ?? ''] ?? `The evaluation failed (${evaluation.failureCode ?? 'no code'}). Evaluate again.`}</p> : null}
        {!evaluation.final && evaluation.myRoles.includes('AUTHOR') ? <div className="form-actions"><button type="button" className="button" onClick={() => void cancel()} disabled={busy}>{busy ? 'Cancelling…' : 'Cancel evaluation'}</button></div> : null}
      </div></section>
      <AgentPipeline steps={evaluation.steps ?? []} events={events} live={!evaluation.final && !SETTLED.includes(evaluation.status)} statusLabel={label} startedAt={evaluation.createdAt} rejected={rejected} />
      <NextStep evaluation={evaluation} />
    </div>
  );
}
