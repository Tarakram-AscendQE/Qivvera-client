import { useState, type ReactNode } from 'react';
import { Icon } from './review-icons';
import { openWords, qualityLine, type Quality } from './review-model';

/**
 * Obligation quality: how much of this set rests on evidence, what was and was not covered, what is still open. Counts with the list
 * behind them, measured against what the agents found: it never shows a score, a verdict colour or that nothing was missed. The server
 * counts it from recorded facts and their citations (a speculation is never evidence). Everything a model wrote is drawn as text.
 * `heading`/`startOpen` let the frozen page show the same card as a snapshot.
 */
const FINDER = (step: string) => step.replace(/^agent\./, '').replace(/_/g, ' ');
const sure = (n: number, m: number, none: string): ReactNode => m === 0 ? <>— <span className="muted">({none})</span></> : `${n} of ${m}`;

function Row({ name, children }: { name: string; children: ReactNode }) {
  return <div className="ql-row"><dt>{name}</dt><dd>{children}</dd></div>;
}

function Speculation({ q }: { q: Quality }) {
  const s = q.speculation;
  if (s.state !== 'DONE')
    return <>{s.state === 'NOT_IN_THIS_EVALUATION' ? 'This evaluation ran before the agents raised ideas, so there are no figures.'
      : s.state === 'OFF' ? 'Switched off for this deployment, so no idea was raised.'
        : 'The idea steps did not complete, so no idea was shown to anyone. This is not the same as none raised.'}</>;
  if (s.raised === 0) return <>The agents raised no ideas.</>;
  const out = s.submittedOutcome;
  return (<>
    <p>{s.raised} raised · {s.droppedByCode} dropped by code · {s.droppedByCritic} dropped by the Critic · {s.kept} kept for an Author.</p>
    {s.kept === 0 ? <p>The Critic dropped all {s.raised} {s.raised === 1 ? 'idea' : 'ideas'}.</p>
      : <p>Of the {s.kept} kept: {s.submitted} submitted ({out.accepted} accepted, {out.rejected} rejected, {out.open} still open), {s.dismissed} dismissed, {s.untriaged} not triaged.</p>}
    <p className="muted small">&ldquo;Kept&rdquo; is the Critic&rsquo;s opinion, not a measure of how likely an idea is to be right.</p>
  </>);
}

export function QualityCard({ quality, heading = 'Obligation quality', startOpen = false }: { quality: Quality; heading?: string; startOpen?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const e = quality.evidence, v = quality.validation, r = quality.review, req = quality.requirements, c = quality.changeItems;
  const decided = r.agentDecided ?? 0;
  const flags = Object.entries(v.flags).filter(([kind, n]) => n > 0 && kind !== 'DROPPED_CITATION');
  return (
    <section className="panel ql-card" aria-labelledby="ql-heading"><div className="panel-body">
      <h2 id="ql-heading">{heading}</h2>
      <p className="ql-line">{qualityLine(quality)}</p>
      <p className="ql-note small">Measured against what the agents found. It does not show that nothing was missed.</p>
      <button type="button" className="ql-toggle" aria-expanded={open} aria-controls="ql-body" onClick={() => setOpen(o => !o)}>
        {open ? 'Hide the measures' : 'Show the measures'}<Icon name="chevron" /></button>
      <div id="ql-body" className={`rv-collapse ql-fold${open ? ' is-open' : ''}`} inert={!open}><div>
        <dl className="ql-dl">
          <Row name="Evidence">
            <p>Strong {e.STRONG.AGENT} · Weak {e.WEAK.AGENT} · None {e.NONE.AGENT} (from the agents); speculated {e.STRONG.SPECULATED + e.WEAK.SPECULATED + e.NONE.SPECULATED}, added by hand {e.STRONG.MANUAL + e.WEAK.MANUAL + e.NONE.MANUAL}, both with no evidence.</p>
            <p className="muted small">Strong: a requirement cited from Jira, Xray, API text or a policy. Weak: the pull request&rsquo;s own code, or statements that are not requirements.</p>
          </Row>
          <Row name="Requirements covered">
            <p>{sure(req.covered, req.total, 'no requirements were found')}</p>
            {req.uncovered.length ? (<ul className="ql-list" aria-label="Requirements not covered">{req.uncovered.map(u => <li key={u.factId}>{u.statement} <span className="muted small">found by {FINDER(u.foundBy)}</span></li>)}</ul>) : null}
            <p className="muted small">A requirement counts as covered even if its obligation was rejected: that is a decision, not a gap.</p>
          </Row>
          <Row name="What the checks caught">
            <p>{v.proposed} proposed · {v.dropped.duplicate + v.dropped.vague + v.dropped.other} dropped ({v.dropped.duplicate} duplicate, {v.dropped.vague} vague, {v.dropped.other} other) · {v.published} published · {v.discardedClaims} {v.discardedClaims === 1 ? 'claim' : 'claims'} discarded for a missing quote.</p>
            {flags.length ? (<ul className="ql-list" aria-label="Flags raised">{flags.map(([kind, n]) => <li key={kind}>{kind.toLowerCase().replace(/_/g, ' ')}: {n}</li>)}</ul>) : null}
          </Row>
          <Row name="Review progress">
            <p>{r.ACCEPTED ?? 0} accepted · {r.REJECTED ?? 0} rejected · {r.IN_REVIEW ?? 0} in review · {r.CLARIFICATION_REQUIRED ?? 0} waiting on a question · {r.DRAFT ?? 0} draft.</p>
            <p>{r.agentAccepted ?? 0} accepted of {decided} decided from the agents.</p>
            <p className="muted small">This shows agreement, not truth: an Authority may accept what it did not check.</p>
          </Row>
          <Row name="Speculation"><Speculation q={quality} /></Row>
          <Row name="Change coverage">
            {c.state === 'NOT_RECORDED' ? <p>Not recorded for this evaluation.</p> : (<>
              <p>{sure(c.named, c.total, 'the analyst listed no changed items')} changed items named by an obligation.</p>
              {c.unnamed.length ? (<ul className="ql-list" aria-label="Changed items not named">{c.unnamed.map(u => <li key={`${u.kind}:${u.name}`}><span className="muted small">{u.kind}</span> {u.name}</li>)}</ul>) : null}
              <p className="muted small">&ldquo;Named&rdquo; means an obligation says it addresses the item. It does not mean it was tested or verified.</p></>)}
          </Row>
          <Row name="Still open">
            {quality.open.length ? <ul className="ql-list">{quality.open.map(i => <li key={i.kind}>{openWords(i)}</li>)}</ul> : <p>Nothing is open.</p>}
          </Row>
        </dl>
        <p className="muted small">Rule {quality.rule}, worked out from recorded facts and citations at <time dateTime={quality.computedAt}>{new Date(quality.computedAt).toLocaleString()}</time>.</p>
      </div></div>
    </div></section>
  );
}
