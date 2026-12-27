import { useCallback, useEffect, useRef, useState } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { POLL_MS } from './EvaluationPage';
import type { AddedLink, Decision, FrozenObligation, VerificationData, VerificationRound } from './verification-model';
import { Mark, VerificationSteps } from './VerificationProgress';
import type { MarkName } from './VerificationProgress';
import { VerificationRecord } from './VerificationRecord';
import { VerificationReview } from './VerificationReview';

/**
 * Verification of a frozen set, step 1: the policy mapping's rounds (spec/verification-workflow/SPEC-policy-mapping.md).
 * Loaded when shown and asked again while a round runs; a late answer (an earlier read, or a page that has been left)
 * changes nothing. AI is confirmed for each round, so the box starts unticked every time. The Author decides a waiting
 * round's links; everyone else, and every finished round, reads them.
 */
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
    return `${name} passed: ${total === 1 ? 'the accepted obligation rests' : `all ${total} accepted obligations rest`} on a policy. Check the test coverage below.`;
  }
  const missing = round.items.filter(item => item.state === 'NO_POLICY').length;
  const who = total === 1 ? 'obligation has' : missing === 1 ? 'obligations has' : 'obligations have';
  return `${name} stopped: ${missing} of ${total} accepted ${who} no policy.`;
}

/** The banner's colour and drawing for where the round stands. The sentence beside it says the same in words. */
function look(round: VerificationRound | undefined): { tone: string; mark: MarkName } {
  if (!round) return { tone: 'tone-draft', mark: 'start' };
  if (round.status === 'PASSED') return { tone: 'tone-ready', mark: 'done' };
  if (round.status === 'STOPPED' || round.status === 'FAILED') return { tone: 'tone-not-ready', mark: 'stop' };
  if (round.status === 'RUNNING') return { tone: round.timedOut ? 'tone-waiting' : 'tone-active', mark: 'wait' };
  return { tone: 'tone-waiting', mark: 'wait' };
}

/** What the reader can do about it, in one or two sentences; nothing when there is nothing to add. */
function nextStep(data: VerificationData, round: VerificationRound | undefined, author: boolean, canAgain: boolean): string {
  if (!round) return 'Each accepted obligation is checked against the policies repository. One with no policy stops the round.';
  if (round.status === 'RUNNING' && !round.timedOut) return 'This page looks again every few seconds, so there is no need to reload it.';
  if (round.status === 'RUNNING' || round.status === 'FAILED') return canAgain ? 'Use Check again to start a new round.' : '';
  if (round.status === 'AWAITING_AUTHOR') {
    if (data.canSubmit) return 'Read each policy rule beside its obligation, choose Confirm or Remove, then Submit.';
    return author ? '' : 'An Author on this application decides these links.';
  }
  if (round.status === 'STOPPED') return 'Ask the policy owner to add each missing policy to the policies repository, then use Check again. A policy that already exists can be added by hand in the next round.';
  return '';
}

/** Refusals the page words itself: it has already read the round again, so "reload the page" would be out of date. */
const REFUSALS: Readonly<Record<string, string>> = {
  ROUND_CHANGED: 'The proposed links changed since this page showed them, so nothing was saved. They have been read again: check each one and submit.',
  ROUND_NOT_AWAITING_AUTHOR: 'This round was already submitted, so your choices were not saved. What was recorded is shown below.',
};

const STATUS_WORD: Record<VerificationRound['status'], string> = { RUNNING: 'running', AWAITING_AUTHOR: 'waiting for an Author', PASSED: 'passed', STOPPED: 'stopped', FAILED: 'failed' };

