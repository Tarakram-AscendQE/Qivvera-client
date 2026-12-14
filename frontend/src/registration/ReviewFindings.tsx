import { checkName, flagName, plain, rejectedStatements, type Flag, type ReviewData } from './review-model';
import { RejectedStatements } from './RejectedStatements';

/**
 * What the checks found that does not belong to one obligation on screen, plus what never reached review. Findings about an
 * obligation are shown on that obligation. Rejected-for-missing-evidence statements stay one collapsed line.
 */
export function ReviewFindings({ data, shownTitles }: { data: ReviewData; shownTitles: ReadonlySet<string> }) {
  const general: Flag[] = data.flags.filter(f => f.kind !== 'DROPPED_CITATION' && !(f.candidate && shownTitles.has(f.candidate)));
  const rejected = rejectedStatements(data.flags);
  if (!general.length && !data.dropped.length && !rejected.length) return null;
  return (
    <section className="panel rv-findings" aria-labelledby="flags-heading"><div className="panel-body">
      <h2 id="flags-heading">What validation found</h2>
      {general.length ? <ul>{general.map((f, i) => <li key={i}><strong>{flagName(f.kind)}</strong> <span className="small muted">({checkName(f.raisedBy)})</span>{f.candidate ? ` on "${f.candidate}"` : ''}: {plain(f.detail)}</li>)}</ul> : null}
      {data.dropped.length ? (<details className="rv-dropped"><summary>{data.dropped.length} {data.dropped.length === 1 ? 'candidate was' : 'candidates were'} not sent to review</summary>
        <ul>{data.dropped.map((d, i) => <li key={i}><strong>{d.title}</strong><span className="small muted"> {plain(d.reason)}</span></li>)}</ul></details>) : null}
      <RejectedStatements rejected={rejected} />
    </div></section>
  );
}
