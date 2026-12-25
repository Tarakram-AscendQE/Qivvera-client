import { useCallback, useEffect, useRef, useState } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { POLL_MS } from './EvaluationPage';

/**
 * Verification of a frozen set, step 1: the policy mapping's rounds (spec/verification-workflow/SPEC-policy-mapping.md).
 * Loaded when shown and asked again while a round runs; a late answer (an earlier read, or a page that has been left)
 * changes nothing. AI is confirmed for each round, so the box starts unticked every time.
 */
export interface VerificationRound {
  readonly id: string; readonly round: number; readonly status: 'RUNNING' | 'AWAITING_AUTHOR' | 'PASSED' | 'STOPPED' | 'FAILED';
  readonly aiConfirmed: boolean; readonly timedOut: boolean; readonly failureMessage: string | null; readonly startedBy: string; readonly startedAt: string;
  readonly items: readonly { readonly obligationId: string; readonly state: 'LINKED' | 'NO_POLICY' }[];
}
export interface VerificationData {
  readonly myRoles: readonly string[]; readonly agentsConfigured: boolean; readonly policiesConfigured: boolean;
  readonly ai: { readonly available: boolean; readonly model: string | null };
  readonly canStart: boolean; readonly canCheckAgain: boolean; readonly rounds: readonly VerificationRound[];
}

const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The one sentence that says where verification stands; announced to screen readers when it changes. */
function standing(round: VerificationRound | undefined): string {
  if (!round) return 'Verification has not started.';
  const name = `Round ${round.round}`;
  if (round.status === 'RUNNING') {
    if (round.timedOut) return `${name} had no answer for 60 minutes.`;
    return `${name} is running: reading the policies${round.aiConfirmed ? ' and proposing links' : ''}.`;
  }
  if (round.status === 'FAILED') return `${name} failed.`;
  if (round.status === 'AWAITING_AUTHOR') return `${name} is waiting for an Author to confirm the policy links.`;
  const total = round.items.length;
  if (round.status === 'PASSED') {
    return `${name} passed: ${total === 1 ? 'the accepted obligation rests' : `all ${total} accepted obligations rest`} on a policy. Test coverage is not built yet.`;
  }
  const missing = round.items.filter(item => item.state === 'NO_POLICY').length;
  const who = total === 1 ? 'obligation has' : missing === 1 ? 'obligations has' : 'obligations have';
  return `${name} stopped: ${missing} of ${total} accepted ${who} no policy.`;
}

export function VerificationSection({ api, setId, digest, digestVerified }: { api: Api; setId: string; digest: string; digestVerified: boolean }) {
  const [data, setData] = useState<VerificationData | null>(null);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [ticked, setTicked] = useState(false);
  const shown = useRef(true);
  const latestRead = useRef(0);
  // One request key per attempt: a repeat after a lost answer returns the same round instead of starting another.
  const requestKey = useRef<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    const read = ++latestRead.current;
    const current = () => shown.current && read === latestRead.current;
    try {
      const next = await api(`/api/frozen-sets/${setId}/verification`) as VerificationData;
      if (current()) { setData(next); setReadError(''); }
    } catch (err) { if (current() && !isSessionEnded(err)) setReadError(messageOf(err)); }
  }, [api, setId]);
  useEffect(() => { shown.current = true; void load(); return () => { shown.current = false; }; }, [load]);

  const last = data?.rounds.at(-1);
  // A new round on screen ends the attempt that led to it, even when its answer was lost: nothing is carried into the next one.
  const lastId = last?.id;
  useEffect(() => { requestKey.current = null; setTicked(false); setActionError(''); }, [lastId]);
  const running = last?.status === 'RUNNING' && !last.timedOut;
  useEffect(() => {
    if (!running) return;
    let asking = false;
    const timer = setInterval(() => {
      if (asking) return;                         // the last answer has not come yet
      asking = true;
      void load().finally(() => { asking = false; });
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  /** Start verification (no round yet) or Check again. Sent once; what is stored is read again afterwards either way. */
  async function begin(again: boolean, aiConfirmed: boolean) {
    if (busy) return;
    requestKey.current ??= newKey();
    setBusy(true); setActionError('');
    let accepted = false;
    try {
      await api(`/api/frozen-sets/${setId}/verification${again ? '/check-again' : ''}`,
        { method: 'POST', data: { requestKey: requestKey.current, ...(again ? {} : { digest }), aiConfirmed } });
      accepted = true;
    } catch (err) {
      if (!shown.current || isSessionEnded(err)) return;
      // A definite answer ends this attempt; without one (no status) the same key is kept for a retry.
      if (typeof (err as { status?: unknown }).status === 'number') requestKey.current = null;
      setActionError(messageOf(err));
    }
    if (!shown.current) return;
    if (accepted) { requestKey.current = null; setTicked(false); }
    await load();
    if (!shown.current) return;
    setBusy(false);
    // The button that was pressed is gone: keep the keyboard and the reader in this section.
    if (accepted) heading.current?.focus();
  }

  const author = data?.myRoles.includes('AUTHOR') ?? false;
  const again = !!last;
  const stuck = !!last && (last.status === 'FAILED' || last.status === 'STOPPED' || last.timedOut);
  const offered = !!data && (again ? data.canCheckAgain : data.canStart);
  const blocked = !digestVerified ? 'The stored set no longer matches its digest, so it cannot be verified.'
    : !data?.policiesConfigured ? 'This application has no policies repository, so there is nothing to verify against.'
    : !data.agentsConfigured ? 'This deployment has no agents service, so verification cannot run.' : '';
  const action = again ? 'Check again' : 'Start verification';

  return (
    <section className="panel verification" aria-labelledby="verification-heading"><div className="panel-body">
      <h2 id="verification-heading" tabIndex={-1} ref={heading}>Verification</h2>
      <p role="status">{data ? standing(last) : readError ? '' : 'Loading verification…'}</p>
      <div className="form-error" role="alert">{actionError || readError}</div>
      {!data && readError ? <button type="button" className="button" onClick={() => void load()}>Reload verification</button> : null}
      {data && !last ? <p className="small muted">Each accepted obligation is checked against the policies repository. One with no policy stops the round.</p> : null}
      {last ? <p className="small muted">Started by {last.startedBy} on <time dateTime={last.startedAt}>{new Date(last.startedAt).toLocaleString()}</time>, {last.aiConfirmed ? 'with AI' : 'without AI'}.</p> : null}
      {last?.failureMessage ? <p>{last.failureMessage}</p> : null}
      {data && !author && !last ? <p className="small">An Author on this application can start it.</p> : null}
      {data && !author && stuck ? <p className="small">An Author on this application can use Check again.</p> : null}
      {data && author && !offered && (!last || stuck) ? <p className="small">This application is archived. Restore it to verify.</p> : null}
      {offered && blocked ? <p className="small">{blocked}</p> : null}
      {data && offered && !blocked ? <>
        {data.ai.available ? (
          <label className="acknowledge"><input type="checkbox" checked={ticked} disabled={busy} onChange={event => setTicked(event.currentTarget.checked)} />
            {' '}Send the accepted obligations and the policy texts to <strong>{data.ai.model}</strong> (the application&apos;s OpenRouter key) to propose policy links.
            Without this, nothing is sent to a model and the links are made by hand.</label>
        ) : <p className="small muted">No AI model is configured for this set, so links are made by hand.</p>}
        <div className="form-actions">
          <button type="button" className="button primary" disabled={busy} onClick={() => void begin(again, data.ai.available && ticked)}>{busy ? 'Starting…' : action}</button>
        </div>
      </> : null}
    </div></section>
  );
}
