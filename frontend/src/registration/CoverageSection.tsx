import { useCallback, useEffect, useRef, useState } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { CoverageRecord, disagreements, scriptSummary } from './CoverageRecord';
import type { CoverageCheck, CoverageData } from './coverage-model';
import { POLL_MS } from './EvaluationPage';
import { Mark } from './VerificationProgress';
import type { MarkName } from './VerificationProgress';
import type { FrozenObligation } from './verification-model';

/**
 * Test coverage of a frozen set, step 2 of verification (spec/verification-workflow/SPEC-test-coverage.md). Shown once the
 * policy check has been submitted. `stage` changes with the policy check, and the coverage is then read again. AI is
 * confirmed for each check, so the box starts unticked. A late answer (an earlier read, or a page left) changes nothing.
 */
const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Green only when nothing is open: a gap is never shown as a success. */
function look(check: CoverageCheck | undefined): { tone: string; mark: MarkName } {
  if (!check) return { tone: 'tone-draft', mark: 'start' };
  if (check.status === 'RUNNING') return check.timedOut ? { tone: 'tone-draft', mark: 'start' } : { tone: 'tone-active', mark: 'wait' };
  if (check.status === 'FAILED') return { tone: 'tone-not-ready', mark: 'stop' };
  const clean = !check.trial && !check.outOfDate && check.items.length > 0 && check.items.every(i => i.scriptStatus === 'COVERED') && !disagreements(check);
  return clean ? { tone: 'tone-ready', mark: 'done' } : { tone: 'tone-waiting', mark: 'stop' };
}

function standing(check: CoverageCheck | undefined): string {
  if (!check) return 'Test coverage has not been checked.';
  const name = check.trial ? `Trial check ${check.number}` : `Check ${check.number}`;
  if (check.status === 'RUNNING') return check.timedOut ? `${name} had no answer for 60 minutes.` : `${name} is running: reading the tests${check.aiConfirmed ? ' and judging them' : ''}.`;
  if (check.status === 'FAILED') return `${name} failed.`;
  return `${name} is done. Test scripts: ${scriptSummary(check)}.`;
}

