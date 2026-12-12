import { field, list } from '../json';
import { text } from '../shell-contract';
import { PullCard } from '../pr-assurance/TimelinePage';
import { STATUS } from '../registration/PullsPage';
import { headMatchesRevision } from '../pr-assurance/targets';
import { QivveraLoading } from '../shared/QivveraLoader';
import type { ChangeView } from './types';

const STARTS_AGAIN: ReadonlySet<string> = new Set(['NEEDS_EVALUATION', 'EVALUATION_FAILED', 'NEW_COMMITS']);

/**
 * The change's pull requests, inline on the change page: the pull requests imported for its application
 * (PR assurance), each with its latest result. Imported pull requests are not linked to a change in the
 * records, so the one whose head is this revision's declared commit is marked rather than the list filtered.
 */
export function PullsTab({ view }: { view: ChangeView }) {
  const { change, workspace, pulls } = view;
  const applicationId = text(change.applicationId);
  const scenario = pulls.scenario;
  const repository = text(field(scenario, 'repository'));
  const connection = field(scenario, 'connection');
  const canImport = field(scenario, 'canEvaluate') === true && !!connection && field(scenario, 'credentialsReady') === true;
  const entries = list(field(scenario, 'pulls'));
  const revision = change.revision.sourceRevision ?? change.sourceRevision;
  // With the obligation workflow on, Open starts the dynamic flow and each card shows that flow's status for this change.
  const dynamicFlow = !!workspace.capabilities['obligationWorkflow'];
  const flowStatus = (number: number) => {
    if (!dynamicFlow || !pulls.dynamic) return undefined;
    const row = pulls.dynamic.pulls.find(pull => pull.number === number);
    if (!row) return <p className="pr-flow-status"><span className="pill">Not open on GitHub</span></p>;
    const [label, tone] = row.changeId && row.changeId !== change.id ? ['Needs evaluation for this change', 'pill'] : STATUS[row.status];
    return <p className="pr-flow-status"><span className={tone}>{label}</span></p>;
  };
  // A pull request with an evaluation for this change opens that evaluation directly; one that still needs an
  // evaluation (none yet, failed, or new commits) opens its PR page, where an Author starts it.
  const openHref = (number: number) => {
    if (!dynamicFlow) return undefined;
    const row = pulls.dynamic?.pulls.find(pull => pull.number === number);
    const evaluated = row?.evaluationId && row.changeId === change.id && !STARTS_AGAIN.has(row.status);
    return evaluated ? `#/evaluations/${row.evaluationId}` : `#/changes/${change.id}/pulls/${number}`;
  };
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
          error={pulls.errors[number] ?? ''} importAction="change-import-pull" status={flowStatus(number)}
          openHref={openHref(number)} note={headMatchesRevision(field(field(entry, 'pull'), 'headSha'), revision) ? "This revision's commit" : undefined} />;
      })}
    </div>
  );

  return (
    <section className="pulls-row" aria-labelledby="change-pulls-title">
      <div className="pulls-head">
        <div><h2 id="change-pulls-title" className="section-title">Pull requests</h2>
          <p className="small muted">{repository ? <>Imported from <span className="mono">{repository}</span>. </> : null}{dynamicFlow ? 'Open one to run its evaluation for this change.' : 'Each shows its latest evaluation.'}{entries.length && !matched ? " None has this revision's declared commit as its head." : ''}</p></div>
        <div className="actions">
          {workspace.capabilities['obligationWorkflow'] ? <a className="button" href={`#/applications/${applicationId}/pulls`}>Evaluate a pull request</a> : null}
          <button type="button" className="button" data-action="show-pulls" disabled={pulls.loading}>{pulls.loading ? 'Refreshing…' : 'Refresh'}</button>
        </div>
      </div>
      {dynamicFlow && pulls.dynamicError ? <div className="notice warning"><strong>Evaluation status could not be read.</strong><span>{pulls.dynamicError}</span></div> : null}
      {body}
    </section>
  );
}
