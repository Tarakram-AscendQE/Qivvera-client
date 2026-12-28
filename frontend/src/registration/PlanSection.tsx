import { useCallback, useEffect, useRef, useState } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { answerPath, isOpen } from './conflict-model';
import { PlanRecord, lineHeading } from './PlanRecord';
import { planCounts } from './plan-model';
import type { Operation, Plan, PlanData } from './plan-model';
import { Mark } from './VerificationProgress';
import type { MarkName } from './VerificationProgress';

/**
 * The verification plan of a frozen set, step 3 of verification (spec/verification-workflow/SPEC-verification-plan.md). Shown
 * once coverage was checked; `stage` changes with the coverage and policy checks, and the plan is then read again. Every change
 * is saved as the next version, and approval is of the exact digest on the page. A late answer changes nothing.
 */
const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Green only when it is approved, still current, and leaves no obligation unchecked and no question open. */
function look(plan: Plan | null, questions: number): { tone: string; mark: MarkName } {
  if (!plan) return { tone: 'tone-draft', mark: 'start' };
  if (plan.staleReason) return { tone: 'tone-not-ready', mark: 'stop' };
  if (!plan.approval) return { tone: 'tone-waiting', mark: plan.blockers.length ? 'stop' : 'wait' };
  return questions || plan.body.trial || plan.body.lines.some(l => l.action === 'GAP') ? { tone: 'tone-waiting', mark: 'done' } : { tone: 'tone-ready', mark: 'done' };
}

function standing(plan: Plan | null, questions: number): string {
  if (!plan) return 'There is no verification plan yet.';
  const name = `Version ${plan.version}${plan.body.trial ? ' (trial)' : ''}`;
  const state = plan.staleReason ? 'is out of date' : plan.approval ? 'is approved by the Author' : plan.blockers.length ? 'cannot be approved yet' : 'is waiting for the Author\'s approval';
  return `${name} ${state}: ${questions ? `${questions} question${questions === 1 ? '' : 's'} to answer, ` : ''}${planCounts(plan.body)}.`;
}

