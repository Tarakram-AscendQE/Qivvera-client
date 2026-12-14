import { useState } from 'react';
import { formatDate } from '../format';
import { text } from '../shell-contract';
import type { ApplicationList, ApplicationView, Roles } from './OverviewPage';
import { GitHubMark, Icon } from './icons';
import { initials } from '../shared/initials';
import { AppMenu } from './AppMenu';
import { apiUrl } from '../app/api-origin';
import { ActivityRows, ChangeRows, type WorkspaceChange, type WorkspaceSummary } from './rows';
import { CHANGE_FILTERS, changeStage, matchesFilter, type ChangeFilter } from './stage';
import { PullRequestsPanel, PullsNotConnected, RegisteredSourcesPanel, SourceEventsPanel, type SourceServices } from './SourcePanels';
import { ApplicationChanges, ChangeGroup, DeletedChanges, stageChanges } from './ApplicationChanges';
import { Pagination, paginate } from '../shared/pagination/Pagination';

type Application = WorkspaceSummary['applications'][number] & { readonly description?: unknown };

/** Applications per page on the Workspace: page controls appear only past eight. */
export const APPLICATIONS_PER_PAGE = 8;

/** How many of an application's changes are still active: recorded and not yet Ready (workspace/stage.ts). */
function activeCount(changes: readonly WorkspaceChange[]): number {
  return changes.filter(change => changeStage(change).tone !== 'ready').length;
}

/**
 * One line on an application's card saying how many of its changes are still active. The changes themselves are
 * listed on the application's page, one click away (the whole card links there); with none, the card says nothing waits.
 */
