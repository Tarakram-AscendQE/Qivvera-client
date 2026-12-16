import type { ReviewObligation } from './review-model';
import { draftsToSend, originWords, waitingForAnswer } from './review-model';

/**
 * What an Author sees below the obligations, its button at the bottom right: one button that sends every draft for review (the agents'
 * and the hand-made), and a plain warning when nobody holds the Policy Authority role on the application, because a send then tells
 * nobody. Counts and fixed sentences only: nothing a model wrote is shown here. The page owns the request; this only draws.
 *
 * `otherAuthorities` is how many other people could decide (the server leaves the signed-in person out); undefined when an older
 * server does not say, and then nothing is warned about.
 */
interface Props {
  readonly obligations: readonly ReviewObligation[]; readonly otherAuthorities: number | undefined; readonly alsoAuthority: boolean;
  readonly busy: boolean; readonly sending: boolean; readonly onSend: () => void;
}
export function SendAllForReview({ obligations, otherAuthorities, alsoAuthority, busy, sending, onSend }: Props) {
  const drafts = draftsToSend(obligations), waiting = waitingForAnswer(obligations), noOne = otherAuthorities === 0;
  if (!drafts.length && !waiting && !noOne) return null;
  const n = drafts.length;
  return (
    <section className="panel rv-send" aria-labelledby="send-heading"><div className="panel-body">
      <h2 id="send-heading">Send for review</h2>
      {n ? <>
        <p>{n} {n === 1 ? 'obligation is still a draft' : 'obligations are still drafts'}, not yet with a Policy Authority: {originWords(drafts)}.</p>
        <p className="small muted">Each one is checked as if you sent it on its own. If one cannot be sent, none are.</p>
        <div className="form-actions"><button type="button" className="button primary" disabled={busy} aria-busy={sending || undefined} onClick={onSend}>{sending ? 'Sending…' : `Send all ${n} for review`}</button></div>
      </> : null}
      {waiting ? <p className="small muted">{waiting} {waiting === 1 ? 'obligation is' : 'obligations are'} waiting for your answer to a question from the Policy Authority.
        {' '}{waiting === 1 ? 'Open it' : 'Open each one'} and send {waiting === 1 ? 'it' : 'them'} again when you have answered; Send all does not include {waiting === 1 ? 'it' : 'them'}.</p> : null}
      {noOne ? <p className="rv-nopa">{alsoAuthority
        ? 'You are the only Policy Authority on this application. Nobody else will be told when you send obligations for review, and the review rules do not let you decide on obligations you proposed yourself, which includes the agents\' drafts made for you. Ask your workspace administrator to give another person the role.'
        : 'No Policy Authority is assigned to this application, so nobody can decide on these obligations or be told when you send them for review. Ask your workspace administrator to give someone the Policy Authority role on this application.'}</p> : null}
    </div></section>
  );
}
