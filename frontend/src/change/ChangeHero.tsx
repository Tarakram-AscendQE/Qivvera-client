import type { PullRow } from '../registration/PullsPage';
import { pullFor } from './PullsTab';
import type { ChangeView } from './types';

/** Where the pull request is on its way from "opened" to "requirements frozen". */
type Stop = 'done' | 'now' | 'todo' | 'bad';
const STOPS = ['Evaluate', 'Review requirements', 'Frozen'] as const;

function railFor(row: PullRow, other: boolean): readonly Stop[] {
  if (other) return ['todo', 'todo', 'todo'];
  switch (row.status) {
    case 'IN_PROGRESS': return ['now', 'todo', 'todo'];
    case 'AWAITING_REVIEW': return ['done', 'now', 'todo'];
    case 'OBLIGATIONS_FROZEN': return ['done', 'done', 'done'];
    case 'EVALUATION_FAILED': return ['bad', 'todo', 'todo'];
    case 'NEW_COMMITS': return ['done', 'todo', 'todo'];
    default: return ['now', 'todo', 'todo'];
  }
}

const STOP_WORD: Readonly<Record<Stop, string>> = { done: 'done', now: 'in progress', todo: 'not started', bad: 'failed' };

function Rail({ stops }: { stops: readonly Stop[] }) {
  return (
    <ol className="cp-rail" aria-label="Pull request progress">
      {STOPS.map((name, index) => (
        <li key={name} className={`cp-stop cp-${stops[index]}`} data-i={index}>
          <span className="cp-stop-dot" aria-hidden="true">{stops[index] === 'done' ? <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 8.5l3 3 6-7" /></svg> : stops[index] === 'bad' ? '!' : index + 1}</span>
          <span className="cp-stop-name">{name}<span className="sr-only"> — {STOP_WORD[stops[index]!]}</span></span>
        </li>
      ))}
    </ol>
  );
}

const STATE_WORD: ReadonlyArray<readonly [string, string, string]> = [['ACCEPTED', 'accepted', 'ok'], ['REJECTED', 'rejected', 'no'], ['IN_REVIEW', 'awaiting a decision', 'wait'], ['CLARIFICATION_REQUIRED', 'sent back with a question', 'ask'], ['DRAFT', 'not yet submitted', 'draft']];

/**
 * The requirements this pull request's evaluation produced and how many have been decided. "Reviewed" means a recorded
 * accept or reject; a requirement waiting for a decision or sent back is not reviewed. Counts only, no readiness claim.
 */
function ReviewTally({ counts, evaluationId, frozen }: { counts: Readonly<Record<string, number>>; evaluationId: string; frozen: boolean }) {
  const total = STATE_WORD.reduce((sum, [state]) => sum + (counts[state] ?? 0), 0);
  const reviewed = (counts['ACCEPTED'] ?? 0) + (counts['REJECTED'] ?? 0);
  if (!total) return <div className="cp-tally"><p className="cp-tally-line"><strong>No requirements were generated</strong> for this pull request.</p></div>;
  return (
    <div className="cp-tally" aria-label="Review progress of the generated requirements">
      <p className="cp-tally-line"><strong>{reviewed} of {total}</strong> generated {total === 1 ? 'requirement' : 'requirements'} reviewed{frozen ? ' · frozen' : reviewed < total ? ` · ${total - reviewed} still to decide` : ' · ready to freeze'}</p>
      <div className="cp-bar" aria-hidden="true">{STATE_WORD.flatMap(([state, , tone]) => Array.from({ length: counts[state] ?? 0 }, (_, n) => <span key={`${state}${n}`} className={`cp-seg cp-seg-${tone}`} />))}</div>
      <ul className="cp-legend">{STATE_WORD.filter(([state]) => counts[state]).map(([state, word, tone]) => <li key={state}><span className={`cp-key cp-seg-${tone}`} aria-hidden="true" />{counts[state]} {word}</li>)}</ul>
      <a className="button" href={`#/evaluations/${encodeURIComponent(evaluationId)}/review`}>{frozen ? 'See the requirements' : 'Review requirements'}</a>
    </div>
  );
}

function LinkedPull({ row, view, index }: { row: PullRow; view: ChangeView; index: number }) {
  const { label, tone, href, evaluated, ownCommit, other } = pullFor(row, view.change);
  const counts = evaluated && row.evaluationId ? view.pulls.reviews?.[row.evaluationId] : undefined;
  const frozen = row.status === 'OBLIGATIONS_FROZEN';
  return (
    <article className="cp-pr" data-pull={row.number} data-i={index} aria-label={`Pull request ${row.number}`}>
      <div className="cp-pr-top">
        <span className="cp-pr-num">#{row.number}</span>
        <span className={`${tone} cp-pr-status`}>{label}</span>
        {ownCommit ? <span className="cp-chip">This revision's commit</span> : null}
      </div>
      <h3 className="cp-pr-title">{row.title}</h3>
      <p className="cp-pr-meta"><span>{row.author}</span><span className="mono">{row.headRef}</span><span className="mono">{row.headSha.slice(0, 7)}</span></p>
      <Rail stops={railFor(row, other)} />
      {counts ? <ReviewTally counts={counts} evaluationId={row.evaluationId!} frozen={frozen} /> : null}
      <div className="cp-pr-actions"><a className="button primary" href={href}>{evaluated ? 'Open evaluation' : 'Open pull request'}</a></div>
    </article>
  );
}

const PrIcon = () => (
  <svg className="cp-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="6" cy="6" r="2.2" /><circle cx="6" cy="18" r="2.2" /><circle cx="18" cy="18" r="2.2" /><path d="M6 8.2v7.6M18 15.8V10a3 3 0 0 0-3-3h-3.5" /><path d="M13.5 4.5 11 7l2.5 2.5" />
  </svg>
);

/**
 * The page is about pull requests, so they come first: the pull request(s) tied to this change, with where each one
 * stands, or a prompt to choose one. Only shown with the obligation workflow on (the pull requests are read live from
 * the registered repository). A status is the flow's record for the exact head commit, not a readiness claim.
 */
export function ChangeHero({ view }: { view: ChangeView }) {
  const { change, pulls } = view;
  const data = pulls.dynamic;
  let body;
  if (pulls.loading && !data) {
    body = <div className="cp-skeleton" role="status"><span className="sr-only">Loading pull requests…</span><span /><span /><span /></div>;
  } else if (pulls.dynamicError) {
    body = <div className="cp-empty"><p><strong>Pull requests could not be read.</strong> {pulls.dynamicError}</p><button type="button" className="button" data-action="show-pulls">Try again</button></div>;
  } else if (!data) {
    body = null;
  } else {
    const linked = data.pulls.filter(row => pullFor(row, change).linked);
    if (linked.length) {
      body = <div className="cp-pr-list">{linked.map((row, index) => <LinkedPull key={row.number} row={row} view={view} index={index} />)}</div>;
    } else if (!data.pulls.length) {
      body = <div className="cp-empty"><p><strong>No open pull requests.</strong> There are none on <span className="mono">{data.repository}</span> right now.</p></div>;
    } else {
      const count = data.pulls.length;
      // The choice is made in the Pull requests view below the hero (PullsTab): point to it, or open it.
      body = view.tab === 'pulls' ? (
        <div className="cp-empty"><p><strong>No pull request is tied to this change yet.</strong> Choose it from the open pull requests below.</p></div>
      ) : (
        <div className="cp-empty">
          <p><strong>No pull request is tied to this change yet.</strong> {count} {count === 1 ? 'pull request is' : 'pull requests are'} open on <span className="mono">{data.repository}</span>. Choose the one that implements this change and run its evaluation.</p>
          <button type="button" className="button primary" data-action="show-pulls">Choose a pull request</button>
        </div>
      );
    }
  }
  return (
    <section className="cp-hero" aria-labelledby="cp-hero-title">
      <div className="cp-hero-head">
        <PrIcon />
        <div>
          <h2 id="cp-hero-title">Pull request for this change</h2>
          <p>{data ? <>Read live from <span className="mono">{data.repository}</span>. </> : null}Its evaluation produces the requirements you review below.</p>
        </div>
      </div>
      {body}
    </section>
  );
}
