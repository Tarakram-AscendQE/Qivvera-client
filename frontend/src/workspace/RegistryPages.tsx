import { useState } from 'react';
import { formatDate } from '../format';
import { text } from '../shell-contract';
import type { ApplicationFilter, Roles, WaitingChange } from './OverviewPage';
import { AppMenu } from './AppMenu';
import { apiUrl } from '../app/api-origin';
import { ActivityRows, ChangeRows, shortRevision, type WorkspaceChange, type WorkspaceSummary } from './rows';
import { changeStage, isMyTurn, waitingOnLabel } from './stage';
import { PullRequestsPanel, PullsNotConnected, RegisteredSourcesPanel, SourceEventsPanel, type SourceServices } from './SourcePanels';
import { Pagination, paginate } from '../shared/pagination/Pagination';

type Application = WorkspaceSummary['applications'][number] & { readonly description?: unknown };

/** Applications per page on the Workspace: two rows of three on desktop. */
export const APPLICATIONS_PER_PAGE = 6;

/** How many waiting changes a card names; the rest are one link away, on the application's page. */
const WAITING_SHOWN = 3;

/** The changes waiting for the signed-in roles in one application: each opens its change page. */
function WaitingNotice({ app, items = [] }: { app: Application; items?: readonly WaitingChange[] | undefined }) {
  if (!items.length) return null;
  const name = text(app.name), more = items.length - WAITING_SHOWN;
  return (
    <div className="app-waiting" role="group" aria-label={`Waiting for you in ${name}`}>
      <p className="app-waiting-count">{items.length} {items.length === 1 ? 'change' : 'changes'} waiting for you</p>
      <ul>{items.slice(0, WAITING_SHOWN).map(({ change, stage, action }) => (
        <li key={change.id}><a className="app-waiting-link" href={`#/changes/${change.id}`} aria-label={`${action}: ${text(change.title)}`}>
          <span className="app-waiting-title">{text(change.title)}</span>
          <span className="app-waiting-next"><span className={`pill tone-${stage.tone}`}>{stage.status}</span><span className="app-waiting-action">{action}</span></span>
        </a></li>
      ))}</ul>
      {more > 0 ? <a className="app-waiting-more" href={`#/applications/${app.id}`}>{more} more on {name}</a> : null}
    </div>
  );
}

/** An application's status from its changes: Not ready if any failed its check, Ready once all passed, else In progress. */
function applicationStatus(changes: readonly WorkspaceChange[]): { readonly label: string; readonly tone: string } {
  if (!changes.length) return { label: 'No changes', tone: 'draft' };
  const tones = changes.map(change => changeStage(change).tone);
  if (tones.includes('not-ready')) return { label: 'Not ready', tone: 'not-ready' };
  if (tones.every(tone => tone === 'ready')) return { label: 'Ready', tone: 'ready' };
  return { label: 'In progress', tone: 'draft' };
}

/** What the Applications section shows under each summary card's filter, said in words for the live region. */
function filterStatus(filter: ApplicationFilter, count: number): string {
  const applications = count === 1 ? 'application' : 'applications';
  if (filter === 'all') return `Showing all ${count} ${applications}, archived included.`;
  if (filter === 'changes') return `Showing ${count} ${applications} with changes.`;
  if (filter === 'archived') return `Showing ${count} archived ${applications}.`;
  return `Showing ${count} ${applications} without a Policy Authority.`;
}

/**
 * The registered applications as cards: a section of the Workspace page (there is no separate Applications page).
 * With no filter it lists the active applications; a summary card's `filter` lists its applications instead.
 * Past six, the list is paged (APPLICATIONS_PER_PAGE); the Workspace remounts this list when the filter changes, so
 * every filter starts on page one.
 * `waiting` holds, by application id, the changes waiting for the signed-in roles; a card without any stays as it is.
 */
