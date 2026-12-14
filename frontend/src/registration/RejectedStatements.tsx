import { stepLabel } from './pipeline-model';

/**
 * Statements the checks rejected because the quote the AI gave was not found in the evidence (DROPPED_CITATION flags, read from
 * the review data the backend already keeps). One collapsed line under the live console: the count, labelled unverified, and the
 * text only on request. They were not used; nothing here decides anything.
 */
interface ReviewPart { readonly flags: readonly { readonly kind: string; readonly detail: string }[] }

/** The agents' step keys mean nothing to a reader: use the names the page shows. */
const plain = (text: string): string => text.replace(/\bagent\.[a-z_]+/g, key => stepLabel(key)).replace(/\bfact "/g, 'statement "');

export function rejectedFromReview(review: ReviewPart): readonly string[] {
  return review.flags.filter(f => f.kind === 'DROPPED_CITATION').map(f => plain(f.detail));
}

export function RejectedStatements({ rejected }: { rejected: readonly string[] }) {
  if (rejected.length === 0) return null;
  const many = rejected.length > 1;
  return (
    <details className="pl-rejected">
      <summary>{rejected.length} {many ? 'statements were' : 'statement was'} rejected: no matching evidence (unverified, not used)</summary>
      <ul>{rejected.map((text, i) => <li key={i}>{text}</li>)}</ul>
    </details>
  );
}
