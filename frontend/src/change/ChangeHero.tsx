import type { PullRow, PullsData, StoppedEvaluation } from '../registration/PullsPage';
import { EvaluatePanel, useStartEvaluation } from '../registration/ChangePullPage';
import { NewChangeForPull } from '../registration/NewChangeForPull';
import { text, type Api } from '../shell-contract';
import { isFreeFor, pullFor, restartFor } from './PullsTab';
import type { ChangeView } from './types';

/** Where the pull request is on its way from "opened" to "requirements frozen". */
type Stop = 'done' | 'now' | 'todo' | 'bad';
const STOPS = ['Evaluate', 'Review obligations', 'Frozen'] as const;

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

/**
 * Where each step opens, once it has been reached: the evaluation (also while it runs, or after it failed), its review, and
 * the frozen set. A step not reached yet, a pull request tied to another change, or a frozen set whose id the list did not
 * give links nowhere.
 */
function stepLinks(row: PullRow, other: boolean, stops: readonly Stop[]): readonly (string | null)[] {
  if (other || !row.evaluationId) return [null, null, null];
  const evaluation = `#/evaluations/${encodeURIComponent(row.evaluationId)}`;
  return [
    stops[0] === 'todo' ? null : evaluation,
    stops[1] === 'done' || stops[1] === 'now' ? `${evaluation}/review` : null,
    stops[2] === 'done' && row.frozenSetId ? `#/frozen-sets/${encodeURIComponent(row.frozenSetId)}` : null,
  ];
}

