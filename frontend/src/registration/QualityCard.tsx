import { useState, type ReactNode } from 'react';
import { stepLabel } from './pipeline-model';
import { Icon } from './review-icons';
import { attentionLine, flagWords, qualityLine, openWords, type Quality } from './review-model';

/**
 * Obligation quality: how much of this set rests on evidence, what was and was not covered, what is still open. Counts with the list
 * behind them, measured against what the agents found: it never shows a rating, a verdict colour or that nothing was missed. The server
 * counts it from recorded facts and their citations (a speculation is never evidence). Everything a model wrote is drawn as text.
 * Each measure is a plain question with its answer first and what it means after, so a reader never has to know the jargon.
 * `heading`/`startOpen` let the frozen page show the same card as a snapshot.
 */
const sure = (n: number, m: number, none: string): ReactNode => m === 0 ? <>— <span className="muted">({none})</span></> : `${n} of ${m}`;
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function Row({ question, children }: { question: string; children: ReactNode }) {
  return <div className="ql-row"><dt>{question}</dt><dd>{children}</dd></div>;
}

function Speculation({ q }: { q: Quality }) {
  const s = q.speculation;
  if (s.state !== 'DONE')
    return <>{s.state === 'NOT_IN_THIS_EVALUATION' ? 'This evaluation ran before the agents raised ideas, so there are no figures.'
      : s.state === 'OFF' ? 'Switched off for this deployment, so no idea was raised.'
        : 'The idea step did not complete, so no idea was shown to anyone. This is not the same as none raised.'}</>;
  if (s.raised === 0) return <>The agents raised no ideas.</>;
  const out = s.submittedOutcome;
  return (<>
    <p className="ql-answer">{plural(s.raised, 'idea', 'ideas')} raised: {s.droppedByCode} removed automatically as copies, {s.droppedByCritic} dropped by the Critic after looking into it, {s.kept} kept for an Author.</p>
    {s.kept === 0 ? <p>The Critic dropped all {s.raised} {s.raised === 1 ? 'idea' : 'ideas'}.</p>
      : <p>Of the {s.kept} kept: {s.submitted} submitted ({out.accepted} accepted, {out.rejected} rejected, {out.open} still open), {s.dismissed} dismissed, {s.untriaged} not decided yet.</p>}
    <p className="muted small">An idea is something this change may also need that no source states. The Critic is the AI step that looks into each one. &ldquo;Kept&rdquo; is its opinion, not a measure of how likely an idea is to be right.</p>
  </>);
}

