import { field, list } from '../json';
import { text } from '../shell-contract';
import { PullCard } from '../pr-assurance/TimelinePage';
import { STATUS } from '../registration/PullsPage';
import { headMatchesRevision } from '../pr-assurance/targets';
import { QivveraLoading } from '../shared/QivveraLoader';
import type { PullRow, PullsData, StoppedEvaluation } from '../registration/PullsPage';
import type { ChangeView } from './types';

const STARTS_AGAIN: ReadonlySet<string> = new Set(['NEEDS_EVALUATION', 'EVALUATION_FAILED', 'NEW_COMMITS']);
/** Statuses that leave a pull request free for another change: never evaluated, or its evaluation stopped. */
const FREE: ReadonlySet<string> = new Set(['NEEDS_EVALUATION', 'EVALUATION_FAILED']);

/**
 * One open pull request as it stands for this change: its status pill, where "Open" goes, and whether it belongs to
 * this change (evaluated for it, or its head is this revision's declared commit).
 */
export function pullFor(row: PullRow, change: ChangeView['change']) {
  const revision = change.revision.sourceRevision ?? change.sourceRevision;
  // Evaluated or frozen for another change is not progress for this one.
  const other = !!row.changeId && row.changeId !== change.id;
  const [label, tone] = other ? ['Needs evaluation for this change', 'pill'] : STATUS[row.status];
  // An evaluation for this change opens directly; one that still needs an evaluation (none yet, failed, or new
  // commits) opens its pull request page, where an Author starts it.
  const evaluated = !!row.evaluationId && row.changeId === change.id && !STARTS_AGAIN.has(row.status);
  const href = evaluated ? `#/evaluations/${row.evaluationId}` : `#/changes/${change.id}/pulls/${row.number}`;
  const ownCommit = headMatchesRevision(row.headSha, revision);
  return { label, tone, href, evaluated, ownCommit, other, linked: row.changeId === change.id || ownCommit };
}

/** Whether this pull request can be chosen for the change: not already its own, and not in use by another change. */
export function isFreeFor(row: PullRow, change: ChangeView['change']): boolean {
  const info = pullFor(row, change);
  return !info.linked && !(info.other && !FREE.has(row.status));
}

/**
 * This change's evaluation of this pull request stopped (cancelled, failed or interrupted) at the pull request's current
 * commit and may be restarted at once with the consent it recorded: only when the signed-in Author gave that consent, for
 * the model the application uses now, and the stopped evaluation published no requirements (a restart publishes a new
 * set on the same revision, so one that already did would leave two). Otherwise the pull request page asks again.
 */
export function restartFor(row: PullRow, change: ChangeView['change'], data: PullsData): StoppedEvaluation | null {
  const stopped = row.stopped;
  if (!stopped || stopped.changeId !== change.id || row.changeId !== change.id || change.archived || !FREE.has(row.status)) return null;
  if (stopped.published || !stopped.consentedByMe || !data.llmModel || stopped.llmModel !== data.llmModel || !data.myRoles.includes('AUTHOR')) return null;
  return stopped;
}

/**
 * The change's pull requests, inline on the change page.
 *
 * With the obligation workflow on, the list is the open pull requests of the development repository saved at
 * registration, read with that saved access, each with its evaluation status for this change. There is no separate
 * "connect" step: an application only exists once its GitHub access was checked.
 *
 * Without it (PR assurance only), the list is the pull requests imported for the application. Imported pull requests
 * are not linked to a change in the records, so the one whose head is this revision's declared commit is marked
 * rather than the list filtered.
 */
