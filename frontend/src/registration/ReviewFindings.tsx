import { checkName, flagWords, plain, rejectedStatements, type Flag, type ReviewData } from './review-model';
import { RejectedStatements } from './RejectedStatements';

/**
 * What the checks found that does not belong to one obligation on screen, plus what never reached review. Findings about an
 * obligation are shown on that obligation. Claims the agents could not prove stay one collapsed line, each in plain words.
 */
const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
export function ReviewFindings({ data, shownTitles }: { data: ReviewData; shownTitles: ReadonlySet<string> }) {
  // The Spec gaps section lists these itself, but the server also sends each as a question; code (not a model) writes that opening.
  const inSpecGaps = (f: Flag) => !!data.specGaps?.length && f.kind === 'QUESTION' && f.raisedBy === 'CODE' && f.detail.startsWith("Developer's spec (a claim");
  const general: Flag[] = data.flags.filter(f => f.kind !== 'DROPPED_CITATION' && !(f.candidate && shownTitles.has(f.candidate)) && !inSpecGaps(f));
  const rejected = rejectedStatements(data.flags);
  if (!general.length && !data.dropped.length && !rejected.length) return null;
  return (
    <section className="panel rv-findings" aria-labelledby="flags-heading"><div className="panel-body">
      <h2 id="flags-heading">Checks on the agents' work</h2>
      <p className="small muted">Warnings the checks raised, obligations removed before review, and claims the agents could not back with a quote. A finding about one obligation is shown on that obligation.</p>
      {general.length ? <ul>{general.map((f, i) => <li key={i}><strong>{sentence(flagWords(f.kind))}</strong> <span className="small muted">({checkName(f.raisedBy)})</span>{f.candidate ? ` on "${f.candidate}"` : ''}: {plain(f.detail)}</li>)}</ul> : null}
      {data.dropped.length ? (<details className="rv-dropped"><summary>{data.dropped.length} {data.dropped.length === 1 ? 'obligation was' : 'obligations were'} removed before review</summary>
        <ul>{data.dropped.map((d, i) => <li key={i}><strong>{d.title}</strong><span className="small muted"> {plain(d.reason)}</span></li>)}</ul></details>) : null}
      <RejectedStatements rejected={rejected} />
    </div></section>
  );
}