export function PlanSection({ api, setId, stage, onStage }: {
  api: Api; setId: string; stage: string;
  /** Told when the plan, its approval, its freshness or an answer changes, so the test runs and the result are read again. */
  onStage?: (stage: string) => void;
}) {
  const [data, setData] = useState<PlanData | null>(null);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [focusOn, setFocusOn] = useState<{ id: string } | null>(null);
  const shown = useRef(true);
  const latestRead = useRef(0);
  const attempt = useRef<{ request: string; key: string } | null>(null);     // the same request again after a lost answer keeps its key
  const heading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    const read = ++latestRead.current;
    const current = () => shown.current && read === latestRead.current;
    try {
      const next = await api(`/api/frozen-sets/${setId}/plans`) as PlanData;
      if (current()) { setData(next); setReadError(''); }
    } catch (err) { if (current() && !isSessionEnded(err)) setReadError(messageOf(err)); }
  }, [api, setId]);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  useEffect(() => { void load(); }, [load, stage]);
  // After the new version is on the page: the line may have moved, so the keyboard is put back on its heading.
  useEffect(() => { if (focusOn) (document.getElementById(focusOn.id) ?? heading.current)?.focus(); }, [focusOn]);

  const plan = data?.plan ?? null;
  const answers = data?.conflicts.reduce((sum, q) => sum + q.answers.length, 0) || '';
  const step = plan ? `${plan.id}:${plan.approval ? 'approved' : ''}:${plan.staleReason ? 'stale' : ''}:${answers}` : '';
  useEffect(() => { onStage?.(step); }, [step, onStage]);
  if (!plan && !stage) return null;

  async function send(path: string, body: Record<string, unknown>, keyed: boolean, focusId: string) {
    if (busy) return;
    const request = JSON.stringify([path, body]);
    if (keyed && attempt.current?.request !== request) attempt.current = { request, key: newKey() };
    setBusy(true); setActionError(''); setNotice('');
    let accepted = false;
    try {
      const answer = await api(path, { method: 'POST', data: keyed ? { requestKey: attempt.current!.key, ...body } : body }) as { readonly notice?: string | null };
      setNotice(answer.notice ?? '');
      accepted = true;
    } catch (err) {
      if (!shown.current || isSessionEnded(err)) return;
      if (typeof (err as { status?: unknown }).status === 'number') attempt.current = null;
      setActionError(messageOf(err));
    }
    if (!shown.current) return;
    if (accepted) attempt.current = null;
    await load();
    if (!shown.current) return;
    setBusy(false);
    if (accepted) setFocusOn({ id: focusId });
  }
  const save = (operations: Operation[], obligationId?: string) => {
    if (plan) void send(`/api/plans/${plan.id}/versions`, { digest: plan.digest, changes: operations }, true, obligationId ? lineHeading(obligationId) : 'plan-heading');
  };

  const questions = data?.conflicts.filter(isOpen).length ?? 0;
  const { tone, mark } = look(plan, questions);
  return (
    <section className="panel verification plan" aria-labelledby="plan-heading"><div className="panel-body">
      <h2 id="plan-heading" tabIndex={-1} ref={heading}>Verification plan</h2>
      <div className={`vf-banner ${tone}`}>
        <span className="vf-badge" key={`${plan?.id}:${!!plan?.approval}:${!!plan?.staleReason}`}><Mark name={mark} /></span>
        <div>
          <p role="status">{data ? standing(plan, questions) : ''}</p>
          <p className="vf-next">What will be checked for each accepted obligation, and with which test. Code builds it from the coverage check; the Author changes and approves it. Approving it runs nothing.</p>
        </div>
      </div>
      <div className="form-error" role="alert">{actionError || readError}</div>
      {readError ? <button type="button" className="button" onClick={() => void load()}>Reload the plan</button> : null}
      <p className="small rn-notice" role="status">{notice}</p>
      {plan?.staleReason ? <p><strong>{plan.staleReason}</strong></p> : null}
      {plan?.body.trial ? <p className="small"><strong>Trial:</strong> some obligations had no policy. A trial gives no result and does not clear them.</p> : null}
      {data?.makeBlocked && (!plan || (plan.staleReason && plan.staleReason !== data.makeBlocked.message)) ? <p className="small">{data.makeBlocked.message}</p> : null}
      {data && !plan && !data.makeBlocked && !data.canMake ? <p className="small">An Author of this application can make the plan.</p> : null}
      {data?.canMake ? <>
        {plan ? <p className="small">A new plan starts again from the latest coverage check. Changes made to version {plan.version} are not carried over.</p> : null}
        <div className="form-actions"><button type="button" className="button primary" disabled={busy}
          onClick={() => void send(`/api/frozen-sets/${setId}/plans`, { coverageCheckId: data.coverageCheckId }, true, 'plan-heading')}>{busy ? 'Working…' : plan ? 'Make a new plan' : 'Make the plan'}</button></div>
      </> : null}
      {plan ? <>
        {data?.canChange ? <p className="small">Each change is saved at once as a new version{plan.approval ? ', which needs approval again' : ''}.</p> : null}
        <PlanRecord plan={plan} tests={data?.canChange ? data.tests : null} busy={busy} onSave={save}
          questions={{ asked: data?.conflicts ?? [], canAnswer: !!data?.canAnswer, onAnswer: (q, answer) => void send(answerPath(q), { ...answer }, false, lineHeading(q.obligationId)) }} />
        {plan.blockers.length && !plan.staleReason && !plan.approval ? <div className="pl-blocked"><h3>Before it can be approved</h3>
          <ul>{plan.blockers.map(b => <li key={b.code}>{b.message}</li>)}</ul></div> : null}
        {plan.approval ? <p className="small">Approved by the Author, {plan.approval.approvedBy}, on <time dateTime={plan.approval.approvedAt}>{new Date(plan.approval.approvedAt).toLocaleString()}</time>.
          This is not an independent approval.</p> : null}
        {plan.runProblem && !plan.staleReason && !plan.blockers.length ? <p className="small"><strong>It cannot be run as it is.</strong> {plan.runProblem.message}</p> : null}
        {data?.canApprove ? <div className="pl-approve">
          <p>Approving says that you agree each listed test checks its obligation as shown. The latest commits are read from GitHub again first.</p>
          <p className="small muted">You approve exactly this version: <code>{plan.digest}</code></p>
          <button type="button" className="button primary" disabled={busy} onClick={() => void send(`/api/plans/${plan.id}/approve`, { digest: plan.digest }, false, 'plan-heading')}>{busy ? 'Working…' : `Approve version ${plan.version}`}</button>
        </div> : null}
        {data && data.history.length > 1 ? <details className="vf-file"><summary>{data.history.length} versions</summary>
          <ul className="pl-changes" aria-label="Versions">{data.history.map(v => <li key={v.id} className="small">Version {v.version}, by {v.createdBy} on {new Date(v.createdAt).toLocaleString()},
            {v.approvedBy ? ` approved by ${v.approvedBy}` : ' not approved'}.</li>)}</ul></details> : null}
      </> : null}
    </div></section>
  );
}
