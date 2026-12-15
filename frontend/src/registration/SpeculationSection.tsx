import { useState, type ReactNode } from 'react';
import { Icon } from './review-icons';
import { droppedByWords, factKindWord, levelWord, speculationWhy, type Idea, type SpeculationView } from './review-model';

/**
 * Agent-Speculated Obligations: ideas the agents raised with nothing behind them. The Critic looked and kept these, and that is an
 * opinion. They are not obligations, they are not with the Policy Authority, and nothing here counts as evidence: every card says so
 * in words ("No evidence", "AI opinion"), not only in colour, and none uses the green of an accepted obligation. All model text is
 * drawn as text. This part only shows; what an Author may do with a card is added by the page that owns the section.
 */
const LABEL = 'AI opinion. Not evidence. Not checked against any source.';
const when = (at: string) => <time dateTime={at}>{new Date(at).toLocaleString()}</time>;

function Fold({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`sp-fold${open ? ' is-open' : ''}`}>
      <button type="button" className="sp-fold-btn" aria-expanded={open} aria-controls={id} onClick={() => setOpen(o => !o)}>{label}<Icon name="chevron" /></button>
      <div id={id} className="rv-collapse" inert={!open}><div>{children}</div></div>
    </div>
  );
}

function IdeaCard({ idea, index }: { idea: Idea; index: number }) {
  const heading = `sp-title-${idea.id}`;
  return (
    <li>
      <article className="sp-card" aria-labelledby={heading} data-i={Math.min(index, 8)}>
        <header className="sp-head">
          <h3 id={heading}>{idea.title}</h3>
          <span className="pill sp-pill">No evidence</span>
        </header>
        <div className="rv-chips">
          <span className="rv-chip-plain">{idea.category}</span>
          {idea.suggestedSeverity ? <span className="small muted">Suggested severity: {levelWord(idea.suggestedSeverity)}</span> : null}
        </div>
        <p className="sp-statement">{idea.statement}</p>
        <p className="sp-label"><Icon name="model" />{LABEL}</p>
        <dl className="sp-says">
          <div><dt>Why the Critic kept it</dt><dd>{idea.criticReason}</dd></div>
          {idea.criticConcern ? <div><dt>The Critic&apos;s concern</dt><dd>{idea.criticConcern}</dd></div> : null}
          <div><dt>What the Critic checked</dt><dd>{idea.criticChecked}</dd></div>
          <div><dt>What would confirm it</dt><dd>{idea.toConfirm}</dd></div>
        </dl>
        <Fold id={`sp-why-${idea.id}`} label="Why it was raised">
          <p className="sp-reasoning">{idea.proposerReasoning}</p>
          {idea.basisFacts.length ? (<><h4 className="sp-sub">Statements that prompted it (context, not support)</h4>
            <ul className="sp-basis">{idea.basisFacts.map(f => <li key={f.id}><span className="rv-tag soft">{factKindWord(f.kind)}</span> {f.statement}</li>)}</ul></>) : null}
        </Fold>
        <Fold id={`sp-make-${idea.id}`} label="What submitting it would create">
          <h4 className="sp-sub">How it could be verified</h4><p className="rv-callout">{idea.verificationIntent}</p>
          <h4 className="sp-sub">Acceptance criteria</h4><ol className="rv-criteria">{idea.acceptanceCriteria.map((c, i) => <li key={i}>{c}</li>)}</ol>
          {idea.affectedComponents.length || idea.affectedApis.length ? (<><h4 className="sp-sub">What it affects</h4>
            <ul className="rv-affects" aria-label="What it affects">{[...idea.affectedComponents.map(c => ['Component', c]), ...idea.affectedApis.map(a => ['API', a])].map(([kind, name], i) =>
              <li key={i}><span className="rv-tag soft">{kind}</span> <code>{name}</code></li>)}</ul></>) : null}
        </Fold>
      </article>
    </li>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function SpeculationSection({ view, canAct }: { view: SpeculationView; canAct: boolean }) {
  if (view.kind === 'ABSENT') return null;
  return (
    <section className="panel sp-section" aria-labelledby="spec-heading"><div className="panel-body">
      <h2 id="spec-heading">Agent-Speculated Obligations</h2>
      <p className="sp-intro">The agents could not support these with evidence. They are not with the Policy Authority unless an Author submits them.</p>
      {view.kind === 'NOT_IN_THIS_EVALUATION' ? <p className="sp-state">This evaluation ran before the agents raised ideas, so there are none to show.</p> : null}
      {view.kind === 'NOT_VALIDATED' ? (
        <div className="sp-state sp-warn"><p><strong>Speculation was not validated, so nothing is shown.</strong></p>
          <p className="small">{speculationWhy(view.code)}{view.code ? <> <code>{view.code}</code></> : null}</p></div>) : null}
      {view.kind === 'DONE' ? <Done view={view} canAct={canAct} /> : null}
    </div></section>
  );
}

function Done({ view, canAct }: { view: Extract<SpeculationView, { kind: 'DONE' }>; canAct: boolean }) {
  const { kept, handled, dropped } = view;
  return (
    <>
      {kept.length ? (<>
        <p className="sp-state" role="status"><strong>{kept.length} kept</strong> for an Author to decide.</p>
        {!canAct ? <p className="small muted">You can read these. Only an Author can act on them, and only while the evaluation is in review.</p> : null}
        <ul className="sp-cards">{kept.map((idea, i) => <IdeaCard key={idea.id} idea={idea} index={i} />)}</ul></>)
        : <p className="sp-state">{handled.length ? (handled.length === 1 ? 'The kept idea has been handled.' : `All ${handled.length} kept ideas have been handled.`)
          : dropped.length ? `The Critic kept none of the ${plural(dropped.length, 'idea', 'ideas')} raised.` : 'The agents raised no ideas for this change.'}</p>}
      {handled.length ? (
        <details className="sp-handled"><summary>Already handled ({handled.length})</summary>
          <ul>{handled.map(i => (
            <li key={i.id}><strong>{i.title}</strong>
              <span className="small muted"> {i.status === 'SUBMITTED' ? 'Submitted' : 'Dismissed'} by {i.decidedBy}{i.decidedAt ? <> ({when(i.decidedAt)})</> : null}
                {i.note ? <>: &ldquo;{i.note}&rdquo;</> : null}</span></li>))}</ul></details>) : null}
      {dropped.length ? (
        <details className="sp-dropped"><summary>Dropped by the Critic or code ({dropped.length})</summary>
          <ul>{dropped.map(i => (
            <li key={i.id}><strong>{i.title}</strong>
              <span className="small muted"> Dropped by {droppedByWords(i.droppedBy)}: {i.dropReason ?? i.criticReason ?? 'No reason was recorded.'}</span></li>))}</ul></details>) : null}
    </>
  );
}