export function ApplicationCards({ workspace, roles, waiting, filter = null, onClearFilter }: {
  workspace: WorkspaceSummary; roles: Roles; waiting?: ReadonlyMap<string, readonly WaitingChange[]>;
  filter?: ApplicationFilter | null; onClearFilter?: () => void;
}) {
  const all = workspace.applications as readonly Application[];
  const changesOf = (id: string) => workspace.changes.filter(change => change.applicationId === id);
  const matches: Record<ApplicationFilter, (app: Application) => boolean> = {
    all: () => true,
    changes: app => changesOf(app.id).length > 0,
    archived: app => !!app.archived,
    'no-authority': app => app.policyAuthorities === 0,
  };
  const applications = filter ? all.filter(matches[filter]) : all.filter(app => !app.archived);
  const [page, setPage] = useState(1);
  const shown = paginate(applications, page, APPLICATIONS_PER_PAGE);
  const canManage = roles.author || roles.authority;
  return (
    <section className="apps-row" aria-labelledby="apps-title">
      <div className="section-head"><h2 id="apps-title" className="section-title">Applications</h2>
        <div className="filter-tools"><p className="filter-status" role="status">{filter ? filterStatus(filter, applications.length) : ''}</p>
          {filter && onClearFilter ? <button type="button" className="chip" onClick={onClearFilter}>Clear filter</button> : null}</div></div>
      {applications.length ? <><div className="app-grid">{shown.items.map(app => {
        const status = applicationStatus(changesOf(app.id));
        return (
        <article className={`app-card${app.archived ? ' archived' : ''}`} key={app.id}>
          <div className="card-top"><div className="app-icon" aria-hidden="true">{text(app.name).slice(0, 2).toUpperCase()}</div><div className="card-tools">{app.archived ? <span className="pill tone-draft">Archived</span> : <span className={`pill tone-${status.tone}`}>{status.label}</span>}{canManage ? <AppMenu appId={app.id} appName={text(app.name)} archived={!!app.archived} /> : null}</div></div>
          <h2><a className="app-link" href={`#/applications/${app.id}`}>{text(app.name)}</a></h2>
          <p>{text(app.description || 'No description yet.')}</p>
          <WaitingNotice app={app} items={waiting?.get(app.id)} />
          <div className="app-meta"><span>{changesOf(app.id).length} changes</span><span>{app.archived ? `Archived ${formatDate(app.archivedAt)}` : app.github ? 'GitHub connected' : 'Source not connected'}</span></div>
        </article>
        );
      })}</div>
        <Pagination page={shown.page} total={applications.length} pageSize={APPLICATIONS_PER_PAGE} onPageChange={setPage} label="Application pages" itemLabel="applications" /></>
        : filter ? <section className="panel"><div className="empty"><p>No application matches this filter.</p></div></section>
        : <section className="panel"><div className="empty"><div className="empty-icon">▦</div><h2>{all.length ? 'All applications are archived' : 'Give your first application a home'}</h2><p>{all.length ? 'Open Archived applications above to restore one, or register a new application.' : 'Registering an application does not connect to its source or fetch its code.'}</p><button className="button primary" data-action="new-application" disabled={!roles.author}>Register application</button></div></section>}
    </section>
  );
}

/** Which GitHub features the workspace has switched on (from the workspace summary). */
function capability(workspace: WorkspaceSummary, name: string): boolean {
  return !!(workspace as { capabilities?: Readonly<Record<string, unknown>> }).capabilities?.[name];
}

const repoLink = (repository: unknown) => repository ? <a className="mono" href={`https://github.com/${text(repository)}`} target="_blank" rel="noreferrer">{text(repository)}</a> : <span className="muted">—</span>;

