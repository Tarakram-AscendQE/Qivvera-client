import { LinkFacts, SuggestedPolicy } from './PolicyLinkParts';
import type { FrozenObligation, VerificationRound } from './verification-model';

/** A round as it is recorded, read-only: per accepted obligation, its links, what was decided and any suggested policy. */
export function VerificationRecord({ round, obligations }: { round: VerificationRound; obligations: readonly FrozenObligation[] }) {
  const decided = new Map(round.decisions.map(d => [d.proposalId, d]));
  const states = new Map(round.items.map(i => [i.obligationId, i.state]));
  return (
    <>
      {round.note ? <p className="small">{round.note}</p> : null}
      {round.failureMessage ? <p className="small">{round.failureMessage}</p> : null}
      {round.status === 'FAILED' || round.status === 'RUNNING' ? null : obligations.map(o => {
        const links = round.proposals.filter(p => p.obligationId === o.id), state = states.get(o.id), heading = `vf-${round.id}-${o.id}`;
        return (
          <div key={o.id} className="vf-obligation" role="group" aria-labelledby={heading}>
            <h3 id={heading}>{o.title}</h3>
            <p className="small muted">{o.statement}</p>
            {state === 'NO_POLICY' ? <p><span className="pill tone-not-ready">Indeterminate: no policy</span></p> : null}
            {state === 'LINKED' ? <p><span className="pill tone-ready">Linked to a policy</span></p> : null}
            {links.length ? <ul className="vf-links">{links.map(link => {
              const decision = decided.get(link.id);
              return (
                <li key={link.id}>
                  <LinkFacts link={link} />
                  <p className="small">{decision ? `${decision.action === 'CONFIRM' ? 'Confirmed' : 'Removed'} by ${decision.decidedBy}` : 'Not decided yet'}</p>
                </li>);
            })}</ul> : <p className="small muted">No policy link was proposed.</p>}
            {state === 'LINKED' ? null : round.suggestions.filter(s => s.obligationId === o.id).map(s => <SuggestedPolicy key={s.id} suggestion={s} />)}
          </div>);
      })}
    </>
  );
}
