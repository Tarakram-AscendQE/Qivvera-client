import { useEffect, useRef } from 'react';

/**
 * "What happens next", at the end of the evaluation page: one clear next action, and what it is waiting for. The Review button
 * stays visible but unavailable (aria-disabled, so it can still be reached and read) until the agents have created the
 * obligations; it becomes a link then, and the card announces the change politely. An evaluation that ended without obligations
 * says so and offers the way back instead of a review button.
 */
export interface NextStepData {
  readonly id: string; readonly applicationId: string; readonly changeId?: string; readonly status: string;
  readonly supersededBy: string | null; readonly frozenSetId?: string | null;
}
const READY = ['AWAITING_REVIEW', 'IN_REVIEW', 'FROZEN'];
const ENDED_WITHOUT_OBLIGATIONS: Record<string, string> = {
  FAILED: 'This evaluation did not finish, so there is nothing to review yet. Go back and evaluate the pull request again.',
  INTERRUPTED: 'This evaluation was interrupted before it finished, so there is nothing to review yet. Go back and evaluate the pull request again.',
  CANCELLED: 'This evaluation was cancelled, so there is nothing to review.',
  SUPERSEDED: 'A newer evaluation replaced this one, so there is nothing to review here.',
};
const REVIEW = 'Review the proposed obligations';

export function NextStep({ evaluation }: { evaluation: NextStepData }) {
  const { id, status } = evaluation;
  const ready = READY.includes(status), frozen = status === 'FROZEN', ended = status in ENDED_WITHOUT_OBLIGATIONS;
  const card = useRef<HTMLElement>(null), wasReady = useRef(ready);
  useEffect(() => {   // only when it turns ready while the person is watching: bring it into view, gently
    if (ready && !wasReady.current) {
      const calm = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
      card.current?.scrollIntoView?.({ block: 'nearest', behavior: calm ? 'auto' : 'smooth' });
    }
    wasReady.current = ready;
  }, [ready]);
  const back = evaluation.changeId ? { href: `#/changes/${evaluation.changeId}`, text: 'Back to the change' } : { href: `#/applications/${evaluation.applicationId}/pulls`, text: 'Back to pull requests' };
  return (
    <section ref={card} className={`next-step${ready ? ' is-ready' : ''}`} aria-labelledby="next-step-heading">
      <h2 id="next-step-heading">What happens next</h2>
      <div role="status" className="next-step-body">
        {ready ? <p>{frozen ? 'The obligations were reviewed and frozen.' : 'The agents have finished and proposed obligations. Next, each one is reviewed: accepted, rejected, or sent back with a question.'}</p>
          : ended ? <p>{ENDED_WITHOUT_OBLIGATIONS[status]}</p>
          : <p id="next-step-hint">The agents are still working. When they finish, the proposed obligations are ready for a person to review. This page updates by itself.</p>}
      </div>
      <div className="next-step-actions">
        {ready ? <a className="button primary" href={`#/evaluations/${id}/review`}>{frozen ? 'See the reviewed obligations' : REVIEW}</a>
          : ended ? null
          : <button type="button" className="button primary" aria-disabled="true" aria-describedby="next-step-hint" onClick={event => event.preventDefault()}>{REVIEW}</button>}
        {frozen && evaluation.frozenSetId ? <a className="button" href={`#/frozen-sets/${evaluation.frozenSetId}`}>Open the frozen obligation set</a> : null}
        {evaluation.supersededBy ? <a className="button primary" href={`#/evaluations/${evaluation.supersededBy}`}>Open the newer evaluation</a> : null}
        {ended ? <a className="button" href={back.href}>{back.text}</a> : null}
      </div>
    </section>
  );
}
