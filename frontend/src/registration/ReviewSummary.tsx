import { progressWords, stateInfo, STATE, type Filter, type ReviewObligation } from './review-model';

/**
 * The top of the Review page: one cell per obligation (coloured by its state, so the whole review is visible at a glance; click
 * to open it), the words "N of M decided", and state filters that double as the legend. Cells change colour with a short pop
 * when a decision is recorded. Counts and words come from the obligations on screen, never from a separate source.
 */
interface Props {
  readonly obligations: readonly ReviewObligation[]; readonly filter: Filter; readonly selectedId: string | null;
  readonly onFilter: (filter: Filter) => void; readonly onSelect: (id: string) => void;
}
export function ReviewSummary({ obligations, filter, selectedId, onFilter, onSelect }: Props) {
  const counts = Object.keys(STATE).map(state => [state, obligations.filter(o => o.reviewState === state).length] as const).filter(([, n]) => n > 0);
  return (
    <section className="rv-summary" aria-label="Review progress">
      <div className="rv-summary-head"><strong>{progressWords(obligations)}</strong>
        <span className="small muted">{counts.map(([s, n]) => `${n} ${stateInfo(s).label.toLowerCase()}`).join(' · ') || 'No obligations yet.'}</span></div>
      <ol className="rv-cells" aria-label="Obligations by state">
        {obligations.map(o => (
          <li key={o.id}><button type="button" className={`rv-cell tone-${stateInfo(o.reviewState).tone}${o.id === selectedId ? ' is-selected' : ''}`}
            onClick={() => onSelect(o.id)} aria-label={`${o.title}: ${stateInfo(o.reviewState).label}`} title={`${o.title}: ${stateInfo(o.reviewState).label}`} /></li>))}
      </ol>
      <div className="rv-filters" role="group" aria-label="Show obligations">
        <button type="button" className="rv-chip" aria-pressed={filter === 'ALL'} onClick={() => onFilter('ALL')}>All <b>{obligations.length}</b></button>
        {counts.map(([state, n]) => (
          <button key={state} type="button" className={`rv-chip tone-${stateInfo(state).tone}`} aria-pressed={filter === state} onClick={() => onFilter(state)}>
            <span className="rv-dot" aria-hidden="true" />{stateInfo(state).label} <b>{n}</b></button>))}
      </div>
    </section>
  );
}

/** The list beside (or above) the detail: title, state, criticality-free summary; the open one is marked. */
export function ObligationRail({ obligations, selectedId, onSelect }: { obligations: readonly ReviewObligation[]; selectedId: string | null; onSelect: (id: string) => void }) {
  return (
    <nav className="rv-rail" aria-label="Obligations">
      {obligations.length === 0 ? <p className="small muted">No obligation is in this state.</p> : (
        <ul>{obligations.map(o => {
          const info = stateInfo(o.reviewState), n = o.facts.length;
          return (
            <li key={o.id}><button type="button" className={`rv-row tone-${info.tone}`} aria-current={o.id === selectedId ? 'true' : undefined} onClick={() => onSelect(o.id)}>
              <span className="rv-dot" aria-hidden="true" /><span className="rv-row-main"><span className="rv-row-title">{o.title}</span>
                <span className="rv-row-sub">{info.label} · {o.category.toLowerCase()} · {n === 0 ? 'no agent evidence' : `${n} ${n === 1 ? 'statement' : 'statements'}`}</span></span></button></li>);
        })}</ul>)}
    </nav>
  );
}
