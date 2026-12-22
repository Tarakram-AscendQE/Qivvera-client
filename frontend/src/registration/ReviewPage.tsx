import { useEffect, useRef, useState, type ReactNode } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { AddObligation } from './AddObligation';
import { GenerationsPanel } from './GenerationsPanel';
import type { Draft } from './DecisionPanel';
import { ObligationDetail } from './ObligationDetail';
import { ReviewFindings } from './ReviewFindings';
import { QualityCard } from './QualityCard';
import { SendAllForReview } from './SendAllForReview';
import { SpeculationSection } from './SpeculationSection';
import { SpecGaps } from './SpecGaps';
import { ObligationRail, ReviewSummary } from './ReviewSummary';
import { applyFilter, draftsToSend, keptIdeas, nextNeedingAction, needsAction, speculationView, type Filter, type Idea, type ReviewData } from './review-model';
import { BackLink } from '../shared/BackLink';

export type { ReviewData, ReviewObligation } from './review-model';

/**
 * Authority review of one evaluation's obligations: each with the facts behind it, their exact quotes and the evidence they came
 * from. A summary of the whole review on top, the obligations as a list beside the one being read, and that one in full.
 * Actions follow the role on the application and today's review rules (the server decides; buttons only appear where they can
 * work). Every action carries the version shown, so an old page cannot act on a newer version; after each action the page
 * reloads what the server now says and moves to the next obligation that needs this person. Decisions need a reason.
 * The same goes for the ideas under "Agent-Speculated Obligations": one request at a time for the whole page, the reload after it, and where
 * focus goes next are decided here. An answer that arrives after this page has gone (another review opened, session ended) changes nothing.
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
  const [focusIdea, setFocusIdea] = useState<{ id: string } | null>(null);   // where an idea action wants focus: a card's id or 'HEADING'
  const [prefill, setPrefill] = useState<{ statement: string } | null>(null);   // a new object each pick, so picking again fills again
  const [statusFocus, setStatusFocus] = useState(0);   // counts up when a message should be read out: the button that caused it may be gone
  const alive = useRef(true), sending = useRef(false), statusLine = useRef<HTMLParagraphElement>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { if (statusFocus) statusLine.current?.focus(); }, [statusFocus]);
  const author = data.myRoles.includes('AUTHOR'), authority = data.myRoles.includes('POLICY_AUTHORITY');
  const reviewing = ['AWAITING_REVIEW', 'IN_REVIEW'].includes(data.evaluation.status), inactive = data.evaluation.isActive === false;
  const open = reviewing && !inactive;   // a generation that is set aside is read-only until it is made active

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

  /**
   * Send every draft on screen for review in one request, naming each by the id and version shown (so a page that is out of date is refused,
   * not sent). One request at a time, never repeated by itself: an answer that never arrived leaves the outcome unknown, and the message says so.
   */
  async function sendAll() {
    const shownDrafts = draftsToSend(data.obligations);
    if (busy || sending.current || !shownDrafts.length) return;
    sending.current = true; setBusy('SEND_ALL'); setError(''); setStatus('');
    try {
      const answer = await api(`/api/evaluations/${data.evaluation.id}/submit-for-review`,
        { method: 'POST', data: { expected: shownDrafts.map(o => ({ id: o.id, version: o.version })) } }) as { submitted?: number };
      if (!alive.current) return;
      try { await reload(); }
      catch (err) { if (alive.current && !isSessionEnded(err)) setError(`Sent, but the page could not reload what the server now says (${err instanceof Error ? err.message : String(err)}). Reload the page.`); return; }
      if (!alive.current) return;
      const n = Number.isInteger(answer?.submitted) ? answer.submitted! : shownDrafts.length;
      setFilter('ALL');
      setStatus(`${n} ${n === 1 ? 'obligation' : 'obligations'} sent for review.`); setStatusFocus(k => k + 1);
    } catch (err) {
      if (!alive.current || isSessionEnded(err)) return;
      const message = err instanceof Error ? err.message : String(err), http = typeof (err as { status?: unknown }).status === 'number';
      // The server answered: show its reason (a conflict also means this page was out of date, so read it again). No answer: say the outcome is unknown.
      setError(http ? message : `${message} The send may or may not have happened: reload the page to see where each obligation is.`);
      if ((err as { status?: unknown }).status === 409) { try { await reload(); } catch { /* the refusal itself is what matters; the page keeps what it has */ } }
    } finally { sending.current = false; if (alive.current) setBusy(null); }
  }

  /** Submit an idea to the Policy Authority or dismiss it. Answers null when done, or the server's refusal for the card that asked. */
  async function actOnIdea(idea: Idea, kind: 'submit' | 'dismiss', words: string): Promise<{ error: string } | null> {
    if (busy || sending.current) return null;
    sending.current = true; setBusy(idea.id); setError(''); setStatus('');
    const kept = keptIdeas(data), at = kept.findIndex(i => i.id === idea.id);
    try {
      const answer = await api(`/api/evaluations/${data.evaluation.id}/speculations/${idea.id}/${kind}`,
        { method: 'POST', data: kind === 'submit' ? { note: words } : { reason: words } }) as { obligationId?: string };
      if (!alive.current) return null;
      let fresh: ReviewData;
      try { fresh = await reload(); }
      catch (err) { if (alive.current && !isSessionEnded(err)) setError(`Done, but the page could not reload what the server now says (${err instanceof Error ? err.message : String(err)}). Reload the page.`); return null; }
      if (!alive.current) return null;
      if (kind === 'submit') {
        const made = fresh.obligations.find(o => o.id === answer.obligationId);
        setFilter('ALL'); setPicked(made?.id ?? null); setMoved(!!made);
        setStatus(`"${idea.title}": submitted to the Policy Authority. It is now in the list.`);
      } else {
        const stillKept = new Set(keptIdeas(fresh).map(i => i.id)), next = kept.slice(at + 1).find(i => stillKept.has(i.id));
        setFocusIdea({ id: next?.id ?? 'HEADING' });
        setStatus(`"${idea.title}": dismissed.${next ? ` Next: "${next.title}".` : ''}`);
      }
      return null;
    } catch (err) {
      if (!alive.current || isSessionEnded(err)) return null;
      const message = err instanceof Error ? err.message : String(err);
      // A conflict means the page was out of date (another Author acted, or the evaluation moved on): read it again, and if the idea
      // is no longer waiting there is no card left to show the message beside, so it goes to the top of the page.
      if ((err as { status?: unknown }).status === 409) {
        try {
          const fresh = await reload();
          if (alive.current && !keptIdeas(fresh).some(i => i.id === idea.id)) { setError(message); return null; }
        } catch { /* the refusal itself is what matters; the page keeps what it has */ }
      }
      return { error: message };
    } finally { sending.current = false; if (alive.current) setBusy(null); }
  }

  return (
    <div className="registration rv-page">
      <BackLink href={`#/evaluations/${data.evaluation.id}`} to="Evaluation" />
      <div className="heading"><div><h1>Review obligations</h1>
        <p className="sub">For change <strong>{data.evaluation.changeTitle}</strong> · <a href={data.evaluation.prUrl} target="_blank" rel="noreferrer noopener">pull request #{data.evaluation.pullNumber}</a> at <code>{data.evaluation.headSha.slice(0, 7)}</code></p></div></div>
      <div className="form-error" role="alert">{error}</div>
      <p role="status" className="small rv-status" tabIndex={-1} ref={statusLine}>{status}</p>
      <ReviewSummary obligations={data.obligations} filter={filter} selectedId={current?.id ?? null} onFilter={f => { setFilter(f); setPicked(null); }} onSelect={select} />
      {!open ? <p className="small muted">{reviewing ? 'This is not the active generation. Make it active to work on it.' : `This evaluation is ${data.evaluation.status.toLowerCase().replace('_', ' ')}; nothing can change here.`}</p> : null}
      <GenerationsPanel key={data.evaluation.id} api={api} changeId={data.evaluation.changeId} evaluationId={data.evaluation.id} pullNumber={data.evaluation.pullNumber}
        headSha={data.evaluation.headSha} author={author} />
      {data.quality ? <QualityCard quality={data.quality} /> : null}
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
      {/* Below the obligations, so an Author reads what they are sending before sending all of it. */}
      {open && author ? <SendAllForReview obligations={data.obligations} otherAuthorities={data.reviewers?.policyAuthorities} alsoAuthority={authority}
        busy={!!busy} sending={busy === 'SEND_ALL'} onSend={() => void sendAll()} /> : null}

      <SpeculationSection view={speculationView(data)}
        actions={{ canAct: open && author, busy: !!busy, onSubmit: (idea, note) => actOnIdea(idea, 'submit', note), onDismiss: (idea, reason) => actOnIdea(idea, 'dismiss', reason), focus: focusIdea }} />

      <SpecGaps gaps={data.specGaps ?? []} onAdd={open && author ? statement => setPrefill({ statement }) : null} />

      {open && author ? <AddObligation api={api} evaluationId={data.evaluation.id} prefill={prefill} onAdded={async () => { await reload(); setStatus('Obligation added as a draft.'); }} /> : null}
      <ReviewFindings data={data} shownTitles={new Set(data.obligations.map(o => o.title))} />
    </div>
  );
}
