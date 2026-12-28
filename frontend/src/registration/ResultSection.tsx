import { useCallback, useEffect, useRef, useState } from 'react';
import { apiUrl } from '../app/api-origin';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { ConflictQuestion } from './ConflictQuestion';
import { answerPath } from './conflict-model';
import { EarlierRecord } from './EarlierRecord';
import type { Asking } from './FailedTests';
import { DISPOSITION, isAbout, itemHeading } from './result-model';
import type { Disposition, ResultDetail, ResultsData, ResultSummary } from './result-model';
import { ResultRecord } from './ResultRecord';
import { Mark } from './VerificationProgress';
import type { MarkName } from './VerificationProgress';

/**
 * The result of a frozen set's test runs, step 6 of verification (spec/verification-workflow/SPEC-disposition.md): READY, NOT READY or
 * INDETERMINATE for the pull request's commit. The server decides and stores it; this only shows it. `stage` changes with the runs and
 * the plan, and it is then read again. An out-of-date result is never green; a failed one stays red (DESIGN.md).
 * Beside a failed test an Author can have it compared with its obligation, and answers the question when they disagree (D30).
 */
export const POLL_MS = 4000;       // only while a comparison is going
const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const LOOK: Record<Disposition, { tone: string; mark: MarkName; next: string }> = {
  READY: { tone: 'tone-ready', mark: 'done', next: 'Every accepted obligation has approved tests that check all of it, and they passed. This is for this commit only, and it is not a release approval.' },
  NOT_READY: { tone: 'tone-not-ready', mark: 'remove', next: 'What is broken or not fully tested is listed first, with what to do about it.' },
  INDETERMINATE: { tone: 'tone-waiting', mark: 'stop', next: 'This cannot be decided yet. What is missing is listed first.' },
};
const NONE = { TRIAL: 'No result: the last run was a trial.', NOT_MADE: 'There is no result for the last run.' };

function standing({ latest, none }: ResultsData): { tone: string; mark: MarkName; says: string; next: string } {
  if (!latest) return { tone: 'tone-waiting', mark: 'stop', says: none && none.code !== 'NO_RUN' ? NONE[none.code] : '', next: none?.message ?? '' };
  const { body, staleReason } = latest;
  if (!body) return { tone: 'tone-not-ready', mark: 'stop', says: 'The stored result is damaged, so it is not shown.', next: 'It no longer matches its digest. Run the tests again to get a new result.' };
  if (staleReason) return { tone: body.disposition === 'NOT_READY' ? 'tone-not-ready' : 'tone-draft', mark: 'wait', says: `Out of date. This result was ${DISPOSITION[body.disposition]}.`, next: `${staleReason} It said: ${body.headline}` };
  return { ...LOOK[body.disposition], says: `${DISPOSITION[body.disposition]}. ${body.headline}` };
}

const earlierLine = (r: ResultSummary) => (r.damaged || !r.disposition ? `Result ${r.number}: the stored record is damaged.`
  : `Result ${r.number}, from run ${r.runNumber}: ${DISPOSITION[r.disposition]}. ${r.headline}`);

