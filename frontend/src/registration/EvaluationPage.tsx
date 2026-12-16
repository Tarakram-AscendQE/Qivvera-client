import { useEffect, useRef, useState } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { AgentPipeline, toneOf, type FeedEvent, type RunOutcome } from './AgentPipeline';
import { rejectedFromReview } from './RejectedStatements';
import { buildPipeline, stepLabel, totals, type StepRow } from './pipeline-model';
import { BackLink } from '../shared/BackLink';

/**
 * One evaluation's progress: a header card (progress ring, status, the pinned commit, who started it with which model,
 * Cancel or Run again), the live agent workflow (AgentPipeline), and the result once the obligations exist: the page's
 * one way into the review. Polled every 2 s while it is not final; polling stops when the page goes away or the evaluation is final. Cancel
 * is for Authors. Run again opens the change, where Restart evaluation reuses the consent (change/ChangeHero.tsx).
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
type EventRow = FeedEvent;
/** The status in words, and its tone in the header (theme.css .ev-status.*): words always, colour as well. */
const LABEL: Record<string, [string, string]> = {
  QUEUED: ['Queued', ''], INDEXING: ['Re-indexing', ''], ANALYSING: ['Agents working', ''],
  AWAITING_REVIEW: ['Awaiting review', 'done'], IN_REVIEW: ['In review', 'done'], FROZEN: ['Obligations frozen', 'done'],
  FAILED: ['Failed', 'bad'], INTERRUPTED: ['Interrupted', 'warn'], CANCELLED: ['Cancelled', 'cancel'], SUPERSEDED: ['Superseded', 'cancel'],
};
const READY = ['AWAITING_REVIEW', 'IN_REVIEW', 'FROZEN'];
const STOPPED = ['CANCELLED', 'FAILED', 'INTERRUPTED'];
/** The review data the page reads: rejected statements, and the obligations with the step each statement came from. */
interface ReviewRead { readonly flags: readonly { readonly kind: string; readonly detail: string }[]; readonly obligations?: readonly { readonly facts?: readonly { readonly id: string; readonly step?: string | null }[] }[] }
interface Found { readonly count: number; readonly sources: readonly (readonly [string, number])[] }

/** Obligations proposed, and how many of the statements behind them each step contributed (one statement counted once). */
function found(review: ReviewRead): Found | null {
  if (!Array.isArray(review.obligations)) return null;
  const facts = new Map<string, string>();
  for (const obligation of review.obligations) for (const fact of obligation.facts ?? []) facts.set(fact.id, fact.step ?? '');
  const bySource = new Map<string, number>();
  for (const step of facts.values()) bySource.set(step, (bySource.get(step) ?? 0) + 1);
  return { count: review.obligations.length, sources: [...bySource.entries()].sort((a, b) => b[1] - a[1]) };
}

const when = (iso: string): string => {
  const at = new Date(iso);
  return at.toDateString() === new Date().toDateString() ? at.toLocaleTimeString() : at.toLocaleString();
};

const Icon = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;

/**
 * Shown once the agents have proposed obligations, and the page's one way into their review: how many, where their
 * statements came from, and Review N obligations (or the frozen set). If the counts could not be read, it still links
 * to the review without them.
 */
function Result({ evaluation, result }: { evaluation: EvaluationData; result: Found | null }) {
  const frozen = evaluation.status === 'FROZEN', total = result ? result.sources.reduce((sum, [, n]) => sum + n, 0) : 0;
  const review = `#/evaluations/${evaluation.id}/review`;
  let x = 0;
  const way = frozen ? <a className="ev-btn primary" href={review}>See the reviewed obligations</a>
    : !result ? <a className="ev-btn primary" href={review}>Review the proposed obligations</a>
    : result.count ? <a className="ev-btn primary" href={review}>{`Review ${result.count} ${result.count === 1 ? 'obligation' : 'obligations'}`}</a> : null;
  const set = frozen && evaluation.frozenSetId ? <a className="ev-btn ghost" href={`#/frozen-sets/${evaluation.frozenSetId}`}>Open the frozen obligation set</a> : null;
  return (
    <section className="ev-result" aria-labelledby="ev-result-heading">
      {/* What was found reads as one column, the breakdown under its sentence; the ways on stand apart on the right. */}
      <div className="ev-result-main">
        <h2 id="ev-result-heading"><span className="ev-ok" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg></span>
          {frozen ? 'Reviewed and frozen' : 'Ready for review'}</h2>
        <p>{!result ? (frozen ? 'The proposed obligations were reviewed and frozen.' : 'The agents have finished and proposed obligations. Next, each one is reviewed: accepted, rejected, or sent back with a question.')
          : result.count
          ? <>The agents proposed <b>{result.count}</b> {result.count === 1 ? 'obligation' : 'obligations'} for this change. {frozen ? 'Each one was reviewed and the set is frozen.' : 'Nothing is decided until a person reviews them: each one is accepted, rejected, or sent back with a question.'}</>
          : 'The agents finished without proposing any obligations for this change.'}</p>
        {result && total ? (
          <div className="ev-breakdown">
            <div className="ev-big"><b>{result.count}</b><span>proposed {result.count === 1 ? 'obligation' : 'obligations'} · their statements by source</span></div>
            <svg className="ev-mix" aria-hidden="true" focusable="false">
              {result.sources.map(([step, n]) => { const w = n / total * 100, at = x; x += w; return <rect key={step} className={toneOf(step || null)} x={`${at}%`} y="0" height="10" rx="5" width={`${Math.max(w - 0.6, 0.6)}%`} />; })}
            </svg>
            <ul className="ev-legend">{result.sources.map(([step, n]) => (
              <li key={step}><i className={toneOf(step || null)} aria-hidden="true" />{step ? stepLabel(step) : 'Other'}<b>{n}</b><span className="sr-only">{n === 1 ? ' statement' : ' statements'}</span></li>))}</ul>
          </div>) : null}
      </div>
      {way || set ? <div className="ev-acts">{way}{set}</div> : null}
    </section>
  );
}

