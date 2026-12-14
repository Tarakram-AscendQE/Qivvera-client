import { useState } from 'react';
import { formatDate } from '../format';
import { text } from '../shell-contract';
import type { ApplicationFilter, Roles } from './OverviewPage';
import { AppMenu } from './AppMenu';
import { apiUrl } from '../app/api-origin';
import { ActivityRows, ChangeRows, type WorkspaceChange, type WorkspaceSummary } from './rows';
import { CHANGE_FILTERS, changeStage, matchesFilter, type ChangeFilter } from './stage';
import { PullRequestsPanel, PullsNotConnected, RegisteredSourcesPanel, SourceEventsPanel, type SourceServices } from './SourcePanels';
import { ApplicationChanges, ChangeGroup, DeletedChanges, stageChanges } from './ApplicationChanges';
import { Pagination, paginate } from '../shared/pagination/Pagination';

type Application = WorkspaceSummary['applications'][number] & { readonly description?: unknown };

/** Applications per page on the Workspace: two rows of three on desktop. */
export const APPLICATIONS_PER_PAGE = 6;

/**
 * One line on an application's card saying how many of its changes are still active: recorded and not yet Ready
 * (the same stage rules as the Changes page, workspace/stage.ts). The changes themselves are listed on the
 * application's page, one click away; a card with no active change shows nothing here.
 */