export function PullsTab({ view }: { view: ChangeView }) {
  if (view.workspace.capabilities['obligationWorkflow']) return <WorkflowPulls view={view} />;
  const { change, pulls } = view;
  const applicationId = text(change.applicationId);
  const scenario = pulls.scenario;
  const repository = text(field(scenario, 'repository'));
  const connection = field(scenario, 'connection');
  const canImport = field(scenario, 'canEvaluate') === true && !!connection && field(scenario, 'credentialsReady') === true;
  const entries = list(field(scenario, 'pulls'));
  const revision = change.revision.sourceRevision ?? change.sourceRevision;
  const matched = entries.filter(entry => headMatchesRevision(field(field(entry, 'pull'), 'headSha'), revision)).length;

  let body;
  if (pulls.loading && !scenario) body = <div className="panel"><div className="panel-body"><QivveraLoading text="Loading pull requests…" size={32} /></div></div>;
  else if (pulls.error) body = <div className="notice warning"><strong>Pull requests could not be read.</strong><span>{pulls.error}</span></div>;
  else if (!scenario) body = null;
  else if (!connection) body = <div className="notice warning"><strong>This application is not connected to GitHub.</strong> <a href={`#/applications/${applicationId}`}>Add its repositories and token</a> before importing pull requests.</div>;
  else if (!entries.length) body = <div className="panel"><div className="empty"><h3>No pull requests imported yet</h3><p>{canImport ? 'Import the open pull requests of this application from GitHub, then they are listed here.' : 'An Author or a Policy Authority can import them from PR assurance.'}</p><a className="button" href={`#/pr-assurance/apps/${applicationId}`}>Import from GitHub</a></div></div>;
  else body = (
    <div className="change-pulls" aria-label="Pull requests of this application">
      {entries.map(entry => {
        const number = Number(field(entry, 'number'));
        return <PullCard key={number} entry={entry} applicationId={applicationId} canImport={canImport} importing={pulls.importing === number}
          error={pulls.errors[number] ?? ''} importAction="change-import-pull"
          note={headMatchesRevision(field(field(entry, 'pull'), 'headSha'), revision) ? "This revision's commit" : undefined} />;
      })}
    </div>
  );

  return (
    <section className="pulls-row" aria-labelledby="change-pulls-title">
      <div className="pulls-head">
        <div><h2 id="change-pulls-title" className="section-title">Pull requests</h2>
          <p className="small muted">{repository ? <>Imported from <span className="mono">{repository}</span>. </> : null}Each shows its latest evaluation.{entries.length && !matched ? " None has this revision's declared commit as its head." : ''}</p></div>
        <div className="actions">
          <button type="button" className="button" data-action="show-pulls" disabled={pulls.loading}>{pulls.loading ? 'Refreshing…' : 'Refresh'}</button>
        </div>
      </div>
      {body}
    </section>
  );
}


const PullGlyph = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="6" cy="6" r="2.2" /><circle cx="6" cy="18" r="2.2" /><circle cx="18" cy="18" r="2.2" /><path d="M6 8.2v7.6M18 15.8V10a3 3 0 0 0-3-3h-3.5" /><path d="M13.5 4.5 11 7l2.5 2.5" />
  </svg>
);

type Pick = { readonly row: PullRow; readonly info: ReturnType<typeof pullFor>; readonly holder: string | null };

/**
 * The workflow version, and the place a change's one pull request is chosen: the registered repository's open pull
 * requests as one list. The change's own pull request comes first; then the free ones, each with Select (an Author of
 * the application only), which keeps this page: the hero above shows the choice with its consent and Start evaluation; then, quieter,
 * the ones another change is using (its latest evaluation not abandoned), never selectable. Once the change has its
 * pull request no other one can be selected: the server keeps a change to one pull request (CHANGE_HAS_OTHER_PULL).
 */
