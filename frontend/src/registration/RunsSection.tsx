import { useCallback, useEffect, useRef, useState } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { RunRecord } from './RunRecord';
import { allPassed, countWords, isActive, runName } from './run-model';
import type { RunDetail, RunsData, RunSummary } from './run-model';
import { Mark } from './VerificationProgress';
import type { MarkName } from './VerificationProgress';

/**
 * The test runs of a frozen set, step 5 of verification (spec/verification-workflow/SPEC-test-execution.md). Shown once there
 * is a plan; `stage` changes with the plan, and the runs are then read again. While a run is going the page asks Qivvera to look
 * at GitHub; that starts nothing. A start whose answer was lost keeps its key, so asking again cannot start a second run.
 */
export const SYNC_MS = 5000;       // the server looks at GitHub at most every 4 seconds
const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
type Answer = { readonly run: RunDetail; readonly notice: string | null };

/** Green only when nothing is open: not with a gap, a trial, an earlier failure, or a plan that has changed since. */
function look(run: RunDetail | null, data: RunsData | null): { tone: string; mark: MarkName } {
  if (!run) return { tone: 'tone-draft', mark: 'start' };
  if (isActive(run)) return { tone: 'tone-active', mark: 'wait' };
  if (run.status === 'CANCELLED') return { tone: 'tone-draft', mark: 'remove' };
  if (run.status !== 'COMPLETED' || !run.counts || run.counts.failed) return { tone: 'tone-not-ready', mark: 'stop' };
  if (run.counts.passed < run.counts.tests) return { tone: 'tone-waiting', mark: 'stop' };
  const clean = allPassed(run) && !data?.earlierFailures.length && run.planId === data?.planId && data.startBlocked === null;
  return { tone: clean ? 'tone-ready' : 'tone-waiting', mark: 'done' };
}

function standing(run: RunSummary | null): string {
  if (!run) return 'The tests have not been run.';
  const name = runName(run);
  if (isActive(run)) {
    if (run.cancelRequestedBy) return `${name} is being cancelled.`;
    return run.status === 'WAITING' ? `${name} is waiting for GitHub to start it.` : `${name} is going${run.step ? `. Now: ${run.step}` : ''}.`;
  }
  if (run.status === 'COMPLETED') return run.counts ? `${name} is done. ${countWords(run.counts)}.` : `${name} is done, but none of its tests count.`;
  return `${name} ${run.status === 'CANCELLED' ? 'was cancelled' : run.status === 'TIMED_OUT' ? 'timed out' : 'did not finish'}.`;
}

function About({ run }: { run: RunSummary }) {
  return (
    <p className="small muted">Version {run.planVersion} of the plan, commit <code>{run.headSha.slice(0, 7)}</code>, tests of {run.automationRepository} at <code>{run.automationCommit.slice(0, 7)}</code>.
      Started by {run.createdBy} on <time dateTime={run.createdAt}>{new Date(run.createdAt).toLocaleString()}</time>.
      {run.githubUrl ? <> <a href={run.githubUrl} target="_blank" rel="noreferrer">Open {runName(run).toLowerCase()} on GitHub</a></> : null}</p>
  );
}

/** An earlier run, read when somebody opens it. */
function EarlierRun({ api, summary }: { api: Api; summary: RunSummary }) {
  const [run, setRun] = useState<RunDetail | null>(null);
  const [error, setError] = useState('');
  const asked = useRef(false), shown = useRef(true);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  async function open(isOpen: boolean) {
    if (!isOpen || asked.current) return;
    asked.current = true; setError('');
    try { const next = await api(`/api/verification-runs/${summary.id}`) as RunDetail; if (shown.current) setRun(next); }
    catch (err) { asked.current = false; if (shown.current && !isSessionEnded(err)) setError(messageOf(err)); }
  }
  return (
    <details className="vf-round" onToggle={event => void open(event.currentTarget.open)}>
      <summary>{standing(summary)}</summary>
      <About run={summary} />
      {summary.failure ? <p className="small">{summary.failure.message}</p> : null}
      {error ? <p className="form-error" role="alert">{error} Close this run and open it again to retry.</p> : null}
      {run ? <RunRecord run={run} /> : summary.status === 'COMPLETED' && !error ? <p className="small" role="status">Reading what it found…</p> : null}
    </details>
  );
}

/** The same test can have failed in several runs: said once, with the runs. */
function failuresByTest(found: RunsData['earlierFailures']) {
  const tests = new Map<string, { title: string; numbers: number[] }>();
  for (const f of found) {
    const key = `${f.path} ${f.title}`, test = tests.get(key) ?? { title: f.title, numbers: [] };
    if (!test.numbers.includes(f.number)) test.numbers.unshift(f.number);
    tests.set(key, test);
  }
  return [...tests].map(([key, test]) => ({ key, ...test }));
}

