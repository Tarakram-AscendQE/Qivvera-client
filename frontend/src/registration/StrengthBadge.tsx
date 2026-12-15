import { strengthWords, type ReviewObligation } from './review-model';

/**
 * "Evidence: strong / weak / none" as words, never colour alone. The server decides it by a fixed rule from recorded citations; a
 * model's own confidence is never part of it. A speculated obligation has its own marking and gets no badge here.
 */
export function StrengthBadge({ o }: { o: Pick<ReviewObligation, 'strength' | 'origin'> }) {
  const words = strengthWords(o.strength, o.origin);
  return words ? <span className={`ql-badge is-${(o.strength ?? 'NONE').toLowerCase()}`}>{words}</span> : null;
}
