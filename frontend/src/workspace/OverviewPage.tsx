import { useState } from 'react';
import { ActivityRows, type ApplicationSummary, type WorkspaceSummary } from './rows';
import { ApplicationCards } from './RegistryPages';
import { changeStage, isMyTurn } from './stage';

export interface Roles { readonly author: boolean; readonly authority: boolean }

/** Which applications the Applications section shows: one per summary card. With none, the active applications. */
export type ApplicationFilter = 'all' | 'changes' | 'archived' | 'no-authority';

/** The summary cards, in order: the count each shows (from the server) and the filter it applies. */
const SUMMARY_CARDS: readonly { readonly filter: ApplicationFilter; readonly label: string; readonly note: string;
  readonly count: (summary: ApplicationSummary) => number | null }[] = [
  { filter: 'all', label: 'Total applications', note: 'Registered, archived included', count: summary => summary.total },
  { filter: 'changes', label: 'Applications with changes', note: 'At least one change recorded', count: summary => summary.withChanges },
  { filter: 'archived', label: 'Archived applications', note: 'Hidden from lists, history kept', count: summary => summary.archived },
  { filter: 'no-authority', label: 'Applications without a Policy Authority', note: 'No active Policy Authority assigned',
    count: summary => summary.withoutPolicyAuthority },
];

/** Why a summary card has no count: the server sent none, or roles are not held per application. */
function unavailableNote(summary: ApplicationSummary | undefined): string {
  return summary ? 'Roles per application come with the obligation workflow' : 'Counts are not available';
}

/** Requirements, evidence and decisions stay distinct. Kept for screens that still state it in full. */
export function DistinctRecordsNote() {
  return <div className="notice"><span className="symbol">i</span><span><strong>Requirements, evidence, and decisions stay distinct.</strong> Accepting a requirement does not establish software correctness. Run a supported assessment and inspect its declared scope.</span></div>;
}

function emptyMessage(workspace: WorkspaceSummary, roles: Roles): string {
  if (!workspace.applications.length) return roles.author ? 'Register your first application, then describe a change on the Applications page.' : 'No application has been registered yet. An Author starts by registering one.';
  if (!workspace.changes.length) return roles.author ? 'Create a change from the Applications page and record what it should achieve.' : 'No change has been registered yet. An Author describes the first change.';
  if (!roles.author && !roles.authority) return 'Viewers follow progress here. Nothing needs your action.';
  return 'Nothing is waiting for you right now. Changes that need someone else are listed under Changes.';
}

/**
 * The workspace home: the application counts, the applications, and recent activity. The counts come from the
 * server (`applicationSummary`); each card filters the Applications section, and clicking it again clears the filter.
 * The changes waiting for the signed-in roles are counted in the heading; each application's card counts its active changes.
 */
/** `registry` is the full workspace, archived applications included, for the Applications section's "Show archived". */
export function OverviewPage({ workspace, registry = workspace, roles }: { workspace: WorkspaceSummary; registry?: WorkspaceSummary; roles: Roles }) {
  const [filter, setFilter] = useState<ApplicationFilter | null>(null);
  const summary = registry.applicationSummary;
  const mine = workspace.changes.map(change => ({ change, stage: changeStage(change) })).filter(({ stage }) => isMyTurn(stage, roles));
  return (
    <>
      <div className="heading">
        <div>
          <h1>Your turn</h1>
          <p className="sub">{mine.length ? `${mine.length} ${mine.length === 1 ? 'change is waiting for you, on its application' : 'changes are waiting for you, on their applications'} below.` : emptyMessage(workspace, roles)}</p>
        </div>
        <div className="actions"><button className="button" data-action="new-application" disabled={!roles.author}>+ Register application</button></div>
      </div>
      <section className="standing-row" aria-labelledby="summary-title">
        <div className="section-head"><h2 id="summary-title" className="section-title">Application summary</h2><a href="#/changes">See all changes</a></div>
        <ul className="standing-cards summary-cards">
          {SUMMARY_CARDS.map(card => {
            const count = summary ? card.count(summary) : null, on = filter === card.filter;
            return (
              <li key={card.filter}>
                <button type="button" className={`stat${on ? ' on' : ''}`} aria-pressed={on} disabled={count === null}
                  aria-label={`${card.label}: ${count ?? 'not available'}`} onClick={() => setFilter(on ? null : card.filter)}>
                  <span className="stat-label">{card.label}</span><strong>{count ?? '—'}</strong>
                  <span className="stat-note">{count === null ? unavailableNote(summary) : card.note}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </section>
      <div className="home-grid">
        <div className="home-main">
          {/* Keyed by the filter, so a new filter starts on page one. */}
          <ApplicationCards key={filter ?? 'active'} workspace={registry} roles={roles} filter={filter} onClearFilter={() => setFilter(null)} />
        </div>
        <section className="home-side" aria-labelledby="recent-title">
          <div className="section-head"><h2 id="recent-title" className="section-title">Recent activity</h2><a href="#/activity">Full activity log</a></div>
          <div className="side-card"><ActivityRows items={workspace.activity.slice(0, 4)} /></div>
        </section>
      </div>
    </>
  );
}