export function RunsSection({ api, setId, stage, onRefused }: {
  api: Api; setId: string; stage: string;
  /** Told when a run was refused: the plan may have gone out of date, so it is read again. */
  onRefused?: () => void;
}) {
  const [data, setData] = useState<RunsData | null>(null);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const shown = useRef(true);
  const latestRead = useRef(0);
  const attempt = useRef<{ digest: string; key: string } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    const read = ++latestRead.current;
    const current = () => shown.current && read === latestRead.current;
    try {
      const next = await api(`/api/frozen-sets/${setId}/runs`) as RunsData;
      if (current()) { setData(next); setReadError(''); }
    } catch (err) { if (current() && !isSessionEnded(err)) setReadError(messageOf(err)); }
  }, [api, setId]);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  useEffect(() => { void load(); }, [load, stage]);

  const run = data?.latest ?? null;
  const following = run && isActive(run) && !busy ? run.id : null;
  useEffect(() => {
    if (!following) return;
    let asking = false, ended = false;
    const follow = async () => {
      if (asking) return;
      asking = true;
      const read = latestRead.current;       // not a new read: a reload of the section always wins over this
      const current = () => shown.current && !ended && read === latestRead.current;
      try {
        const answer = await api(`/api/verification-runs/${following}/sync`, { method: 'POST', data: {} }) as Answer;
        if (!current()) return;
        setNotice(answer.notice ?? ''); setReadError('');
        if (isActive(answer.run)) setData(now => now && { ...now, latest: answer.run });
        else await load();
      } catch (err) { if (current() && !isSessionEnded(err)) setReadError(messageOf(err)); }
      finally { asking = false; }
    };
    void follow();
    const timer = setInterval(() => void follow(), SYNC_MS);
    return () => { ended = true; clearInterval(timer); };
  }, [following, api, load]);

  if (!readError && (!data || (!data.planId && !run))) return null;

  async function send(path: string, body: Record<string, unknown>, keyed: boolean) {
    setBusy(true); setActionError(''); setNotice('');
    let answer: Answer | null = null;
    try { answer = await api(path, { method: 'POST', data: body }) as Answer; }
    catch (err) {
      if (!shown.current || isSessionEnded(err)) return;
      const answered = typeof (err as { status?: unknown }).status === 'number';
      if (keyed && answered) attempt.current = null;
      if (keyed) onRefused?.();
      setActionError(answered || !keyed ? messageOf(err) : `${messageOf(err)} The run may or may not have started. If none shows below, you can ask again: it will not start twice.`);
    }
    if (!shown.current) return;
    if (answer && keyed) attempt.current = null;
    await load();
    if (!shown.current) return;
    if (answer?.notice) setNotice(answer.notice);
    setBusy(false);
    if (answer) heading.current?.focus();
  }
  function start() {
    if (busy || !data?.planId || !data.planDigest) return;
    if (attempt.current?.digest !== data.planDigest) attempt.current = { digest: data.planDigest, key: newKey() };
    void send(`/api/plans/${data.planId}/runs`, { requestKey: attempt.current.key, digest: data.planDigest }, true);
  }

  const { tone, mark } = look(run, data), active = !!run && isActive(run), earlier = failuresByTest(data?.earlierFailures ?? []);
  return (
    <section className="panel verification plan runs" aria-labelledby="runs-heading"><div className="panel-body">
      <h2 id="runs-heading" tabIndex={-1} ref={heading}>Test runs</h2>
      <div className={`vf-banner ${tone}`}>
        <span className="vf-badge" key={`${run?.id}:${run?.status}`}><Mark name={mark} /></span>
        <div>
          <p role="status">{data ? standing(run) : ''}</p>
          <p className="vf-next">The approved plan&apos;s tests, run in GitHub Actions against the pull request&apos;s commit. This says what each test did, not whether the change is ready.</p>
        </div>
        {active ? <span className="vf-sweep" aria-hidden="true" /> : null}
      </div>
      <div className="form-error" role="alert">{actionError || readError}</div>
      {readError && !active ? <button type="button" className="button" onClick={() => void load()}>Reload the test runs</button> : null}
      <p className="small rn-notice" role="status">{notice}</p>
      {run?.trial ? <p className="small"><strong>Trial:</strong> some obligations had no policy. A trial gives no result and does not clear them.</p> : null}
      {run && !active && data?.planId && run.planId !== data.planId ? <p><strong>The plan has changed since this run. These results are for version {run.planVersion}.</strong></p> : null}
      {run ? <About run={run} /> : null}
      {run?.failure ? <p>{run.failure.message}</p> : null}
      {earlier.length ? <div className="rn-earlier"><h3>Failed in an earlier run of this commit</h3>
        <ul>{earlier.map(f => <li key={f.key}>{f.title} (run {f.numbers.join(', ')})</li>)}</ul>
        <p className="small">A later pass does not erase this. The same test failing once and passing once still needs an explanation.</p></div> : null}
      {active ? <>
        <p className="small">You can leave this page. The run goes on in GitHub, and Qivvera stops waiting after 30 minutes.</p>
        {data?.canCancel && !run.cancelRequestedBy ? <div className="form-actions"><button type="button" className="button" disabled={busy}
          onClick={() => void send(`/api/verification-runs/${run.id}/cancel`, {}, false)}>{busy ? 'Working…' : 'Cancel the run'}</button></div> : null}
      </> : null}
      {data?.canStart ? <div className="form-actions"><button type="button" className={`button${run ? '' : ' primary'}`} disabled={busy} onClick={start}>{busy ? 'Starting…' : run ? 'Run the tests again' : 'Run the tests'}</button></div> : null}
      {data?.startBlocked && data.startBlocked.code !== 'RUN_ACTIVE' ? <p className="small">{data.startBlocked.message}</p> : null}
      {data && !data.canStart && !data.startBlocked ? <p className="small">An Author of this application can run the tests.</p> : null}
      {run ? <RunRecord key={run.id} run={run} /> : null}
      {data && data.history.length > 1 ? <>
        <h3 className="vf-earlier">Earlier runs</h3>
        {data.history.filter(h => h.id !== run?.id).map(h => <EarlierRun key={h.id} api={api} summary={h} />)}
      </> : null}
    </div></section>
  );
}