/** The application's GitHub connection (PR assurance): its three repositories and rules, never its token. */
function GitHubPanel({ app, canManage }: { app: Application; canManage: boolean }) {
  const github = app.github;
  if (!github) {
    return (
      <section className="panel" id="app-github"><div className="panel-head"><div><h2>GitHub</h2><p>Not connected. Add the application, verifiers and profiles repositories and a token to assure its pull requests.</p></div>
        {canManage ? <button className="button primary" data-action="connect-github" data-id={app.id}>Connect to GitHub</button> : null}</div>
        <div className="panel-body details"><div><span className="field-label">Repository reference</span><div className="detail-value">{text(app.repositoryUrl || 'Not supplied')}</div></div><div><span className="field-label">Registered</span><div className="detail-value">{formatDate(app.createdAt)}</div></div></div>
      </section>
    );
  }
  const rules = github.rules;
  return (
    <section className="panel" id="app-github"><div className="panel-head"><div><h2>GitHub</h2><p>Access checked with GitHub when saved. Pull requests are imported and evaluated with this application's own token.</p></div>
      <div className="actions">{canManage ? <button className="button" data-action="connect-github" data-id={app.id}>Update GitHub access</button> : null}<a className="button primary" href={`#/pr-assurance/apps/${app.id}`}>Open PR assurance</a></div></div>
      <div className="panel-body details">
        <div><span className="field-label">Application repository</span><div className="detail-value">{repoLink(github.app?.repository)}</div></div>
        <div><span className="field-label">Verifiers repository</span><div className="detail-value">{repoLink(github.tests?.repository)}</div><div className="small muted">Workflow runs on <span className="mono">{text(github.tests?.ref)}</span></div></div>
        <div><span className="field-label">Profiles repository</span><div className="detail-value">{repoLink(github.profiles?.repository)}</div>
          <div className="small muted">{rules ? `${text(rules.policies)} rules · ${text(rules.obligations)} obligations, ${rules.source === 'BUNDLED' ? 'from the snapshot shipped with Qivvera' : 'from the repository\'s rules snapshot'} at ${text(rules.commit).slice(0, 7)}` : 'No rules snapshot found: pull requests can be imported but not evaluated.'}</div></div>
        <div><span className="field-label">GitHub token</span><div className="detail-value">Stored encrypted</div><div className="small muted">Saved {formatDate(github.configuredAt)} by {text(github.configuredBy)}</div></div>
      </div>
    </section>
  );
}

export function ApplicationPage({ app, workspace, roles, sources }: { app: Application; workspace: WorkspaceSummary; roles: Roles; sources: SourceServices }) {
  const intake = capability(workspace, 'githubIntake'), webhooks = capability(workspace, 'githubWebhooks');
  // With the registration flow on, an application only exists once its GitHub access was checked and saved, so there is
  // no separate "connect" step and pull requests are read with that saved access.
  const workflow = capability(workspace, 'obligationWorkflow');
  return (
    <>
      <a className="back" href="#/overview">← Workspace</a><div className="heading"><div><h1>{text(app.name)}</h1><p className="sub">{text(app.description || 'No description supplied.')}</p></div><div className="actions">{roles.author || roles.authority ? <AppMenu appId={app.id} appName={text(app.name)} archived={!!app.archived} /> : null}<button className="button primary" data-action="new-change" data-app={app.id} disabled={!roles.author || !!app.archived} title={app.archived ? 'Restore this application before adding changes' : undefined}>+ New change</button></div></div>
      {app.archived ? <div className="notice warning"><strong>Archived</strong><span>Archived {formatDate(app.archivedAt)} by {text(app.archivedBy)}. It is hidden from lists and cannot get new changes. Its history is kept.</span></div> : null}
      {workflow ? <RegisteredSourcesPanel services={sources} applicationId={app.id} />
        : capability(workspace, 'prAssurance') ? <GitHubPanel app={app} canManage={(roles.author || roles.authority) && !app.archived} />
        : <section className="panel"><div className="panel-body details"><div><span className="field-label">Repository reference</span><div className="detail-value">{text(app.repositoryUrl || 'Not supplied')}</div><div className="small muted">Reference only. Source access has not been verified.</div></div><div><span className="field-label">Registered</span><div className="detail-value">{formatDate(app.createdAt)}</div></div></div></section>}
      {workflow ? <section className="panel" id="app-pulls"><div className="panel-head"><div><h2>Pull requests</h2><p>Open pull requests of the registered development repository, read with the access saved at registration.</p></div>
          <a className="button primary" href={`#/applications/${app.id}/pulls`}>Open pull requests</a></div></section>
        : intake ? <PullRequestsPanel services={sources} applicationId={app.id} canAuthor={roles.author} />
        : <section className="panel" id="app-pulls"><div className="panel-head"><div><h2>Pull requests</h2><p>Open pull requests from the operator-connected repository. Listed for context only.</p></div></div><div className="panel-body" id="app-pulls-body"><PullsNotConnected /></div></section>}
      {webhooks ? <SourceEventsPanel services={sources} applicationId={app.id} canAuthor={roles.author} /> : null}
      <h2 className="section-title">Changes</h2>
      <ChangeTable changes={workspace.changes.filter(change => change.applicationId === app.id)} workspace={workspace} roles={roles} showApplication={false} />
    </>
  );
}