function WorkflowPulls({ view }: { view: ChangeView }) {
  const { change, pulls } = view;
  const revision = change.revision.sourceRevision ?? change.sourceRevision;
  const data = pulls.dynamic;
  const author = !!data?.myRoles.includes('AUTHOR');
  const picks: Pick[] = (data?.pulls ?? []).map(row => {
    const info = pullFor(row, change);
    const inUse = info.other && !FREE.has(row.status);
    const holder = inUse ? data?.changes.find(other => other.id === row.changeId)?.title ?? 'Another change' : null;
    return { row, info, holder };
  });
  const mine = picks.filter(pick => pick.info.linked);
  const free = picks.filter(pick => !pick.info.linked && !pick.holder);
  const used = picks.filter(pick => !pick.info.linked && pick.holder);
  const choosing = !mine.length;
  // The pull request chosen above, if it can still be chosen.
  const chosen = choosing && free.some(pick => pick.row.number === view.selectedPull) ? view.selectedPull : null;

  const item = ({ row, info, holder }: Pick) => {
    const kind = info.linked ? 'is-mine' : holder ? 'is-used' : chosen === row.number ? 'is-free is-chosen' : 'is-free';
    let action = null;
    if (info.linked) action = <a className="button primary" href={info.href} aria-label={`${info.evaluated ? 'Open evaluation of' : 'Open'} pull request #${row.number}`}>{info.evaluated ? 'Open evaluation' : 'Open'}</a>;
    else if (holder) action = row.evaluationId ? <a className="button" href={`#/evaluations/${row.evaluationId}`} aria-label={`View the evaluation of pull request #${row.number}`}>View</a> : null;
    // Select keeps this page: the hero above shows the choice with its consent and Start evaluation (ChangeHero).
    else if (choosing && author) action = <button type="button" className={`button${chosen === row.number ? ' on' : ' primary'}`} data-action="select-pull" data-number={row.number}
      aria-pressed={chosen === row.number} aria-label={`Select pull request #${row.number}`}>{chosen === row.number ? 'Selected' : 'Select'}</button>;
    return (
      <li className={`pick-row ${kind}`} data-pull={row.number} key={row.number}>
        <span className="pick-mark"><PullGlyph /></span>
        <div className="pick-main">
          <p className="pick-name"><span className="pick-num">#{row.number}</span> {row.title}</p>
          <p className="pick-meta"><span>{row.author}</span><span className="mono">{row.headRef}</span><span className="mono">{row.headSha.slice(0, 7)}</span>
            {headMatchesRevision(row.headSha, revision) ? <strong>This revision's commit</strong> : null}</p>
        </div>
        <div className="pick-state">
          {holder
            ? <><span className="pill tone-draft">Used by another change</span><span className="pick-holder">{holder} · {STATUS[row.status][0].toLowerCase()}</span></>
            : info.linked ? <><span className={info.tone}>{info.label}</span><span className="pick-holder">This change's pull request</span></>
            // Free: whatever happened to it elsewhere was abandoned, so for this change it simply has no evaluation yet.
            : <span className="pill">Needs evaluation</span>}
        </div>
        <div className="pick-action">{action}</div>
      </li>
    );
  };

  // Loading and read failures are shown once, in the hero above (ChangeHero).
  let body = null;
  if (data && !data.pulls.length) body = <div className="panel"><div className="empty"><h3>No open pull requests</h3><p>There are no open pull requests on <span className="mono">{data.repository}</span> right now.</p></div></div>;
  else if (data) body = (
    <>
      {!choosing ? <div className="notice"><strong>This change already uses pull request #{mine[0]!.row.number}.</strong><span>A change takes one pull request, so no other one can be selected for it.</span></div> : null}
      {choosing && !author ? <p className="small muted pick-note">Only an Author of this application can choose the pull request for a change.</p> : null}
      {mine.length || free.length ? <ul className="pick-list" aria-label={choosing ? 'Pull requests you can choose' : 'Open pull requests'}>{[...mine, ...free].map(item)}</ul> : null}
      {used.length ? <>
        <h3 className="pick-group">In use by other changes</h3>
        <ul className="pick-list" aria-label="Pull requests other changes are using">{used.map(item)}</ul>
      </> : null}
    </>
  );

  return (
    <section className="pulls-row pick" aria-labelledby="change-pulls-title">
      <div className="pulls-head">
        <div>
          <h2 id="change-pulls-title" className="pick-heading">{choosing ? 'Choose the pull request for this change' : 'Open pull requests'}</h2>
          <p className="small muted">{data ? <>Open on <span className="mono">{data.repository}</span>. </> : null}{choosing ? 'A change takes one pull request: select the one that implements it, then start its evaluation there.' : 'Status is for each pull request\'s current head commit.'}</p>
          {choosing && data?.pulls.length ? <p className="pick-count">{free.length} available · {used.length} used by {used.length === 1 ? 'another change' : 'other changes'}</p> : null}
        </div>
        <div className="actions">
          <button type="button" className="button" data-action="show-pulls" disabled={pulls.loading}>{pulls.loading ? 'Refreshing…' : 'Refresh'}</button>
        </div>
      </div>
      {body}
    </section>
  );
}