export function EvaluationPage({ api, initial, initialEvents }: { api: Api; initial: EvaluationData; initialEvents: readonly EventRow[] }) {
  const [evaluation, setEvaluation] = useState(initial);
  const [events, setEvents] = useState(initialEvents);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const last = useRef(initialEvents.at(-1)?.seq ?? 0);

  useEffect(() => {
    if (evaluation.final || SETTLED.includes(evaluation.status)) return;
    let alive = true, asking = false;
    const timer = setInterval(async () => {
      if (asking) return;                          // the last answer has not come yet: asking again would list the same events twice
      asking = true;
      try {
        const next = await api(`/api/evaluations/${evaluation.id}/events?after=${last.current}`) as { status: string; final: boolean; events: EventRow[] };
        if (!alive) return;
        if (next.events.length) { last.current = next.events.at(-1)!.seq; setEvents(old => [...old, ...next.events]); }
        // The boxes are drawn from the recorded steps, and a step starting or finishing is an event while the overall status stays "analysing".
        // So read the steps again whenever anything new happened, not only when the status changed, or the boxes fall behind the log.
        if (next.events.length || next.status !== evaluation.status || next.final) {
          const fresh = await api(`/api/evaluations/${evaluation.id}`) as EvaluationData;
          if (alive) setEvaluation(fresh);
        }
      } catch (err) { if (alive && !isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
      finally { asking = false; }
    }, POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [api, evaluation.id, evaluation.status, evaluation.final]);

  // Once the double-check has run, read which statements it rejected for missing evidence. Supplementary: if the read fails, nothing is shown.
  const validated = !!evaluation.steps?.some(s => s.stepKey === 'validate' && s.status === 'DONE') || ['AWAITING_REVIEW', 'IN_REVIEW', 'FROZEN'].includes(evaluation.status);
  const [rejected, setRejected] = useState<readonly string[]>([]);
  const [result, setResult] = useState<Found | null>(null);
  const ready = READY.includes(evaluation.status);
  useEffect(() => {
    if (!validated) return;
    let alive = true;
    api(`/api/evaluations/${evaluation.id}/review`).then(raw => {
      if (!alive) return;
      const review = raw as ReviewRead;
      setRejected(rejectedFromReview(review));
      setResult(found(review));
    }).catch(() => {});
    return () => { alive = false; };
  }, [api, evaluation.id, validated, ready]);

  async function cancel() {
    if (busy) return;
    setBusy(true); setError('');
    try { setEvaluation({ ...(await api(`/api/evaluations/${evaluation.id}/cancel`, { method: 'POST', data: {} }) as EvaluationData), myRoles: evaluation.myRoles, changeTitle: evaluation.changeTitle }); }
    catch (err) { if (!isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  const [label, tone] = LABEL[evaluation.status] ?? [evaluation.status, 'cancel'];
  const live = !evaluation.final && !SETTLED.includes(evaluation.status);
  const outcome: RunOutcome = live ? 'live' : ready ? 'finished' : evaluation.status === 'CANCELLED' ? 'cancelled' : 'stopped';
  const [filter, setFilter] = useState<string | null>(null);
  const [copied, setCopied] = useState('');
  useEffect(() => { if (!copied) return; const t = setTimeout(() => setCopied(''), 2000); return () => clearTimeout(t); }, [copied]);
  const steps = evaluation.steps ?? [];
  // The same count as the Steps total under the flow, so the ring and the numbers never disagree.
  const sum = totals(buildPipeline(steps, live), steps);
  const pct = sum.total ? Math.round(sum.done / sum.total * 100) : 0;
  const author = evaluation.myRoles.includes('AUTHOR');
  const endNote = ready ? (result ? `All the agents' steps finished. ${result.count} ${result.count === 1 ? 'obligation is' : 'obligations are'} ${evaluation.status === 'FROZEN' ? 'reviewed and frozen' : 'ready for review'}.` : "All the agents' steps finished.")
    : evaluation.status === 'CANCELLED' ? 'Evaluation cancelled. Finished steps are kept in the log.'
    : evaluation.status === 'SUPERSEDED' ? 'A newer evaluation replaced this one.'
    : 'The evaluation stopped before it finished. Finished steps are kept in the log.';

  function copy() {
    const done = (word: string) => setCopied(word);
    if (!navigator.clipboard) { done('Copying is not available here. The full commit is in the hash button\'s tooltip.'); return; }
    navigator.clipboard.writeText(evaluation.headSha).then(() => done('Commit hash copied'), () => done('The commit hash could not be copied.'));
  }
  // Turned ready while the person is watching: bring the result into view once, gently.
  const resultRef = useRef<HTMLDivElement>(null), wasReady = useRef(ready);
  useEffect(() => {
    if (ready && !wasReady.current) {
      const calm = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
      resultRef.current?.scrollIntoView?.({ block: 'nearest', behavior: calm ? 'auto' : 'smooth' });
    }
    wasReady.current = ready;
  }, [ready]);

  return (
    <div className="registration ev-page">
      {evaluation.changeId
        ? <BackLink href={`#/changes/${evaluation.changeId}`} to={evaluation.changeTitle} />
        : <BackLink href={`#/applications/${evaluation.applicationId}/pulls`} to="Pull requests" />}
      <section className="ev-head" aria-label="Evaluation">
        <div className="ev-ring" aria-hidden="true">
          <svg viewBox="0 0 60 60">
            <defs><linearGradient id="ev-ring-grad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" className="ev-c-blue" /><stop offset="1" className="ev-c-mint" /></linearGradient></defs>
            <circle className="ev-ring-trk" cx="30" cy="30" r="25" />
            <circle className="ev-ring-val" cx="30" cy="30" r="25" strokeDasharray="157" strokeDashoffset={157 - 157 * pct / 100} />
          </svg>
          <span>{pct}%</span>
        </div>
        <div className="ev-head-main">
          <div className="ev-h-row">
            <h1>{live ? 'Evaluating' : 'Evaluation of'} pull request #{evaluation.pullNumber}</h1>
            <span className={`ev-status${tone ? ` ${tone}` : ''}`}><i aria-hidden="true" />{label}</span>
          </div>
          <p className="ev-for">For change <strong>{evaluation.changeTitle}</strong> · <a href={evaluation.prUrl} target="_blank" rel="noreferrer noopener">{evaluation.prTitle}</a></p>
          <div className="ev-meta">
            <button type="button" className="ev-hash" title={evaluation.headSha} aria-label={`Copy the full commit ${evaluation.headSha}`} onClick={copy}>
              {evaluation.headSha.slice(0, 7)}<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V5a1 1 0 0 1 1-1h10" /></svg>
            </button>
            <span className="ev-pin">Commit fixed for this evaluation</span>
            <span><Icon d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2" /><time dateTime={evaluation.createdAt} title={new Date(evaluation.createdAt).toLocaleString()}>Started {when(evaluation.createdAt)}</time></span>
            <span><Icon d="M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4 21a8 8 0 0 1 16 0" /><span className="sr-only">Started by </span>{evaluation.requestedBy}</span>
            <span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3" /><path d="M9 9h6v6H9z" /></svg><span className="sr-only">Model </span>{evaluation.llmModel}</span>
          </div>
          {evaluation.status === 'QUEUED' ? <p className="ev-note">Waiting for the agents service to start this evaluation.</p> : null}
          {['FAILED', 'INTERRUPTED'].includes(evaluation.status) ? <p className="form-error ev-note">{FAILURE[evaluation.failureCode ?? ''] ?? `The evaluation failed (${evaluation.failureCode ?? 'no code'}). Evaluate again.`}</p> : null}
          <div className="form-error ev-alert" role="alert">{error}</div>
        </div>
        <div className="ev-head-actions">
          {!evaluation.final && author ? <button type="button" className="ev-btn danger" onClick={() => void cancel()} disabled={busy}>{busy ? 'Cancelling…' : 'Cancel evaluation'}</button> : null}
          {STOPPED.includes(evaluation.status) && author && evaluation.changeId ? (
            <a className="ev-btn ghost" href={`#/changes/${evaluation.changeId}`} title="Opens the change, where Restart evaluation starts it again">
              <Icon d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5" />Run again</a>) : null}
          {evaluation.supersededBy ? <a className="ev-btn primary" href={`#/evaluations/${evaluation.supersededBy}`}>Open the newer evaluation</a> : null}
        </div>
      </section>
      <AgentPipeline steps={steps} events={events} outcome={outcome} startedAt={evaluation.createdAt} rejected={rejected}
        obligations={ready && result ? result.count : null} endNote={endNote} filter={filter} onFilter={setFilter} />
      {ready ? <div ref={resultRef} className="ev-result-slot"><Result evaluation={evaluation} result={result} /></div> : null}
      {copied ? <div className="ev-toast" role="status"><Icon d="M5 12.5l4.5 4.5L19 7.5" />{copied}</div> : null}
    </div>
  );
}