export function CoverageSection({ api, setId, stage, obligations, onStage }: {
  api: Api; setId: string; stage: string; obligations: readonly FrozenObligation[];
  /** Told when the latest check or its state changes, so what is built on it (the plan) is read again. */
  onStage?: (stage: string) => void;
}) {
  const [data, setData] = useState<CoverageData | null>(null);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [ticked, setTicked] = useState(false);
  const shown = useRef(true);
  const latestRead = useRef(0);
  const requestKey = useRef<string | null>(null);      // one per attempt, so a repeat after a lost answer is the same check
  const heading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    const read = ++latestRead.current;
    const current = () => shown.current && read === latestRead.current;
    try {
      const next = await api(`/api/frozen-sets/${setId}/coverage`) as CoverageData;
      if (current()) { setData(next); setReadError(''); }
    } catch (err) { if (current() && !isSessionEnded(err)) setReadError(messageOf(err)); }
  }, [api, setId]);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  useEffect(() => { void load(); }, [load, stage]);

  const last = data?.checks.at(-1);
  const step = last ? `${last.id}:${last.status}` : '';
  useEffect(() => { requestKey.current = null; setTicked(false); setActionError(''); }, [step, stage]);
  useEffect(() => { onStage?.(step); }, [step, onStage]);
  const running = last?.status === 'RUNNING' && !last.timedOut;
  useEffect(() => {
    if (!running) return;
    let asking = false;
    const timer = setInterval(() => {
      if (asking) return;
      asking = true;
      void load().finally(() => { asking = false; });
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  if (!readError && (!data || (!data.roundId && !data.checks.length))) return null;

  async function start(body: Record<string, unknown>) {
    if (busy) return;
    requestKey.current ??= newKey();
    setBusy(true); setActionError('');
    let accepted = false;
    try {
      await api(`/api/frozen-sets/${setId}/coverage`, { method: 'POST', data: { requestKey: requestKey.current, ...body } });
      accepted = true;
    } catch (err) {
      if (!shown.current || isSessionEnded(err)) return;
      if (typeof (err as { status?: unknown }).status === 'number') requestKey.current = null;
      setActionError(messageOf(err));
    }
    if (!shown.current) return;
    if (accepted) { requestKey.current = null; setTicked(false); }
    await load();
    if (!shown.current) return;
    setBusy(false);
    if (accepted) heading.current?.focus();
  }

  const { tone, mark } = look(last);
  const offered = !!data?.canStart && !!data.roundId && data.agentsConfigured;
  const action = data?.trialRequired ? 'Check coverage as a trial' : last ? 'Check again' : 'Check test coverage';

  return (
    <section className="panel verification coverage" aria-labelledby="coverage-heading"><div className="panel-body">
      <h2 id="coverage-heading" tabIndex={-1} ref={heading}>Test coverage</h2>
      <div className={`vf-banner ${tone}`}>
        <span className="vf-badge" key={step}><Mark name={mark} /></span>
        <div>
          <p role="status">{data ? standing(last) : ''}</p>
          <p className="vf-next">Which accepted obligations the automation repository&apos;s test scripts and the Xray test cases already check. No test is run and nothing is changed.</p>
        </div>
        {running ? <span className="vf-sweep" aria-hidden="true" /> : null}
      </div>
      <div className="form-error" role="alert">{actionError || readError}</div>
      {!data && readError ? <button type="button" className="button" onClick={() => void load()}>Reload test coverage</button> : null}
      {last?.outOfDate ? <p className="small"><strong>This check was made before the latest policy check.</strong></p> : null}
      {last?.trial ? <p className="small"><strong>Trial:</strong> some obligations had no policy. A trial gives no result and does not clear them.</p> : null}
      {last ? <p className="small muted">Started by {last.startedBy} on <time dateTime={last.startedAt}>{new Date(last.startedAt).toLocaleString()}</time>, {last.aiConfirmed ? 'with AI' : 'without AI'}
        {last.automationCommit ? <>; {last.automationTests} tests read from {last.automationRepository} at <code>{last.automationCommit.slice(0, 7)}</code></> : null}
        {last.caseNote ? <>. Xray: {last.caseNote}</> : <>; {last.caseTotal} Xray tests.</>}</p> : null}
      {last?.failureMessage ? <p>{last.failureMessage}</p> : null}
      {data && !data.automationConfigured ? <p className="small">This application has no automation repository, so there are no test scripts to check.</p> : null}
      {data && !data.agentsConfigured ? <p className="small">This deployment has no agents service, so the check cannot run.</p> : null}
      {offered && data ? <>
        {data.trialRequired ? <p className="small">Some obligations have no policy, so this can only be a trial: it gives no result and does not clear them.</p> : null}
        {data.ai.available ? (
          <label className="acknowledge"><input type="checkbox" checked={ticked} disabled={busy} onChange={event => setTicked(event.currentTarget.checked)} />
            <span>Send the accepted obligations with their policies&apos; text, the test code of the automation repository and the Xray test cases
              to <strong>{data.ai.model}</strong> (the application&apos;s OpenRouter key) to judge coverage and to find tests that disagree. Test code is sent as written, including anything its authors put in it. Without this, nothing is
              sent to a model and only the possible tests are listed.</span></label>
        ) : <p className="small muted">No AI model is configured for this set, so only the possible tests are listed.</p>}
        <div className="form-actions">
          <button type="button" className="button primary" disabled={busy}
            onClick={() => void start({ roundId: data.roundId, aiConfirmed: data.ai.available && ticked, trial: data.trialRequired })}>{busy ? 'Starting…' : action}</button>
        </div>
      </> : null}
      {last?.status === 'DONE' ? <CoverageRecord check={last} obligations={obligations} /> : null}
      {data && data.checks.length > 1 ? <>
        <h3 className="vf-earlier">Earlier checks</h3>
        {data.checks.slice(0, -1).reverse().map(check => (
          <details key={check.id} className="vf-round">
            <summary>{standing(check)}</summary>
            {check.status === 'DONE' ? <CoverageRecord check={check} obligations={obligations} /> : <p className="small">{check.failureMessage}</p>}
          </details>))}
      </> : null}
    </div></section>
  );
}
