import { useEffect, useRef, useState } from 'react';
import { DecisionPanel, type Draft } from './DecisionPanel';
import { EvidenceList } from './EvidenceList';
import { CritBars } from './review-icons';
import { SpeculatedBasis } from './SpeculatedBasis';
import { checkName, confidenceWords, flagName, isSpeculated, plain, stateInfo, strengthExplained, type Flag, type ReviewObligation } from './review-model';
import { StrengthBadge } from './StrengthBadge';

/**
 * One obligation, in the order a reviewer thinks: what it is, why it exists and what supports it, what to check, what the
 * checks said, what has been done, then what you can do. Every field the page showed before is still here.
 * Actions follow the person's roles and the evaluation being open; the server decides, the buttons only appear where they can work.
 */
interface Props {
  readonly o: ReviewObligation; readonly flags: readonly Flag[]; readonly open: boolean; readonly author: boolean; readonly authority: boolean;
  readonly busy: boolean; readonly draft: Draft; readonly focusHeading: boolean;
  readonly onDraft: (draft: Draft) => void; readonly onAct: (action: string, extra?: Record<string, unknown>) => void;
}
export function ObligationDetail({ o, flags, open, author, authority, busy, draft, focusHeading, onDraft, onAct }: Props) {
  const info = stateInfo(o.reviewState), heading = useRef<HTMLHeadingElement>(null), speculated = isSpeculated(o);
  const [active, setActive] = useState<string | null>(null);
  useEffect(() => { if (focusHeading) heading.current?.focus(); }, [focusHeading]);
  return (
    <section className="rv-detail panel" aria-labelledby={`ob-${o.id}`}><div className="panel-body">
      <header className="rv-head">
        <h2 id={`ob-${o.id}`} ref={heading} tabIndex={-1}>{o.title}</h2>
        <span key={o.reviewState} className={`${info.pill} rv-state`}>{info.label}</span>
        {speculated ? (<><span className="pill rv-spec">Speculated</span><span className="pill sp-pill">No evidence</span></>) : null}
      </header>
      <div className="rv-chips">
        <span className="rv-chip-plain">{o.category}</span>
        <CritBars level={o.criticality} />
        {o.suggestedSeverity ? <span className="small muted">agents suggested {o.suggestedSeverity}</span> : null}
        <span className="rv-chip-plain soft">{speculated ? `Speculated by the agents, submitted by ${o.proposedBy}` : `${o.origin === 'MANUAL' ? 'Added by hand' : 'Proposed by the agents'} for ${o.proposedBy}`}</span>
        <span className="rv-chip-plain soft">Version {o.version}</span>
        <StrengthBadge o={o} />
      </div>
      <p className="rv-statement">{o.statement}</p>
      {o.strength && !speculated ? <p className="small muted ql-why">{strengthExplained(o.strength, o.origin)}</p> : null}
      {confidenceWords(o.modelConfidence) ? <p className="small muted ql-why">{confidenceWords(o.modelConfidence)}</p> : null}

      {speculated ? <SpeculatedBasis link={o.speculation} /> : <EvidenceList o={o} active={active} onActive={setActive} />}

      <div className="rv-check">
        <div><h3>Acceptance criteria</h3><ol className="rv-criteria">{o.acceptanceCriteria.map((c, i) => <li key={i}>{c}</li>)}</ol></div>
        <div><h3>How it could be verified</h3><p className="rv-callout">{o.verificationIntent}</p>
          {o.affectedComponents.length || o.affectedApis.length ? (<><h3>What it affects</h3>
            <ul className="rv-affects" aria-label="What it affects">{[...o.affectedComponents.map(c => ['Component', c]), ...o.affectedApis.map(a => ['API', a])].map(([kind, name], i) =>
              <li key={i}><span className="rv-tag soft">{kind}</span> <code>{name}</code></li>)}</ul></>) : null}
          {o.covers?.length ? (<><h3>Changes it names</h3>
            <p className="small muted">The agents said this is about these changed items. Only the names were checked; nobody has tested that the change meets it.</p>
            <ul className="rv-affects" aria-label="Changes it names">{o.covers.map((name, i) => <li key={i}><code>{name}</code></li>)}</ul></>) : null}</div>
      </div>

      {flags.length ? (<div className="rv-flags"><h3>What the checks said</h3>
        <ul>{flags.map((f, i) => <li key={i}><strong>{flagName(f.kind)}</strong> <span className="small muted">({checkName(f.raisedBy)})</span>: {plain(f.detail)}</li>)}</ul></div>) : null}

      {o.lastAction ? (<p className="rv-last small muted">Last: {o.lastAction.action.toLowerCase().replaceAll('_', ' ')} by {o.lastAction.actor}
        {o.lastAction.rationale ? ` — "${o.lastAction.rationale}"` : ''} <time dateTime={o.lastAction.at}>({new Date(o.lastAction.at).toLocaleString()})</time></p>) : null}

      {open && author && ['DRAFT', 'CLARIFICATION_REQUIRED'].includes(o.reviewState) ? (
        <div className="form-actions"><button type="button" className="button primary" disabled={busy} onClick={() => onAct('SUBMIT')}>Submit for review</button></div>) : null}
      {open && author && o.reviewState === 'IN_REVIEW' ? (
        <div className="form-actions"><button type="button" className="button" disabled={busy} onClick={() => onAct('WITHDRAW')}>Withdraw</button></div>) : null}
      {open && authority && o.reviewState === 'IN_REVIEW' ? <DecisionPanel o={o} draft={draft} busy={busy} onDraft={onDraft} onDecide={onAct} /> : null}
    </div></section>
  );
}