function ActiveChangesNotice({ changes }: { changes: readonly WorkspaceChange[] }) {
  const active = changes.filter(change => changeStage(change).tone !== 'ready').length;
  if (!active) return null;
  return <p className="app-active">{active === 1 ? 'You have 1 active change.' : `You have ${active} active changes awaiting attention.`}</p>;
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
 * Each card counts its active changes in one line (ActiveChangesNotice) rather than listing them.
 */
export function ApplicationCards({ workspace, roles, filter = null, onClearFilter }: {
  workspace: WorkspaceSummary; roles: Roles;
  filter?: ApplicationFilter | null; onClearFilter?: () => void;
}) {
  const all = workspace.applications as readonly Application[];
  const changesOf = (id: string) => workspace.changes.filter(change => change.applicationId === id && !change.archived);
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
  // The edit form changes integrations, which only an Author of the application may do (the server checks it too).
  const canEdit = roles.author && capability(workspace, 'obligationWorkflow');
  return (
    <section className="apps-row" aria-labelledby="apps-title">
      <div className="section-head"><h2 id="apps-title" className="section-title">Applications</h2>
        <div className="filter-tools"><p className="filter-status" role="status">{filter ? filterStatus(filter, applications.length) : ''}</p>
          {filter && onClearFilter ? <button type="button" className="chip" onClick={onClearFilter}>Clear filter</button> : null}</div></div>
      {applications.length ? <><div className="app-grid">{shown.items.map(app => {
        const status = applicationStatus(changesOf(app.id));
        return (
        <article className={`app-card${app.archived ? ' archived' : ''}`} key={app.id}>
          <div className="card-top"><div className="app-icon" aria-hidden="true">{text(app.name).slice(0, 2).toUpperCase()}</div><div className="card-tools">{app.archived ? <span className="pill tone-draft">Archived</span> : <span className={`pill tone-${status.tone}`}>{status.label}</span>}{canManage ? <AppMenu appId={app.id} appName={text(app.name)} archived={!!app.archived} canEdit={canEdit} /> : null}</div></div>
          <h2><a className="app-link" href={`#/applications/${app.id}`}>{text(app.name)}</a></h2>
          <p>{text(app.description || 'No description yet.')}</p>
          {app.archived ? null : <ActiveChangesNotice changes={changesOf(app.id)} />}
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
      <a className="back" href="#/overview">← Workspace</a><div className="heading"><div><h1>{text(app.name)}</h1><p className="sub">{text(app.description || 'No description supplied.')}</p></div><div className="actions">{roles.author || roles.authority ? <AppMenu appId={app.id} appName={text(app.name)} archived={!!app.archived} canEdit={roles.author && capability(workspace, 'obligationWorkflow')} /> : null}<button className="button primary" data-action="new-change" data-app={app.id} disabled={!roles.author || !!app.archived} title={app.archived ? 'Restore this application before adding changes' : undefined}>+ New change</button></div></div>
      {app.archived ? <div className="notice warning"><strong>Archived</strong><span>Archived {formatDate(app.archivedAt)} by {text(app.archivedBy)}. It is hidden from lists and cannot get new changes. Its history is kept.</span></div> : null}
      {workflow ? <RegisteredSourcesPanel services={sources} applicationId={app.id} />
        : capability(workspace, 'prAssurance') ? <GitHubPanel app={app} canManage={(roles.author || roles.authority) && !app.archived} />
        : <section className="panel"><div className="panel-body details"><div><span className="field-label">Repository reference</span><div className="detail-value">{text(app.repositoryUrl || 'Not supplied')}</div><div className="small muted">Reference only. Source access has not been verified.</div></div><div><span className="field-label">Registered</span><div className="detail-value">{formatDate(app.createdAt)}</div></div></div></section>}
      <ApplicationChanges appId={app.id} archived={!!app.archived} changes={workspace.changes.filter(change => change.applicationId === app.id && !change.archived)} deleted={workspace.changes.filter(change => change.applicationId === app.id && change.archived)} roles={roles} />
      {workflow ? null   /* with the obligation workflow, pull requests are reached from inside a change, not from the application */
        : intake ? <PullRequestsPanel services={sources} applicationId={app.id} canAuthor={roles.author} />
        : <section className="panel" id="app-pulls"><div className="panel-head"><div><h2>Pull requests</h2><p>Open pull requests from the operator-connected repository. Listed for context only.</p></div></div><div className="panel-body" id="app-pulls-body"><PullsNotConnected /></div></section>}
      {webhooks ? <SourceEventsPanel services={sources} applicationId={app.id} canAuthor={roles.author} /> : null}
    </>
  );
}

type Filter = ChangeFilter;

/** Changes as a table: where each one stands (step bar), its status and who acts next. */
/**
 * Every change, grouped by its application (ChangeGroup): the applications in the workspace's order, each with its own
 * changes only, then any change whose application is not listed under "Other changes". The filter chips apply to all
 * groups, and a group the filter empties is not drawn. Same rows, stages and band as an application's page.
 * `deleted` holds the changes someone deleted with "Delete change": they are not in `workspace`, and an Archived chip lists them for restoring.
 */
export function ChangesPage({ workspace, deleted = [], roles }: { workspace: WorkspaceSummary; deleted?: readonly WorkspaceChange[]; roles: Roles }) {
  const [chosen, setFilter] = useState<Filter | 'archived'>('all');
  const showDeleted = chosen === 'archived' && deleted.length > 0, filter: Filter = chosen === 'archived' ? 'all' : chosen;
  const staged = stageChanges(workspace.changes, roles);
  const count = (id: Filter) => staged.filter(s => matchesFilter(id, s.stage, roles)).length;
  const shown = staged.filter(s => matchesFilter(filter, s.stage, roles));
  const listed = new Set(workspace.applications.map(app => app.id));
  const groups = [
    ...workspace.applications.map(app => ({ id: app.id as string | null, name: text(app.name), items: shown.filter(s => s.change.applicationId === app.id) })),
    { id: null, name: 'Other changes', items: shown.filter(s => !listed.has(String(s.change.applicationId))) },
  ].filter(group => group.items.length);
  return (
    <>
      <div className="heading"><div><h1>Changes</h1><p className="sub">Every change starts unchecked. Its stage shows how far it has got.</p></div><button className="button primary" data-action="new-change" disabled={!(workspace.applications.length && roles.author)}>+ New change</button></div>
      {workspace.changes.length || deleted.length ? <div className="filter-chips" role="group" aria-label="Filter changes">{CHANGE_FILTERS.map(([id, label]) => <button key={id} type="button" className={`chip${!showDeleted && filter === id ? ' on' : ''}`} aria-pressed={!showDeleted && filter === id} onClick={() => setFilter(id)}>{label} · {count(id)}</button>)}
        {deleted.length ? <button type="button" className={`chip${showDeleted ? ' on' : ''}`} aria-pressed={showDeleted} onClick={() => setFilter('archived')}>Archived · {deleted.length}</button> : null}</div> : null}
      {showDeleted ? <section className="panel"><DeletedChanges changes={deleted} canRestore={roles.author || roles.authority} /></section>
        : !workspace.changes.length ? <section className="panel"><ChangeRows changes={[]} workspace={workspace} canAuthor={roles.author} /></section>
        : groups.length ? <div className="ac-groups">{groups.map(group => <ChangeGroup key={group.id ?? 'other'} id={group.id} name={group.name} items={group.items} />)}</div>
        : <p className="muted">No changes match this filter.</p>}
    </>
  );
}

export function ActivityPage({ workspace }: { workspace: WorkspaceSummary }) {
  return <><div className="heading"><div><h1>Activity</h1><p className="sub">The latest 100 saved actions. These are working records, not certified assurance evidence.</p></div><a className="button" href={apiUrl('/api/export')}>Export records ↓</a></div><section className="panel"><div className="panel-body"><ActivityRows items={workspace.activity} /></div></section></>;
}
