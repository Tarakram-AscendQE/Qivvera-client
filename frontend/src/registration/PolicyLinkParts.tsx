import { useState } from 'react';
import type { ReactNode } from 'react';
import type { FrozenObligation, PinnedPolicy, Proposal, Suggestion } from './verification-model';

/** One accepted obligation (what must hold) beside what the policies say about it. */
export function Pair({ id, obligation, state, children }: { id: string; obligation: FrozenObligation; state?: ReactNode; children: ReactNode }) {
  return (
    <div className="vf-obligation" role="group" aria-labelledby={id}>
      <div className="vf-need">
        <h4 id={id}>{obligation.title}</h4>
        <p className="small muted">{obligation.statement}</p>
        {state}
      </div>
      <div className="vf-backing">{children}</div>
    </div>
  );
}

/** The policy's own words with the quoted part marked. Text only: nothing from a policy or a model is read as markup. */
function Words({ statement, quote }: { statement: string; quote: string | null }) {
  const at = quote ? statement.indexOf(quote) : -1;
  if (!quote || at < 0) return <>{statement}</>;
  return <>{statement.slice(0, at)}<mark>{quote}</mark>{statement.slice(at + quote.length)}</>;
}

/** How a control names a policy obligation: its id, and the policy's id when two pinned policies use the same one. */
export function policyName(policy: PinnedPolicy, pinned: readonly PinnedPolicy[]): string {
  const shared = pinned.filter(p => p.policyObligationId === policy.policyObligationId).length > 1;
  return shared ? `${policy.policyObligationId} (${policy.policyId})` : policy.policyObligationId;
}

/** Which policy an obligation comes from: its id and title. */
export const policySource = (policy: PinnedPolicy) => `${policy.policyId} · ${policy.policyTitle}`;

/** One proposed link: which policy obligation, its words, and who proposed it and why. */
export function LinkFacts({ link }: { link: Proposal }) {
  const byModel = link.proposedBy === 'agent.policy_analyst';
  return (
    <>
      <p className="vf-policy"><strong>{link.policy.policyObligationId}</strong> <span className="muted">{policySource(link.policy)}</span>
        {link.unchangedSinceRound === null ? null : <> <span className="pill tone-waiting">Unchanged since round {link.unchangedSinceRound}</span></>}</p>
      <blockquote className="vf-words"><Words statement={link.policy.statement} quote={link.quote} /></blockquote>
      {byModel ? <p className="small muted">Policy Analyst&apos;s reason: {link.reason}</p> : <p className="small muted">Added by {link.proposedBy}.</p>}
    </>
  );
}

/** A policy someone could add. It has no authority; its file text is copied exactly as it was made. */
export function SuggestedPolicy({ suggestion }: { suggestion: Suggestion }) {
  const [copied, setCopied] = useState('');
  const titleId = `vf-suggestion-${suggestion.id}`;

  function copy() {
    const failed = () => setCopied('Copying did not work here. Select the text and copy it.');
    if (!navigator.clipboard) { failed(); return; }
    navigator.clipboard.writeText(suggestion.yamlText).then(() => setCopied('Copied.'), failed);
  }

  return (
    <div className="vf-suggestion">
      <p id={titleId}><strong>Suggested policy: {suggestion.title}</strong> <span className="muted">({suggestion.shownSeverity} severity, shown only)</span></p>
      <p className="small muted">It is not a policy. It counts only once the policy owner adds it to the policies repository.</p>
      <p className="small">{suggestion.rule}</p>
      <details className="vf-file">
        <summary>Why it is suggested, and the file text</summary>
        <ul className="small">{suggestion.reasons.map((reason, i) => <li key={i}>{reason.text}</li>)}</ul>
        <pre className="vf-yaml">{suggestion.yamlText}</pre>
      </details>
      <button type="button" className="button" aria-describedby={titleId} onClick={copy}>Copy text</button>
      <span className="small muted" aria-live="polite"> {copied}</span>
    </div>
  );
}