function Rail({ stops, links }: { stops: readonly Stop[]; links: readonly (string | null)[] }) {
  return (
    <ol className="cp-rail" aria-label="Pull request progress">
      {STOPS.map((name, index) => {
        const stop = stops[index]!, href = links[index];
        const content = (
          <>
            <span className="cp-stop-dot" aria-hidden="true">{stop === 'done' ? <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 8.5l3 3 6-7" /></svg> : stop === 'bad' ? '!' : index + 1}</span>
            <span className="cp-stop-name">{name}<span className="sr-only"> — {STOP_WORD[stop]}</span></span>
          </>
        );
        return <li key={name} className={`cp-stop cp-${stop}`} data-i={index}>{href ? <a className="cp-stop-link" href={href}>{content}</a> : content}</li>;
      })}
    </ol>
  );
}

const STATE_WORD: ReadonlyArray<readonly [string, string, string]> = [['ACCEPTED', 'accepted', 'ok'], ['REJECTED', 'rejected', 'no'], ['IN_REVIEW', 'awaiting a decision', 'wait'], ['CLARIFICATION_REQUIRED', 'sent back with a question', 'ask'], ['DRAFT', 'not yet submitted', 'draft']];

/**
 * The requirements this pull request's evaluation produced and how many have been decided. "Reviewed" means a recorded
 * accept or reject; a requirement waiting for a decision or sent back is not reviewed. Counts only, no readiness claim,
 * and no link: the review is reached from the progress steps above and from Open evaluation.
 */
function ReviewTally({ counts, frozen }: { counts: Readonly<Record<string, number>>; frozen: boolean }) {
  const total = STATE_WORD.reduce((sum, [state]) => sum + (counts[state] ?? 0), 0);
  const reviewed = (counts['ACCEPTED'] ?? 0) + (counts['REJECTED'] ?? 0);
  if (!total) return <div className="cp-tally"><p className="cp-tally-line"><strong>No requirements were generated</strong> for this pull request.</p></div>;
  return (
    <div className="cp-tally" aria-label="Review progress of the generated requirements">
      <p className="cp-tally-line"><strong>{reviewed} of {total}</strong> generated {total === 1 ? 'requirement' : 'requirements'} reviewed{frozen ? ' · frozen' : reviewed < total ? ` · ${total - reviewed} still to decide` : ' · ready to freeze'}</p>
      <div className="cp-bar" aria-hidden="true">{STATE_WORD.flatMap(([state, , tone]) => Array.from({ length: counts[state] ?? 0 }, (_, n) => <span key={`${state}${n}`} className={`cp-seg cp-seg-${tone}`} />))}</div>
      <ul className="cp-legend">{STATE_WORD.filter(([state]) => counts[state]).map(([state, word, tone]) => <li key={state}><span className={`cp-key cp-seg-${tone}`} aria-hidden="true" />{counts[state]} {word}</li>)}</ul>
    </div>
  );
}

const STOPPED_WORD: Readonly<Record<StoppedEvaluation['status'], string>> = { CANCELLED: 'cancelled', FAILED: 'failed', INTERRUPTED: 'interrupted' };

/**
 * Restart evaluation: the existing evaluation request (useStartEvaluation) for the same pull request at the same commit,
 * reusing the consent this Author recorded for this model (restartFor decides that), then the new evaluation opens.
 * The server checks everything again: head commit, role, one pull request per change, latest revision.
 */
function RestartEvaluation({ api, view, row, stopped, llmModel }: { api: Api; view: ChangeView; row: PullRow; stopped: StoppedEvaluation; llmModel: string }) {
  const { start, busy, error, conflict } = useStartEvaluation(api, view.change.id, row, id => { location.hash = `#/evaluations/${id}`; });
  return (
    <div className="cp-restart">
      <p className="cp-restart-note">Restarts at commit <span className="mono">{row.headSha.slice(0, 7)}</span> with the AI-processing consent you gave for <strong>{llmModel}</strong>.</p>
      <div className="form-error" role="alert">{error}</div>
      {conflict ? <NewChangeForPull api={api} applicationId={text(view.change.applicationId)} pull={row} onCreated={id => { location.hash = `#/changes/${id}/pulls/${row.number}`; }} /> : null}
      <div className="cp-pr-actions">
        <button type="button" className="button primary" onClick={() => void start()} disabled={busy}>{busy ? 'Restarting…' : 'Restart evaluation'}</button>
        <a className="button" href={`#/evaluations/${encodeURIComponent(stopped.evaluationId)}`}>View the {STOPPED_WORD[stopped.status]} evaluation</a>
      </div>
    </div>
  );
}

function LinkedPull({ api, data, row, view, index }: { api: Api; data: PullsData; row: PullRow; view: ChangeView; index: number }) {
  const info = pullFor(row, view.change);
  const { href, evaluated, ownCommit, other } = info;
  const stopped = restartFor(row, view.change, data);
  // "Needs evaluation" would hide that this change's evaluation was started and then cancelled.
  const [label, tone] = row.stopped?.status === 'CANCELLED' && row.stopped.changeId === view.change.id && !other ? ['Evaluation cancelled', 'pill tone-not-ready'] : [info.label, info.tone];
  const counts = evaluated && row.evaluationId ? view.pulls.reviews?.[row.evaluationId] : undefined;
  const frozen = row.status === 'OBLIGATIONS_FROZEN';
  const stops = railFor(row, other);
  const restart = stopped && data.llmModel ? <RestartEvaluation api={api} view={view} row={row} stopped={stopped} llmModel={data.llmModel} /> : null;
  return (
    <article className="cp-pr" data-pull={row.number} data-i={index} aria-label={`Pull request ${row.number}`}>
      <div className="cp-pr-top">
        <span className="cp-pr-num">#{row.number}</span>
        <span className={`${tone} cp-pr-status`}>{label}</span>
        {ownCommit ? <span className="cp-chip">This revision's commit</span> : null}
      </div>
      {/* The way in sits on the title's row, at its end; a restart keeps its own block below, with its note. */}
      <div className="cp-pr-head">
        <h3 className="cp-pr-title">{row.title}</h3>
        {restart ? null : <div className="cp-pr-actions"><a className="button primary" href={href}>{evaluated ? 'Open evaluation' : 'Open pull request'}</a></div>}
      </div>
      <p className="cp-pr-meta"><span>{row.author}</span><span className="mono">{row.headRef}</span><span className="mono">{row.headSha.slice(0, 7)}</span></p>
      <Rail stops={stops} links={stepLinks(row, other, stops)} />
      {counts ? <ReviewTally counts={counts} frozen={frozen} /> : null}
      {restart}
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
export function ChangeHero({ view, api }: { view: ChangeView; api: Api }) {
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
      body = <div className="cp-pr-list">{linked.map((row, index) => <LinkedPull key={row.number} api={api} data={data} row={row} view={view} index={index} />)}</div>;
    } else if (!data.pulls.length) {
      body = <div className="cp-empty"><p><strong>No open pull requests.</strong> There are none on <span className="mono">{data.repository}</span> right now.</p></div>;
    } else {
      const count = data.pulls.length;
      // Chosen in the list below (Select) and still free for this change: shown here with the existing consent and
      // Start evaluation (EvaluatePanel, the same request and checks as the pull request page). Keyed by number, so
      // choosing another pull request starts with the consent unticked and a new request key.
      const chosen = view.selectedPull === null ? undefined : data.pulls.find(row => row.number === view.selectedPull && isFreeFor(row, change));
      if (chosen) body = (
        <div className="cp-chosen">
          <article className="cp-pr" data-pull={chosen.number} aria-label={`Pull request ${chosen.number}`}>
            <div className="cp-pr-top">
              <span className="cp-pr-num">#{chosen.number}</span>
              <span className="pill tone-active cp-pr-status">Selected for this change</span>
            </div>
            <h3 className="cp-pr-title">{chosen.title}</h3>
            <p className="cp-pr-meta"><span>{chosen.author}</span><span className="mono">{chosen.headRef}</span><span className="mono">{chosen.headSha.slice(0, 7)}</span></p>
            <div className="cp-pr-actions">
              <a className="button" href={`https://github.com/${data.repository}/pull/${chosen.number}`} target="_blank" rel="noreferrer noopener">Open on GitHub</a>
              <button type="button" className="button" data-action="clear-pull">Choose another pull request</button>
            </div>
          </article>
          {data.myRoles.includes('AUTHOR')
            ? <EvaluatePanel key={chosen.number} api={api} change={{ id: change.id, title: text(change.title), applicationId: text(change.applicationId) }} pull={chosen}
                llmModel={data.llmModel} again={false} onEvaluating={id => { location.hash = `#/evaluations/${id}`; }} />
            : <div className="notice"><strong>An Author starts the evaluation.</strong><span>Only an Author of this application can evaluate a pull request.</span></div>}
        </div>
      );
      else body = view.tab === 'pulls' ? (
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