export function QualityCard({ quality, heading = 'Obligation quality', startOpen = false }: { quality: Quality; heading?: string; startOpen?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const e = quality.evidence, v = quality.validation, r = quality.review, req = quality.requirements, c = quality.changeItems;
  const decided = r.agentDecided ?? 0;
  const flags = Object.entries(v.flags).filter(([kind, n]) => n > 0 && kind !== 'DROPPED_CITATION');
  const removed = v.dropped.duplicate + v.dropped.vague + v.dropped.other;
  const noEvidence = Object.values(e).reduce((n, o) => n + o.SPECULATED + o.MANUAL, 0);
  return (
    <section className="panel ql-card" aria-labelledby="ql-heading"><div className="panel-body">
      <h2 id="ql-heading">{heading}</h2>
      <p className="ql-line">{qualityLine(quality)}</p>
      <p className="ql-attention">{attentionLine(quality)}</p>
      <p className="ql-note small">Measured against what the agents found. It does not show that nothing was missed.</p>
      <button type="button" className="ql-toggle" aria-expanded={open} aria-controls="ql-body" onClick={() => setOpen(o => !o)}>
        {open ? 'Hide the explanation' : 'What do these numbers mean?'}<Icon name="chevron" /></button>
      <div id="ql-body" className={`rv-collapse ql-fold${open ? ' is-open' : ''}`} inert={!open}><div>
        <p className="muted small">These are counts and lists, worked out by fixed rules from what the agents recorded. Nothing here is the AI&rsquo;s opinion of its own work, and nothing here says the code is right.</p>
        <dl className="ql-dl">
          <Row question="Is each obligation backed by a real source?">
            <p className="ql-answer">From the agents: strong {e.STRONG.AGENT} · weak {e.WEAK.AGENT} · none {e.NONE.AGENT}.</p>
            <ul className="ql-list" aria-label="What strong, weak and none mean">
              <li><strong>Strong</strong>: a requirement from Jira, a test case, an API description or a policy backs it. Someone other than the code&rsquo;s author said it must hold.</li>
              <li><strong>Weak</strong>: only the pull request&rsquo;s own code backs it, or statements that are not requirements. Nobody else said it must hold.</li>
              <li><strong>None</strong>: nothing recorded backs it.</li>
            </ul>
            {noEvidence ? <p>{plural(noEvidence, 'other obligation has', 'other obligations have')} no evidence by definition: made from an idea ({e.STRONG.SPECULATED + e.WEAK.SPECULATED + e.NONE.SPECULATED}) or added by hand ({e.STRONG.MANUAL + e.WEAK.MANUAL + e.NONE.MANUAL}).</p> : null}
          </Row>
          <Row question="Does every requirement have an obligation?">
            <p className="ql-answer">{sure(req.covered, req.total, 'no requirements were found')}{req.total ? ` ${req.total === 1 ? 'requirement the agents found is' : 'requirements the agents found are'} used by an obligation.` : null}</p>
            {req.uncovered.length ? (<ul className="ql-list" aria-label="Requirements not covered">{req.uncovered.map(u => <li key={u.factId}>{u.statement} <span className="muted small">found by {stepLabel(u.foundBy)}</span></li>)}</ul>) : null}
            <p className="muted small">A requirement counts as covered even if its obligation was rejected: that is a decision, not a gap.</p>
          </Row>
          <Row question="What did the automatic checks do?">
            <p className="ql-answer">The agents proposed {plural(v.proposed, 'obligation', 'obligations')}. {removed === 0 ? 'None' : removed} {removed === 1 ? 'was' : 'were'} removed{removed ? ` (${v.dropped.duplicate} duplicate, ${v.dropped.vague} too vague, ${v.dropped.other} other)` : ''} and {v.published} went to review.</p>
            <p>{plural(v.discardedClaims, 'claim was', 'claims were')} thrown away because the quote the agent gave was not in the source.</p>
            {flags.length ? (<ul className="ql-list" aria-label="Flags raised">{flags.map(([kind, n]) => <li key={kind}>{n} {flagWords(kind)}</li>)}</ul>) : null}
            {flags.length ? <p className="muted small">A flag is a note for the reviewer. Only duplicates and obligations too vague to test are removed; everything else stays for a person to settle.</p> : null}
          </Row>
          <Row question="Where is the review?">
            <p className="ql-answer">{r.ACCEPTED ?? 0} accepted · {r.REJECTED ?? 0} rejected · {r.IN_REVIEW ?? 0} in review · {r.CLARIFICATION_REQUIRED ?? 0} waiting on a question · {r.DRAFT ?? 0} draft.</p>
            <p>{r.agentAccepted ?? 0} of the {decided} decided obligations from the agents were accepted.</p>
            <p className="muted small">This shows agreement, not truth: an Authority may accept what it did not check.</p>
          </Row>
          <Row question="What did the agents only guess?"><Speculation q={quality} /></Row>
          <Row question="Are the changed routes, functions and tables mentioned?">
            {c.state === 'NOT_RECORDED' ? <p>Not recorded for this evaluation.</p> : (<>
              <p className="ql-answer">{sure(c.named, c.total, 'the analyst listed no changed items')}{c.total ? ` changed ${c.total === 1 ? 'item is' : 'items are'} named by an obligation.` : null}</p>
              {c.unnamed.length ? (<ul className="ql-list" aria-label="Changed items not named">{c.unnamed.map(u => <li key={`${u.kind}:${u.name}`}><span className="muted small">{u.kind}</span> {u.name}</li>)}</ul>) : null}
              <p className="muted small">&ldquo;Named&rdquo; means an obligation says it addresses the item. It does not mean it was tested or verified. A low number can also mean the writer did not say which changes an obligation is about.</p></>)}
          </Row>
          <Row question="What still needs a person?">
            {quality.open.length ? <ul className="ql-list">{quality.open.map(i => <li key={i.kind}>{openWords(i)}</li>)}</ul> : <p>Nothing is open.</p>}
          </Row>
        </dl>
        <p className="muted small">Rule {quality.rule}, worked out from recorded facts and citations at <time dateTime={quality.computedAt}>{new Date(quality.computedAt).toLocaleString()}</time>.</p>
      </div></div>
    </div></section>
  );
}