export function ResultSection({ api, setId, stage, onStage }: {
  api: Api; setId: string; stage: string;
  /** Told when a question comes or is answered here: the plan follows the answers too, so it is read again. */
  onStage?: (stage: string) => void;
}) {
  const [data, setData] = useState<ResultsData | null>(null);
  const [error, setError] = useState('');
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
      const next = await api(`/api/frozen-sets/${setId}/results`) as ResultsData;
      if (current()) { setData(next); setError(''); }
    } catch (err) { if (current() && !isSessionEnded(err)) setError(messageOf(err)); }
  }, [api, setId]);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  useEffect(() => { void load(); }, [load, stage]);
  useEffect(() => { if (focusOn) (document.getElementById(focusOn.id) ?? heading.current)?.focus(); }, [focusOn]);
  const comparing = !!data?.checks.some(k => k.status === 'RUNNING' && !k.timedOut);
  useEffect(() => {
    if (!comparing) return;
    let reading = false;
    const timer = setInterval(() => { if (!reading) { reading = true; void load().finally(() => { reading = false; }); } }, POLL_MS);
    return () => clearInterval(timer);
  }, [comparing, load]);
  const step = data?.conflicts.map(q => `${q.id}:${q.answers.length}`).join(' ') ?? '';
  useEffect(() => { onStage?.(step); }, [step, onStage]);

  async function send(path: string, body: object, keyed: boolean, obligationId: string) {
    if (busy) return;
    const request = JSON.stringify([path, body]);
    if (keyed && attempt.current?.request !== request) attempt.current = { request, key: newKey() };
    setBusy(true); setActionError(''); setNotice('');
    let answer: { readonly notice?: string | null } | null = null;
    try { answer = await api(path, { method: 'POST', data: keyed ? { requestKey: attempt.current!.key, ...body } : body }) as { readonly notice?: string | null }; }
    catch (err) {
      if (!shown.current || isSessionEnded(err)) return;
      if (typeof (err as { status?: unknown }).status === 'number') attempt.current = null;
      setActionError(messageOf(err));
    }
    if (!shown.current) return;
    if (answer) attempt.current = null;
    await load();
    if (!shown.current) return;
    if (answer?.notice) setNotice(answer.notice);
    setBusy(false);
    if (answer) setFocusOn({ id: itemHeading(obligationId) });
  }

  const result = data?.latest ?? null;
  if (!error && !result && (!data?.none || data.none.code === 'NO_RUN')) return null;
  const now = data && standing(data), earlier = data?.history.filter(h => h.id !== result?.id) ?? [];
  const asking: Asking | null = data && result && {
    conflicts: data.conflicts, checks: data.checks, canAnswer: data.canAnswer, ask: data.ask, busy,
    onAsk: (f, obligationId) => void send(`/api/verification-results/${result.id}/conflict-checks`, { obligationId, runId: f.runId, path: f.path, line: f.line, aiConfirmed: true }, true, obligationId),
    onAnswer: (q, answer) => void send(answerPath(q), answer, false, q.obligationId),
  };
  // A question whose failure cannot be shown any more, because stored evidence was damaged: it still waits for an answer, so it is listed.
  const loose = data?.conflicts.filter(q => q.afterFailure && !result?.body?.items.some(i => i.failures.some(f => isAbout(f, i.obligationId, q, q.startLine)))) ?? [];
  return (
    <section className="panel verification plan runs" aria-labelledby="result-heading"><div className="panel-body">
      <h2 id="result-heading" tabIndex={-1} ref={heading}>Result</h2>
      {now ? (
        <div className={`vf-banner ${now.tone}`}>
          <span className="vf-badge" key={`${result?.id}:${now.tone}`}><Mark name={now.mark} /></span>
          <div><p role="status">{now.says}</p><p className="vf-next">{now.next}</p></div>
        </div>) : null}
      <div className="form-error" role="alert">{actionError || error}</div>
      {error ? <button type="button" className="button" onClick={() => void load()}>Reload the result</button> : null}
      <p className="small rn-notice" role="status">{notice}</p>
      {result?.body ? <>
        <ResultRecord key={result.id} body={result.body} asking={asking} />
        <div className="form-actions"><a className="button" href={apiUrl(`/api/verification-results/${result.id}/export`)} download>Download the record</a></div>
        <p className="small muted">Result {result.number}, stored on <time dateTime={result.createdAt}>{new Date(result.createdAt).toLocaleString()}</time>. It never changes. <code className="rs-digest">{result.digest}</code></p>
      </> : null}
      {asking && loose.length ? <>
        <h3 className="vf-earlier">Questions about tests that failed</h3>
        {loose.map(q => <ConflictQuestion key={q.id} question={q} repository={result?.body?.run.automationRepository ?? null} canAnswer={asking.canAnswer} busy={busy} onAnswer={answer => asking.onAnswer(q, answer)} />)}
      </> : null}
      {earlier.length ? <>
        <h3 className="vf-earlier">Earlier results</h3>
        {earlier.map(h => <EarlierRecord<ResultDetail> key={h.id} api={api} path={`/api/verification-results/${h.id}`} summary={earlierLine(h)} what="result">
          {record => (record.body ? <ResultRecord body={record.body} /> : <p className="small">The stored record no longer matches its digest, so it is not shown.</p>)}</EarlierRecord>)}
      </> : null}
    </div></section>
  );
}
