import { useState } from 'react';
import { LinkFacts, Pair, policyName, policySource, SuggestedPolicy } from './PolicyLinkParts';
import { Mark, Strip } from './VerificationProgress';
import type { AddedLink, Decision, FrozenObligation, PinnedPolicy, VerificationRound } from './verification-model';

const SHOWN = 20;                                 // pinned policies listed at once; the search narrows the rest

/**
 * The Author's turn: confirm or remove every proposed link, add one by hand from the round's pinned list, then submit.
 * Nothing is preselected. The section keys this by the proposals' digest, so changed proposals start the decisions over.
 */
export function VerificationReview({ round, obligations, busy, onSubmit }: {
  round: VerificationRound; obligations: readonly FrozenObligation[]; busy: boolean; onSubmit: (decisions: Decision[], added: AddedLink[]) => void;
}) {
  const [choices, setChoices] = useState<Readonly<Record<string, Decision['action']>>>({});
  const [added, setAdded] = useState<readonly AddedLink[]>([]);
  const [adding, setAdding] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const undecided = round.proposals.filter(p => !choices[p.id]).length;
  const bare = obligations.filter(o => !added.some(a => a.obligationId === o.id)
    && !round.proposals.some(p => p.obligationId === o.id && choices[p.id] !== 'REMOVE')).length;
  const unchanged = round.proposals.filter(p => p.unchangedSinceRound !== null);
  const rowOf = new Map(round.policies.map(p => [p.label, p]));
  const wanted = search.trim().toLowerCase();
  const matches = (p: PinnedPolicy) => `${p.policyObligationId} ${p.policyId} ${p.policyTitle} ${p.statement}`.toLowerCase().includes(wanted);
  const linksOf = (id: string) => round.proposals.filter(p => p.obligationId === id);
  // Grouped by what was proposed, which never changes while deciding, so no card moves under the Author's hands.
  const proposed = obligations.filter(o => linksOf(o.id).length), unproposed = obligations.filter(o => !linksOf(o.id).length);
  const inOrder = proposed.flatMap(o => linksOf(o.id));
  const total = round.proposals.length;

  /** Scrolls to the first link still to decide and puts the keyboard on it. It decides nothing. */
  function nextToDecide() {
    const next = inOrder.find(p => !choices[p.id]);
    const radio = next && document.getElementById(`vf-${next.id}-CONFIRM`);
    if (!radio) return;
    const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    radio.closest('.vf-obligation')?.scrollIntoView?.({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
    radio.focus({ preventScroll: true });
  }

  const card = (o: FrozenObligation) => {
    const links = linksOf(o.id), mine = added.filter(a => a.obligationId === o.id);
    const heading = `vf-${round.id}-${o.id}`, list = `${heading}-add`, open = adding === o.id;
    const taken = new Set([...links.map(l => l.policy.label), ...mine.map(a => a.policyLabel)]);
    const offered = open ? round.policies.filter(p => !taken.has(p.label) && matches(p)) : [];
    const waiting = links.some(l => !choices[l.id]);
    const linked = mine.length > 0 || links.some(l => choices[l.id] === 'CONFIRM');
    // The button just pressed goes away, so the keyboard returns to this obligation's Add policy.
    const backToAdd = () => document.getElementById(`${list}-button`)?.focus();
    return (
      <Pair key={o.id} id={heading} obligation={o} state={
        waiting ? <span className="pill tone-waiting"><Mark name="wait" />To decide</span>
          : linked ? <span className="pill tone-active"><Mark name="done" />Link chosen</span>
            : <span className="pill tone-not-ready"><Mark name="stop" />No policy link</span>}>
        {links.length ? null : <p className="small muted">No policy link was proposed.</p>}
        <ul className="vf-links">
          {links.map(link => (
            <li key={link.id} className="vf-link" data-choice={choices[link.id]}>
              <LinkFacts link={link} />
              <fieldset className="vf-choice" disabled={busy}><legend className="sr-only">Decision on {policyName(link.policy, round.policies)}</legend>
                {(['CONFIRM', 'REMOVE'] as const).map(action => (
                  <label key={action}>
                    <input type="radio" id={`vf-${link.id}-${action}`} name={`vf-${link.id}`} checked={choices[link.id] === action}
                      onChange={() => setChoices(old => ({ ...old, [link.id]: action }))} />
                    <span><Mark name={action === 'CONFIRM' ? 'done' : 'remove'} />{action === 'CONFIRM' ? 'Confirm' : 'Remove'}</span>
                  </label>))}
              </fieldset>
            </li>))}
          {mine.map(link => {
            const policy = rowOf.get(link.policyLabel)!;
            return (
              <li key={link.policyLabel} className="vf-link" data-choice="CONFIRM">
                <p className="vf-policy"><strong>{policy.policyObligationId}</strong> <span className="muted">{policySource(policy)}</span> <span className="pill tone-draft">Added by you</span></p>
                <blockquote className="vf-words">{policy.statement}</blockquote>
                <button type="button" className="button" disabled={busy} onClick={() => { setAdded(old => old.filter(a => a !== link)); backToAdd(); }}>Take back {policyName(policy, round.policies)}</button>
              </li>);
          })}
        </ul>
        {!links.length && !mine.length ? round.suggestions.filter(s => s.obligationId === o.id).map(s => <SuggestedPolicy key={s.id} suggestion={s} />) : null}
        <button type="button" id={`${list}-button`} className="button" aria-expanded={open} aria-controls={list} disabled={busy}
          onClick={() => { setAdding(open ? null : o.id); setSearch(''); }}>Add policy</button>
        <div id={list} className="vf-add" hidden={!open}>
          {open ? <>
            <label htmlFor={`${list}-search`}>Search the policies</label>
            <input id={`${list}-search`} type="search" value={search} onChange={event => setSearch(event.currentTarget.value)} />
            <p className="small muted" aria-live="polite">{offered.length === 0 ? 'No policy matches.'
              : offered.length > SHOWN ? `Showing ${SHOWN} of ${offered.length}. Search to narrow the list.` : `${offered.length} to choose from.`}</p>
            <ul>{offered.slice(0, SHOWN).map(p => (
              <li key={p.label}>
                <button type="button" className="button" onClick={() => {
                  setAdded(old => [...old, { obligationId: o.id, policyLabel: p.label }]);
                  setAdding(null);
                  backToAdd();
                }}>Add {policyName(p, round.policies)}</button>
                <span className="small"><span className="muted">{policySource(p)}</span><br />{p.statement}</span>
              </li>))}</ul>
          </> : null}
        </div>
      </Pair>);
  };

  return (
    <>
      {round.note ? <p className="small">{round.note}</p> : null}
      {unchanged.length ? <p><button type="button" className="button" disabled={busy}
        onClick={() => setChoices(old => ({ ...old, ...Object.fromEntries(unchanged.map(p => [p.id, 'CONFIRM' as const])) }))}>Confirm all unchanged</button></p> : null}
      {proposed.length ? <>
        <h3 className="vf-group">Proposed links to check ({proposed.length})</h3>
        {proposed.map(card)}
      </> : null}
      {unproposed.length ? <>
        <h3 className="vf-group">No policy proposed ({unproposed.length})</h3>
        {unproposed.map(card)}
      </> : null}
      <div className="vf-bar">
        <div className="vf-bar-progress">
          {total ? <>
            <p className="vf-count"><strong>{total - undecided}</strong> of {total} decided</p>
            <Strip cells={inOrder.map(p => ({ key: p.id, tone: choices[p.id] ?? 'open' }))} />
          </> : null}
          <div id={`vf-${round.id}-left`}>
            {undecided ? <p className="small">{undecided} proposed {undecided === 1 ? 'link' : 'links'} still to decide.</p> : null}
            {bare ? <p className="small">{bare} {bare === 1 ? 'obligation has' : 'obligations have'} no policy link, so the round will stop.</p> : null}
          </div>
        </div>
        <div className="vf-bar-actions">
          {undecided ? <button type="button" className="button" disabled={busy} onClick={nextToDecide}>Next to decide</button> : null}
          <button type="button" className="button primary" disabled={busy || undecided > 0} aria-describedby={`vf-${round.id}-left`}
            onClick={() => onSubmit(round.proposals.map(p => ({ proposalId: p.id, action: choices[p.id]! })), [...added])}>{busy ? 'Submitting…' : 'Submit'}</button>
        </div>
      </div>
    </>
  );
}