type Filter = 'all' | 'mine' | 'progress' | 'ready' | 'not-ready';

/** Changes as a table: where each one stands (step bar), its status and who acts next. */
function ChangeTable({ changes, workspace, roles, showApplication = true }: { changes: readonly WorkspaceChange[]; workspace: WorkspaceSummary; roles: Roles; showApplication?: boolean }) {
  if (!changes.length) return <section className="panel"><ChangeRows changes={changes} workspace={workspace} canAuthor={roles.author} /></section>;
  const appName = (id: unknown) => text(workspace.applications.find(app => app.id === id)?.name ?? 'Application');
  return (
    <div className="table-box">
      <table className="change-table">
        <thead><tr><th scope="col">Change</th><th scope="col">Stage</th><th scope="col">Status</th><th scope="col">Waiting on</th></tr></thead>
        <tbody>{changes.map(change => {
          const stage = changeStage(change);
          return (
            <tr key={change.id}>
              <td><a className="row-title" href={`#/changes/${change.id}`}>{text(change.title)}</a><span className="muted">{showApplication ? <>{appName(change.applicationId)} · </> : null}Revision <span className="mono">{shortRevision(change.sourceRevision)}</span></span></td>
              <td><span className="stage-bar" aria-hidden="true">{[1, 2, 3, 4].map(n => <span key={n} className={n < stage.step || stage.tone === 'ready' ? 'done' : n === stage.step ? `now tone-${stage.tone}` : ''} />)}</span><span className="stage-text">{stage.detail}</span></td>
              <td><span className={`pill tone-${stage.tone}`}>{stage.status}</span></td>
              <td>{isMyTurn(stage, roles) ? <strong>You</strong> : waitingOnLabel(stage.waitingOn)}</td>
            </tr>
          );
        })}</tbody>
      </table>
    </div>
  );
}

export function ChangesPage({ workspace, roles }: { workspace: WorkspaceSummary; roles: Roles }) {
  const [filter, setFilter] = useState<Filter>('all');
  const staged = workspace.changes.map(change => ({ change, stage: changeStage(change) }));
  const matches: Record<Filter, (s: (typeof staged)[number]) => boolean> = {
    all: () => true, mine: s => isMyTurn(s.stage, roles), ready: s => s.stage.tone === 'ready', 'not-ready': s => s.stage.tone === 'not-ready',
    progress: s => s.stage.tone !== 'ready' && s.stage.tone !== 'not-ready'
  };
  const filters: readonly [Filter, string][] = [['all', 'All'], ['mine', 'Needs my action'], ['progress', 'In progress'], ['ready', 'Ready'], ['not-ready', 'Not ready']];
  return (
    <>
      <div className="heading"><div><h1>Changes</h1><p className="sub">Every change starts unchecked. Its stage shows how far it has got.</p></div><button className="button primary" data-action="new-change" disabled={!(workspace.applications.length && roles.author)}>+ New change</button></div>
      {workspace.changes.length ? <div className="filter-chips" role="group" aria-label="Filter changes">{filters.map(([id, label]) => <button key={id} type="button" className={`chip${filter === id ? ' on' : ''}`} aria-pressed={filter === id} onClick={() => setFilter(id)}>{label} · {staged.filter(matches[id]).length}</button>)}</div> : null}
      {workspace.changes.length && !staged.some(matches[filter]) ? <p className="muted">No changes match this filter.</p>
        : <ChangeTable changes={staged.filter(matches[filter]).map(s => s.change)} workspace={workspace} roles={roles} />}
    </>
  );
}

export function ActivityPage({ workspace }: { workspace: WorkspaceSummary }) {
  return <><div className="heading"><div><h1>Activity</h1><p className="sub">The latest 100 saved actions. These are working records, not certified assurance evidence.</p></div><a className="button" href={apiUrl('/api/export')}>Export records ↓</a></div><section className="panel"><div className="panel-body"><ActivityRows items={workspace.activity} /></div></section></>;
}
