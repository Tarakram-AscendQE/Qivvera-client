import { describeRejected } from './review-model';
import { stepLabel } from './pipeline-model';

/**
 * Claims the checks rejected because the agent could not back them with an exact quote from a source (DROPPED_CITATION flags, read from
 * the review data the backend already keeps). One collapsed line, the count first and the detail only on request. Each claim is one
 * plain sentence with the reason; the quote the agent gave sits in a fold of its own. They were not used as evidence and nothing here
 * decides anything, but a claim can still be true, so it says so. Everything shown is text from a model and is drawn as text.
 */
interface ReviewPart { readonly flags: readonly { readonly kind: string; readonly detail: string }[] }

/** The agents' step keys mean nothing to a reader: use the names the page shows. */
const plain = (text: string): string => text.replace(/\bagent\.[a-z_]+/g, key => stepLabel(key)).replace(/\bfact "/g, 'statement "');

export function rejectedFromReview(review: ReviewPart): readonly string[] {
  return review.flags.filter(f => f.kind === 'DROPPED_CITATION').map(f => plain(f.detail));
}

export function RejectedStatements({ rejected }: { rejected: readonly string[] }) {
  if (rejected.length === 0) return null;
  const claims = rejected.map(describeRejected);
  return (
    <details className="pl-rejected">
      <summary>{rejected.length} {rejected.length === 1 ? 'claim' : 'claims'} the agents could not prove (not used)</summary>
      <p className="small">The agents found {rejected.length === 1 ? 'this' : 'these'} but could not point to an exact quote in a source, so {rejected.length === 1 ? 'it was not' : 'none was'} used as evidence. A claim can still be true: check {rejected.length === 1 ? 'it' : 'them'} yourself.</p>
      <ul>{claims.map((c, i) => (
        <li key={i}>
          {c.statement === null ? c.raw : (<>
            <strong>{c.who}</strong> said: &ldquo;{c.statement}&rdquo; <span className="rj-why">{c.why}</span>
            {c.quote ? <details className="rj-quote"><summary>The quote the agent gave</summary><p>{c.quote}</p></details> : null}
          </>)}
        </li>))}
      </ul>
    </details>
  );
}
