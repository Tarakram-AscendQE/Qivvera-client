import { useEffect, useRef, useState } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';

/**
 * One evaluation's progress (prototype screen 4): the pinned commit, its status and the timeline, polled every 2 s
 * while it is not final. Polling stops when the page goes away or the evaluation is final. Cancel is for Authors.
 */
export const POLL_MS = 2000;
export interface StepRow { readonly stepKey: string; readonly attempt: number; readonly status: string; readonly failureCode?: string | null; readonly toolCalls?: number }
export interface EvaluationData {
  readonly id: string; readonly applicationId: string; readonly changeId?: string; readonly changeTitle: string; readonly repository: string; readonly pullNumber: number;
  readonly prTitle: string; readonly prUrl: string; readonly headSha: string; readonly status: string; readonly final: boolean; readonly llmModel: string;
  readonly requestedBy: string; readonly createdAt: string; readonly supersededBy: string | null; readonly myRoles: readonly string[];
  readonly failureCode?: string | null; readonly steps?: readonly StepRow[]; readonly frozenSetId?: string | null;
}
/** Statuses that change only when someone acts: the page stops polling there. */
const SETTLED = ['AWAITING_REVIEW', 'IN_REVIEW', 'FAILED', 'INTERRUPTED'];
const STEP: Record<string, string> = {
  start: 'Read the pull request', index: 'Re-index', 'agent.change_analyst': 'Change Analyst', 'agent.business_analyst': 'Business Analyst',
  'agent.code_impact_analyst': 'Code Impact Analyst', 'agent.policy_analyst': 'Policy Analyst', 'agent.risk_historian': 'Risk Historian',
  'agent.api_contract_analyst': 'API Contract Analyst', 'agent.test_coverage_analyst': 'Test Coverage Analyst', 'agent.obligation_writer': 'Obligation Writer',
  validate: 'Validation and Critic', publish: 'Publish for review',
};
const STEP_STATUS: Record<string, string> = { RUNNING: 'Running', DONE: 'Done', FAILED: 'Failed', SKIPPED: 'Skipped', QUEUED: 'Queued' };
const FAILURE: Record<string, string> = {
  EXTERNAL_AI_DISABLED: 'External AI is switched off for this deployment, so the agents did not run and nothing was sent to a model.',
  OUTPUT_INVALID: 'An agent kept answering in a form Qivvera could not check. Evaluate again.',
  TOOL_LIMIT: 'An agent used up its 50 tool calls without finishing. Evaluate again.',
  HEARTBEAT_LOST: 'The agents stopped reporting progress (the service may have restarted). Evaluate again.',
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
        {['AWAITING_REVIEW', 'IN_REVIEW', 'FROZEN'].includes(evaluation.status) ? <p><a href={`#/evaluations/${evaluation.id}/review`}>{evaluation.status === 'FROZEN' ? 'See the reviewed obligations' : 'Review the proposed obligations'}</a></p> : null}
        {evaluation.status === 'FROZEN' && evaluation.frozenSetId ? <p><a href={`#/frozen-sets/${evaluation.frozenSetId}`}>Open the frozen obligation set</a></p> : null}
        {evaluation.supersededBy ? <p><a href={`#/evaluations/${evaluation.supersededBy}`}>Open the newer evaluation</a></p> : null}
        {!evaluation.final && evaluation.myRoles.includes('AUTHOR') ? <div className="form-actions"><button type="button" className="button" onClick={() => void cancel()} disabled={busy}>{busy ? 'Cancelling…' : 'Cancel evaluation'}</button></div> : null}
      </div></section>
      {evaluation.steps?.length ? (
        <section className="panel" aria-labelledby="steps-heading"><div className="panel-body table-wrap">
          <h2 id="steps-heading">Steps</h2>
          <table className="change-table" aria-label="Workflow steps">
            <thead><tr><th scope="col">Step</th><th scope="col">Attempt</th><th scope="col">Status</th><th scope="col">Tool calls</th></tr></thead>
            <tbody>{evaluation.steps.map(step => (
              <tr key={`${step.stepKey}-${step.attempt}`}><td>{STEP[step.stepKey] ?? step.stepKey}</td><td>{step.attempt}</td>
                <td>{STEP_STATUS[step.status] ?? step.status}{step.failureCode ? <span className="muted"> ({step.failureCode})</span> : null}</td><td>{step.toolCalls ?? 0}</td></tr>))}</tbody>
          </table>
        </div></section>
      ) : null}
      <section className="panel" aria-labelledby="timeline-heading"><div className="panel-body">
        <h2 id="timeline-heading">Timeline</h2>
        <ol className="check-results" aria-live="polite">{events.map(e => <li key={e.seq}><span className="small muted">{new Date(e.at).toLocaleTimeString()}</span> {e.message}</li>)}</ol>
      </div></section>
    </div>
  );
}
