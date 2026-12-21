import type { SpecGap } from './review-model';

/**
 * What the developer's spec files promised and the Change Analyst did not find done. The words are the change author's own, so nothing
 * here is evidence or an obligation: an Author can start one from a gap, and it is reviewed like any other added by hand.
 */
const WORDS: Record<SpecGap['status'], string> = { NOT_SEEN: 'Not seen in the code', DIFFERS: 'Does it differently' };

export function SpecGaps({ gaps, onAdd }: { gaps: readonly SpecGap[]; onAdd: ((statement: string) => void) | null }) {
  if (!gaps.length) return null;
  return (
    <section className="panel rv-gaps" aria-labelledby="gaps-heading"><div className="panel-body">
      <h2 id="gaps-heading">Spec gaps ({gaps.length})</h2>
      <p className="small muted">What the developer's spec files promised, compared with the code by an agent. These are the author's own claims, not proof. They count among the open questions.</p>
      <ul>{gaps.map((gap, i) => (
        <li key={i}>
          <strong className="small">{WORDS[gap.status]}</strong>
          <blockquote>{gap.quote}</blockquote>
          <p className="small muted"><code>{gap.path}</code>{gap.note ? ` · ${gap.note}` : null}</p>
          {onAdd ? <button type="button" className="button" onClick={() => onAdd(gap.quote)}>Add as obligation<span className="sr-only">: {gap.quote}</span></button> : null}
        </li>))}</ul>
    </div></section>
  );
}