function ActiveChangesNotice({ active }: { active: number }) {
  if (!active) return <p className="app-calm">Nothing waiting right now.</p>;
  return <p className="app-active"><span>{active === 1 ? 'You have 1 active change.' : `You have ${active} active changes awaiting attention.`}</span><Icon name="arrow" /></p>;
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
function filterStatus(filter: ApplicationList, count: number): string {
  const applications = count === 1 ? 'application' : 'applications';
  if (filter === 'all') return `Showing all ${count} ${applications}, archived included.`;
  if (filter === 'changes') return `Showing ${count} ${applications} with changes.`;
  if (filter === 'archived') return `Showing ${count} archived ${applications}.`;
  if (filter === 'no-authority') return `Showing ${count} ${applications} without a Policy Authority.`;
  return '';
}

/** The section's own switch, over the active applications only. */
const VIEWS: readonly (readonly [ApplicationView, string])[] = [['active', 'All'], ['attention', 'Needs attention'], ['quiet', 'Nothing waiting']];

/**
 * The registered applications as cards: a section of the Workspace page (there is no separate Applications page).
 * The head: the title with the name filter beside it, and the view switch at the far end.
 * `list` is the one filter the page holds: a summary card's (archived included where it says so) or the section's own
 * switch over the active applications (all / needs attention / nothing waiting). A name filter narrows either.
 * Past eight, the list is paged (APPLICATIONS_PER_PAGE); a new filter or name starts again on page one.
 */
export function ApplicationCards({ workspace, roles, list = 'active', onList }: {
  workspace: WorkspaceSummary; roles: Roles;
  list?: ApplicationList; onList?: (list: ApplicationList) => void;
}) {
  const all = workspace.applications as readonly Application[];
  const changesOf = (id: string) => workspace.changes.filter(change => change.applicationId === id && !change.archived);
  const active = all.filter(app => !app.archived);
  const waiting = (app: Application) => activeCount(changesOf(app.id)) > 0;
  const matches: Record<ApplicationList, (app: Application) => boolean> = {
    all: () => true,
    changes: app => changesOf(app.id).length > 0,
    archived: app => !!app.archived,
    'no-authority': app => app.policyAuthorities === 0,
    active: app => !app.archived,
    attention: app => !app.archived && waiting(app),
    quiet: app => !app.archived && !waiting(app),
  };
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const applications = all.filter(matches[list]).filter(app => !needle || text(app.name).toLowerCase().includes(needle));
  // Adjusting state while rendering (React's pattern for "reset when an input changes"): a new filter starts on page one.
  const [page, setPage] = useState(1);
  const [pagedFor, setPagedFor] = useState(`${list}|${needle}`);
  if (pagedFor !== `${list}|${needle}`) { setPagedFor(`${list}|${needle}`); setPage(1); }
  const shown = paginate(applications, page, APPLICATIONS_PER_PAGE);
  const lastPage = shown.page * APPLICATIONS_PER_PAGE >= applications.length;
  const cardFilter = list !== 'active' && list !== 'attention' && list !== 'quiet';
  const canManage = roles.author || roles.authority;
  // The edit form changes integrations, which only an Author of the application may do (the server checks it too).
  const canEdit = roles.author && capability(workspace, 'obligationWorkflow');
  const viewCount: Record<ApplicationView, number> = { active: active.length, attention: active.filter(waiting).length, quiet: active.filter(app => !waiting(app)).length };
  const tile = applications.length > 0 && list === 'active' && !needle && roles.author && lastPage;
  return (
    <section className="apps-row" aria-labelledby="apps-title">
      <div className="section-head apps-head">
        <div className="apps-title">
          <h2 id="apps-title" className="section-title">Applications</h2>
          <label className="name-filter"><Icon name="search" /><span className="sr-only">Filter applications by name</span>
            <input type="search" placeholder="Filter by name" value={query} onChange={event => setQuery(event.target.value)} /></label>
        </div>
        <div className="view-switch" role="group" aria-label="Show applications">
          {VIEWS.map(([id, label]) => <button key={id} type="button" aria-pressed={list === id} onClick={() => onList?.(id)}>{label}<span className="count">{viewCount[id]}</span></button>)}
        </div>
      </div>
      {cardFilter ? <div className="filter-tools"><p className="filter-status" role="status">{filterStatus(list, applications.length)}</p>
        {onList ? <button type="button" className="chip" onClick={() => onList('active')}>Clear filter</button> : null}</div>
        : <p className="filter-status sr-only" role="status"></p>}
      {applications.length ? <><div className="app-grid">{shown.items.map(app => {
        const changes = changesOf(app.id), status = applicationStatus(changes), name = text(app.name);
        const authority = typeof app.policyAuthorities === 'number' && !app.archived
          ? (app.policyAuthorities > 0 ? <span className="pill tone-ready"><Icon name="shield" />Policy Authority set</span> : <span className="pill tone-waiting"><Icon name="warn" />No Policy Authority</span>)
          : null;
        return (
        <article className={`app-card${app.archived ? ' archived' : ''}`} key={app.id}>
          <div className="card-top">
            <div className="app-icon" aria-hidden="true">{initials(name)}</div>
            <div className="card-name">
              <h3><a className="app-link" href={`#/applications/${app.id}`}>{name}</a></h3>
              {app.description ? <p className="app-desc">{text(app.description)}</p>
                : canEdit && !app.archived ? <p className="app-desc"><a className="add-desc" href={`#/applications/${app.id}/edit`}>Add a description</a></p>
                : <p className="app-desc empty">No description yet.</p>}
            </div>
            {canManage ? <div className="card-tools"><AppMenu appId={app.id} appName={name} archived={!!app.archived} canEdit={canEdit} /></div> : null}
          </div>
          <div className="app-chips">{app.archived ? <span className="pill tone-draft"><span className="dot" />Archived</span> : <span className={`pill tone-${status.tone}`}><span className="dot" />{status.label}</span>}{authority}</div>
          {app.archived ? null : <ActiveChangesNotice active={activeCount(changes)} />}
          <div className="app-meta"><span>{changes.length === 1 ? '1 change' : `${changes.length} changes`}</span>
            <span className="app-source">{app.archived ? (app.archivedAt ? `Archived ${formatDate(app.archivedAt)}` : 'Archived') : app.github ? <><GitHubMark />GitHub connected</> : <><Icon name="link" />Source not connected</>}</span></div>
        </article>
        );
      })}
        {tile ? <button type="button" className="app-new" data-action="new-application"><span className="plus" aria-hidden="true"><Icon name="plus" /></span>Register application{' '}<small>Track changes for another service</small></button> : null}</div>
        <Pagination page={shown.page} total={applications.length} pageSize={APPLICATIONS_PER_PAGE} onPageChange={setPage} label="Application pages" itemLabel="applications" /></>
        : cardFilter || needle || list !== 'active' ? <section className="panel"><div className="empty"><p>No application matches this filter.</p></div></section>
        : <section className="panel"><div className="empty"><div className="empty-icon">▦</div><h2>{all.length ? 'All applications are archived' : 'Give your first application a home'}</h2><p>{all.length ? 'Open Archived applications above to restore one, or register a new application.' : 'Registering an application does not connect to its source or fetch its code.'}</p></div></section>}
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
