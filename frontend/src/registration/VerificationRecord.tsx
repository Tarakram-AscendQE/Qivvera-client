import { LinkFacts, Pair, SuggestedPolicy } from './PolicyLinkParts';
import { Mark, Strip } from './VerificationProgress';
import type { FrozenObligation, VerificationRound } from './verification-model';

/**
 * A round as it is recorded, read-only: per accepted obligation, its links, what was decided and any suggested policy.
 * A finished round lists the obligations with no policy first, because they are what somebody has to act on.
 */
export function VerificationRecord({ round, obligations }: { round: VerificationRound; obligations: readonly FrozenObligation[] }) {
  const decided = new Map(round.decisions.map(d => [d.proposalId, d]));
  const states = new Map(round.items.map(i => [i.obligationId, i.state]));
  const linksOf = (id: string) => round.proposals.filter(p => p.obligationId === id);
  const finished = round.status === 'PASSED' || round.status === 'STOPPED';
  const without = obligations.filter(o => finished ? states.get(o.id) === 'NO_POLICY' : !linksOf(o.id).length);
  const having = obligations.filter(o => !without.includes(o));
  const groups = [
    { list: without, title: finished ? 'Without a policy' : 'No policy proposed', tone: 'missing' },
    { list: having, title: finished ? 'With a policy' : 'Proposed links', tone: finished ? 'linked' : 'open' },
  ];
  if (!finished) groups.reverse();
  return (
    <>
      {round.note ? <p className="small">{round.note}</p> : null}
      {round.failureMessage ? <p className="small">{round.failureMessage}</p> : null}
      {round.status === 'FAILED' || round.status === 'RUNNING' ? null : <>
        <Strip cells={groups.flatMap(g => g.list.map(o => ({ key: o.id, tone: g.tone })))} />
        {groups.filter(g => g.list.length).map(group => (
          <div key={group.title}>
            <h3 className="vf-group">{group.title} ({group.list.length})</h3>
            {group.list.map(o => {
              const links = linksOf(o.id), state = states.get(o.id);
              return (
                <Pair key={o.id} id={`vf-${round.id}-${o.id}`} obligation={o}
                  state={state === 'NO_POLICY' ? <span className="pill tone-not-ready"><Mark name="stop" />Indeterminate: no policy</span>
                    : state === 'LINKED' ? <span className="pill tone-ready"><Mark name="done" />Linked to a policy</span> : null}>
                  {links.length ? <ul className="vf-links">{links.map(link => {
                    const decision = decided.get(link.id);
                    return (
                      <li key={link.id} className="vf-link" data-choice={decision?.action}>
                        <LinkFacts link={link} />
                        <p className="small">{decision ? `${decision.action === 'CONFIRM' ? 'Confirmed' : 'Removed'} by ${decision.decidedBy}` : 'Not decided yet'}</p>
                      </li>);
                  })}</ul> : <p className="small muted">No policy link was proposed.</p>}
                  {state === 'LINKED' ? null : round.suggestions.filter(s => s.obligationId === o.id).map(s => <SuggestedPolicy key={s.id} suggestion={s} />)}
                </Pair>);
            })}
          </div>))}
      </>}
    </>
  );
}
