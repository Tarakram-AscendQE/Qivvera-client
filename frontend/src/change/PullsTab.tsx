import { field, list } from '../json';
import { text } from '../shell-contract';
import { PullCard } from '../pr-assurance/TimelinePage';
import { STATUS } from '../registration/PullsPage';
import { headMatchesRevision } from '../pr-assurance/targets';
import { QivveraLoading } from '../shared/QivveraLoader';
import type { PullRow } from '../registration/PullsPage';
import type { ChangeView } from './types';

const STARTS_AGAIN: ReadonlySet<string> = new Set(['NEEDS_EVALUATION', 'EVALUATION_FAILED', 'NEW_COMMITS']);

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

/** The workflow version: the registered repository's open pull requests and where each stands for this change. */
function WorkflowPulls({ view }: { view: ChangeView }) {
  const { change, pulls } = view;
  const applicationId = text(change.applicationId);
  const revision = change.revision.sourceRevision ?? change.sourceRevision;
  const data = pulls.dynamic;
  // Loading and read failures are shown once, in the hero above (ChangeHero).
  let body;
  if (!data) body = null;
  else if (!data.pulls.length) body = <div className="panel"><div className="empty"><h3>No open pull requests</h3><p>There are no open pull requests on <span className="mono">{data.repository}</span> right now.</p></div></div>;
  else body = (
    <div className="change-pulls" aria-label="Open pull requests">
      {data.pulls.map(row => {
        const { label, tone, href, linked } = pullFor(row, change);
        return (
          <article className={`pr-card${linked ? ' is-linked' : ''}`} data-pull={row.number} key={row.number}>
            <h3><span>#{row.number}</span> {row.title}</h3>
            <p className="pr-flow-status"><span className={tone}>{label}</span></p>
            <p className="small muted">{row.author} · <span className="mono">{row.headRef}</span> · <span className="mono">{row.headSha.slice(0, 7)}</span>
              {headMatchesRevision(row.headSha, revision) ? <> · <strong>This revision's commit</strong></> : null}</p>
            <div className="actions"><a className="button" href={href}>Open</a></div>
          </article>
        );
      })}
    </div>
  );

  return (
    <section className="pulls-row" aria-labelledby="change-pulls-title">
      <div className="pulls-head">
        <div><h2 id="change-pulls-title" className="section-title">Pull requests</h2>
          <p className="small muted">{data ? <>Open on <span className="mono">{data.repository}</span>. </> : null}Open one to run its evaluation for this change.</p></div>
        <div className="actions">
          <a className="button" href={`#/applications/${applicationId}/pulls/for/${change.id}`}>Evaluate a pull request</a>
          <button type="button" className="button" data-action="show-pulls" disabled={pulls.loading}>{pulls.loading ? 'Refreshing…' : 'Refresh'}</button>
        </div>
      </div>
      {body}
    </section>
  );
}
