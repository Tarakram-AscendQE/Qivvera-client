import { Icon } from './review-icons';
import { LEVELS, isSpeculated, levelWord, type ReviewObligation } from './review-model';

/**
 * An Authority's decision on one obligation: a reason (at least 10 characters, kept in the history), the criticality if
 * accepted, and three clearly different actions. The draft lives in the page, keyed by obligation, so moving between
 * obligations never loses what was typed. The buttons stay off until the reason is long enough, and the page says so.
 */
export interface Draft { readonly reason: string; readonly criticality: string }
const MIN = 10;

export function DecisionPanel({ o, draft, busy, onDraft, onDecide }: {
  o: ReviewObligation; draft: Draft; busy: boolean; onDraft: (draft: Draft) => void; onDecide: (action: string, extra: Record<string, unknown>) => void;
}) {
  const length = draft.reason.trim().length, ok = length >= MIN, hint = `reason-hint-${o.id}`, warn = `no-evidence-${o.id}`, speculated = isSpeculated(o);
  const decide = (action: string, extra: Record<string, unknown> = {}) => onDecide(action, { rationale: draft.reason.trim(), ...extra });
  return (
    <fieldset className="decision rv-decision"><legend>Your decision</legend>
      {speculated ? <p id={warn} className="sp-warn-note">No evidence supports this obligation. Accept it only if you are setting this rule on purpose, and say why.</p> : null}
      <div className="form-field"><label htmlFor={`reason-${o.id}`}>Reason *</label>
        <textarea id={`reason-${o.id}`} value={draft.reason} maxLength={2000} aria-describedby={hint} onChange={e => onDraft({ ...draft, reason: e.currentTarget.value })} />
        <div className="rv-meter-row"><span className={`rv-meter${ok ? ' is-full' : ''}`} aria-hidden="true"><i data-n={Math.min(length, MIN)} /></span>
          <p id={hint} className="small muted">{ok ? 'Ready. The reason is kept in the obligation\'s history.' : `At least ${MIN} characters (${length}/${MIN}). It is kept in the obligation's history.`}</p></div></div>
      <div className="rv-level" role="radiogroup" aria-label="Criticality if accepted">
        <span className="rv-level-label" aria-hidden="true">Criticality if accepted</span>
        {LEVELS.map(level => (
          <label key={level} className={`lv-${level.toLowerCase()}${draft.criticality === level ? ' is-on' : ''}${o.suggestedSeverity === level ? ' is-suggested' : ''}`}>
            <input type="radio" name={`crit-${o.id}`} value={level} checked={draft.criticality === level} onChange={() => onDraft({ ...draft, criticality: level })} />{levelWord(level)}</label>))}
        {o.suggestedSeverity ? <span className="small muted">The agents suggested {levelWord(o.suggestedSeverity)}.</span> : null}
      </div>
      <div className="form-actions rv-actions">
        <button type="button" className="button primary rv-accept" disabled={busy || !ok} aria-describedby={speculated ? `${hint} ${warn}` : hint} onClick={() => decide('ACCEPT', { criticality: draft.criticality })}><Icon name="check" />Accept</button>
        <button type="button" className="button rv-ask" disabled={busy || !ok} aria-describedby={hint} onClick={() => decide('REQUEST_CLARIFICATION')}><Icon name="question" />Ask for clarification</button>
        <button type="button" className="button rv-reject" disabled={busy || !ok} aria-describedby={hint} onClick={() => decide('REJECT')}><Icon name="cross" />Reject</button>
      </div>
    </fieldset>
  );
}
