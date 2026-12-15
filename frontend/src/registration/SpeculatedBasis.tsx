import { Icon } from './review-icons';
import type { SpeculatedLink } from './review-model';

/**
 * What stands behind an obligation an Author made from a speculated idea: nothing. This takes the place of the facts panel. It says so
 * in words, shows what the Critic said (an opinion, labelled as one), why the idea was raised and what would confirm it, and the
 * Author's note with their name and the date. All of it is text read from the idea's immutable row; none of it is a fact, a source or a quote.
 */
export const AI_OPINION = 'AI opinion. Not evidence. Not checked against any source.';

/** The Critic's four answers as a definition list; `raised` adds the Speculator's reasoning (the card keeps that in a fold of its own). */
export function CriticSays({ reason, concern, checked, toConfirm, raised }: {
  reason: string | null; concern: string | null; checked: string | null; toConfirm: string; raised?: string;
}) {
  return (
    <dl className="sp-says">
      <div><dt>Why the Critic kept it</dt><dd>{reason}</dd></div>
      {concern ? <div><dt>The Critic&apos;s concern</dt><dd>{concern}</dd></div> : null}
      <div><dt>What the Critic checked</dt><dd>{checked}</dd></div>
      <div><dt>What would confirm it</dt><dd>{toConfirm}</dd></div>
      {raised ? <div><dt>Why it was raised</dt><dd>{raised}</dd></div> : null}
    </dl>
  );
}

export function SpeculatedBasis({ link }: { link: SpeculatedLink | null | undefined }) {
  return (
    <div className="rv-evidence sp-basis-panel">
      <h3>Why it exists</h3>
      <p className="sp-noev"><strong>No evidence cited.</strong> The agents raised this idea with nothing behind it. The Critic kept it as an opinion and an Author submitted it. It is not a finding.</p>
      {link ? (<>
        <p className="sp-label"><Icon name="model" />{AI_OPINION}</p>
        <CriticSays reason={link.criticReason} concern={link.criticConcern} checked={link.criticChecked} toConfirm={link.toConfirm} raised={link.proposerReasoning} />
        {link.note ? (<div className="sp-note"><h3>The Author&apos;s note</h3><p>{link.note}</p>
          <p className="small muted">{link.submittedBy}{link.submittedAt ? <> · <time dateTime={link.submittedAt}>{new Date(link.submittedAt).toLocaleString()}</time></> : null}</p></div>) : null}
      </>) : null}
    </div>
  );
}
