import { useCallback, useEffect, useRef, useState } from 'react';
import { apiUrl } from '../app/api-origin';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { EarlierRecord } from './EarlierRecord';
import { DISPOSITION } from './result-model';
import type { Disposition, ResultDetail, ResultsData, ResultSummary } from './result-model';
import { ResultRecord } from './ResultRecord';
import { Mark } from './VerificationProgress';
import type { MarkName } from './VerificationProgress';

/**
 * The result of a frozen set's test runs, step 6 of verification (spec/verification-workflow/SPEC-disposition.md): READY, NOT READY or
 * INDETERMINATE for the pull request's commit. The server decides and stores it; this only shows it. `stage` changes with the runs and
 * the plan, and it is then read again. An out-of-date result is never green; a failed one stays red (DESIGN.md).
 */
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

export function ResultSection({ api, setId, stage }: { api: Api; setId: string; stage: string }) {
  const [data, setData] = useState<ResultsData | null>(null);
  const [error, setError] = useState('');
  const shown = useRef(true);
  const latestRead = useRef(0);

  const load = useCallback(async () => {
    const read = ++latestRead.current;
    const current = () => shown.current && read === latestRead.current;
    try {
      const next = await api(`/api/frozen-sets/${setId}/results`) as ResultsData;
      if (current()) { setData(next); setError(''); }
    } catch (err) { if (current() && !isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
  }, [api, setId]);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  useEffect(() => { void load(); }, [load, stage]);

  const result = data?.latest ?? null;
  if (!error && !result && (!data?.none || data.none.code === 'NO_RUN')) return null;
  const now = data && standing(data), earlier = data?.history.filter(h => h.id !== result?.id) ?? [];
  return (
    <section className="panel verification plan runs" aria-labelledby="result-heading"><div className="panel-body">
      <h2 id="result-heading">Result</h2>
      {now ? (
        <div className={`vf-banner ${now.tone}`}>
          <span className="vf-badge" key={`${result?.id}:${now.tone}`}><Mark name={now.mark} /></span>
          <div><p role="status">{now.says}</p><p className="vf-next">{now.next}</p></div>
        </div>) : null}
      <div className="form-error" role="alert">{error}</div>
      {error ? <button type="button" className="button" onClick={() => void load()}>Reload the result</button> : null}
      {result?.body ? <>
        <ResultRecord key={result.id} body={result.body} />
        <div className="form-actions"><a className="button" href={apiUrl(`/api/verification-results/${result.id}/export`)} download>Download the record</a></div>
        <p className="small muted">Result {result.number}, stored on <time dateTime={result.createdAt}>{new Date(result.createdAt).toLocaleString()}</time>. It never changes. <code className="rs-digest">{result.digest}</code></p>
      </> : null}
      {earlier.length ? <>
        <h3 className="vf-earlier">Earlier results</h3>
        {earlier.map(h => <EarlierRecord<ResultDetail> key={h.id} api={api} path={`/api/verification-results/${h.id}`} summary={earlierLine(h)} what="result">
          {record => (record.body ? <ResultRecord body={record.body} /> : <p className="small">The stored record no longer matches its digest, so it is not shown.</p>)}</EarlierRecord>)}
      </> : null}
    </div></section>
  );
}