export function VerificationSection({ api, setId, digest, digestVerified, obligations, onStage }: {
  api: Api; setId: string; digest: string; digestVerified: boolean; obligations: readonly FrozenObligation[];
  /** Told whenever the latest round or its state changes, so what builds on it is read again. */
  onStage?: (stage: string) => void;
}) {
  const [data, setData] = useState<VerificationData | null>(null);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [ticked, setTicked] = useState(false);
  const shown = useRef(true);
  const latestRead = useRef(0);
  // One request key per attempt: a repeat after a lost answer returns the same round instead of starting another.
  const requestKey = useRef<string | null>(null);
  // A refusal says nothing was saved, so it stays on screen even when reading again shows that the round has moved on.
  const refused = useRef(false);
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
  // A new round, or a round that has moved on, ends the attempt that led there, even when its answer was lost: nothing is carried into the next one.
  const stage = last ? `${last.id}:${last.status}` : '';
  useEffect(() => {
    requestKey.current = null; setTicked(false);
    if (refused.current) refused.current = false; else setActionError('');
  }, [stage]);
  useEffect(() => { onStage?.(stage); }, [stage, onStage]);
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

  /** One write (start, check again or submit). Sent once; what is stored is read again afterwards either way. */
  async function send(path: string, body: Record<string, unknown>) {
    if (busy) return;
    requestKey.current ??= newKey();
    refused.current = false;
    setBusy(true); setActionError('');
    let accepted = false;
    try {
      await api(path, { method: 'POST', data: { requestKey: requestKey.current, ...body } });
      accepted = true;
    } catch (err) {
      if (!shown.current || isSessionEnded(err)) return;
      // A definite answer ends this attempt; without one (no status) the same key is kept for a retry.
      if (typeof (err as { status?: unknown }).status === 'number') { requestKey.current = null; refused.current = true; }
      setActionError(REFUSALS[String((err as { code?: unknown }).code)] ?? messageOf(err));
    }
    if (!shown.current) return;
    if (accepted) { requestKey.current = null; setTicked(false); }
    await load();
    if (!shown.current) return;
    setBusy(false);
    // The button that was pressed is gone: keep the keyboard and the reader in this section.
    if (accepted) heading.current?.focus();
  }
  const begin = (again: boolean, aiConfirmed: boolean) =>
    void send(`/api/frozen-sets/${setId}/verification${again ? '/check-again' : ''}`, { ...(again ? {} : { digest }), aiConfirmed });
  const submit = (round: VerificationRound, decisions: Decision[], added: AddedLink[]) =>
    void send(`/api/policy-mapping-rounds/${round.id}/submit`, { proposalsDigest: round.proposalsDigest, decisions, added });

  const author = data?.myRoles.includes('AUTHOR') ?? false;
  const again = !!last;
  const stuck = !!last && (last.status === 'FAILED' || last.status === 'STOPPED' || last.timedOut);
  const offered = !!data && (again ? data.canCheckAgain : data.canStart);
  const blocked = !digestVerified ? 'The stored set no longer matches its digest, so it cannot be verified.'
    : !data?.policiesConfigured ? 'This application has no policies repository, so there is nothing to verify against.'
    : !data.agentsConfigured ? 'This deployment has no agents service, so verification cannot run.' : '';
  const action = again ? 'Check again' : 'Start verification';
  const { tone, mark } = look(last);
  const next = data ? nextStep(data, last, author, author && offered && !blocked) : '';

  return (
    <section className="panel verification" aria-labelledby="verification-heading"><div className="panel-body">
      <h2 id="verification-heading" tabIndex={-1} ref={heading}>Verification</h2>
      {data ? <VerificationSteps round={last} /> : null}
      <div className={`vf-banner ${data ? tone : 'tone-draft'}`}>
        {data ? <span className="vf-badge" key={stage}><Mark name={mark} /></span> : null}
        <div>
          <p role="status">{data ? standing(last) : readError ? '' : 'Loading verification…'}</p>
          {next ? <p className="vf-next">{next}</p> : null}
        </div>
        {running ? <span className="vf-sweep" aria-hidden="true" /> : null}
      </div>
      <div className="form-error" role="alert">{actionError || readError}</div>
      {!data && readError ? <button type="button" className="button" onClick={() => void load()}>Reload verification</button> : null}
      {last ? <p className="small muted">Started by {last.startedBy} on <time dateTime={last.startedAt}>{new Date(last.startedAt).toLocaleString()}</time>, {last.aiConfirmed ? 'with AI' : 'without AI'}.</p> : null}
      {last?.failureMessage ? <p>{last.failureMessage}</p> : null}
      {data && !author && !last ? <p className="small">An Author on this application can start it.</p> : null}
      {data && !author && stuck ? <p className="small">An Author on this application can use Check again.</p> : null}
      {data && author && !offered && (!last || stuck) ? <p className="small">This application is archived. Restore it to verify.</p> : null}
      {offered && blocked ? <p className="small">{blocked}</p> : null}
      {data && offered && !blocked ? <>
        {data.ai.available ? (
          <label className="acknowledge"><input type="checkbox" checked={ticked} disabled={busy} onChange={event => setTicked(event.currentTarget.checked)} />
            <span>Send the accepted obligations and the policy texts to <strong>{data.ai.model}</strong> (the application&apos;s OpenRouter key) to propose policy links.
              Without this, nothing is sent to a model and the links are made by hand.</span></label>
        ) : <p className="small muted">No AI model is configured for this set, so links are made by hand.</p>}
        <div className="form-actions">
          <button type="button" className="button primary" disabled={busy} onClick={() => begin(again, data.ai.available && ticked)}>{busy ? 'Starting…' : action}</button>
        </div>
      </> : null}
      {data && last?.status === 'AWAITING_AUTHOR' && data.canSubmit
        ? <VerificationReview key={`${last.id}:${last.proposalsDigest}`} round={last} obligations={obligations} busy={busy}
            onSubmit={(decisions, added) => submit(last, decisions, added)} />
        : null}
      {data && (last?.status === 'PASSED' || last?.status === 'STOPPED' || (last?.status === 'AWAITING_AUTHOR' && !data.canSubmit))
        ? <VerificationRecord round={last} obligations={obligations} /> : null}
      {data && data.rounds.length > 1 ? <>
        <h3 className="vf-earlier">Earlier rounds</h3>
        {data.rounds.slice(0, -1).reverse().map(round => (
          <details key={round.id} className="vf-round">
            <summary>Round {round.round}: {STATUS_WORD[round.status]}</summary>
            <p className="small muted">Started by {round.startedBy} on <time dateTime={round.startedAt}>{new Date(round.startedAt).toLocaleString()}</time>.</p>
            <VerificationRecord round={round} obligations={obligations} />
          </details>))}
      </> : null}
    </div></section>
  );
}
