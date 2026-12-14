import { useState, type ReactNode } from 'react';
import { ActivityTimeline, type ApplicationSummary, type WorkspaceSummary } from './rows';
import { ApplicationCards } from './RegistryPages';
import { changeStage, isMyTurn } from './stage';
import { Icon, Meter, type IconName } from './icons';

export interface Roles { readonly author: boolean; readonly authority: boolean }

/** Which applications the Applications section shows: one per summary card. */
export type ApplicationFilter = 'all' | 'changes' | 'archived' | 'no-authority';
/** The section's own switch over the active applications: all, those with an active change, those with none. */
export type ApplicationView = 'active' | 'attention' | 'quiet';
/** One filter, set by either a summary card or the switch: choosing one replaces the other. */
export type ApplicationList = ApplicationFilter | ApplicationView;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function share(part: number, whole: number): number { return whole > 0 ? part / whole : 0; }

interface SummaryCardSpec {
  readonly filter: ApplicationFilter;
  /** The short label on the card, and the fuller name read out with its count (the label is part of it). */
  readonly label: string; readonly name: string; readonly icon: IconName; readonly note: string;
  readonly unit: (summary: ApplicationSummary) => string;
  readonly count: (summary: ApplicationSummary) => number | null;
  readonly meter: (summary: ApplicationSummary) => readonly (readonly [number, string])[];
}

/** The summary cards, in order: the count each shows (from the server), the filter it applies, and its meter. */
const SUMMARY_CARDS: readonly SummaryCardSpec[] = [
  { filter: 'all', label: 'Total applications', name: 'Total applications', icon: 'grid', unit: () => 'registered', note: '',
    count: summary => summary.total,
    meter: summary => [[share(summary.total - summary.archived, summary.total), 'is-brand'], [share(summary.archived, summary.total), 'is-quiet']] },
  { filter: 'changes', label: 'With changes', name: 'Applications with changes', icon: 'branch', unit: summary => `of ${summary.total}`,
    note: 'At least one change recorded', count: summary => summary.withChanges,
    meter: summary => [[share(summary.withChanges, summary.total), 'is-brand']] },
  { filter: 'archived', label: 'Archived', name: 'Archived applications', icon: 'archive', unit: () => 'hidden from lists', note: 'History is kept',
    count: summary => summary.archived, meter: summary => [[share(summary.archived, summary.total), 'is-quiet']] },
  { filter: 'no-authority', label: 'No Policy Authority', name: 'Applications with no Policy Authority', icon: 'warn',
    unit: summary => (summary.withoutPolicyAuthority === 1 ? 'needs an owner' : 'need an owner'), note: 'No active Policy Authority assigned',
    count: summary => summary.withoutPolicyAuthority,
    meter: summary => [[share(summary.withoutPolicyAuthority ?? 0, summary.total), 'is-warn']] },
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

/** The greeting for the hour on this device. */
function greeting(hour: number): string {
  return hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
}

/** One summary card: a filter button with its count, a meter of its share of all applications, and a note. */
function SummaryCard({ card, summary, on, onClick }: { card: SummaryCardSpec; summary: ApplicationSummary | undefined; on: boolean; onClick: () => void }) {
  const count = summary ? card.count(summary) : null;
  // The Policy Authority card warns only when some application has none.
  const warn = card.filter === 'no-authority' && !!count;
  let note: ReactNode = card.note;
  if (count === null) note = unavailableNote(summary);
  else if (card.filter === 'all' && summary) note = <><span className="key is-brand">{summary.total - summary.archived} active</span><span className="key is-quiet">{summary.archived} archived</span></>;
  else if (warn) note = <span className="stat-fix">Show which ones <Icon name="arrow" /></span>;
  return (
    <button type="button" className={`stat${on ? ' on' : ''}${warn ? ' warn' : ''}`} aria-pressed={on} disabled={count === null}
      aria-label={`${card.name}: ${count ?? 'not available'}`} onClick={onClick}>
      <span className="stat-label"><span className="stat-icon"><Icon name={card.icon} /></span>{card.label}</span>
      <span className="stat-figure"><strong>{count ?? '—'}</strong>{summary && count !== null ? <span>{card.unit(summary)}</span> : null}</span>
      {summary && count !== null ? <Meter parts={card.meter(summary)} /> : null}
      <span className="stat-note">{note}</span>
    </button>
  );
}

/**
 * The workspace home: a greeting with what is waiting for you, the application counts, the applications, and recent
 * activity. The counts come from the server (`applicationSummary`); each card filters the Applications section, and
 * clicking it again clears the filter. The section's own switch (all / needs attention / nothing waiting) shares that
 * one filter, so choosing either replaces the other.
 * `registry` is the full workspace, archived applications included, for the summary cards' filters.
 */
export function OverviewPage({ workspace, registry = workspace, roles }: { workspace: WorkspaceSummary; registry?: WorkspaceSummary; roles: Roles }) {
  const [list, setList] = useState<ApplicationList>('active');
  const summary = registry.applicationSummary;
  const mine = workspace.changes.filter(change => isMyTurn(changeStage(change), roles));
  const waitingApps = new Set(mine.map(change => String(change.applicationId))).size;
  return (
    <>
      <div className="heading home-hero">
        <div>
          <p className="hello">{greeting(new Date().getHours())}</p>
          <h1>Your turn</h1>
          <p className="sub">{mine.length
            ? <><strong>{plural(mine.length, 'change')}</strong> {mine.length === 1 ? 'is' : 'are'} waiting for you across <strong>{plural(waitingApps, 'application')}</strong>.</>
            : emptyMessage(workspace, roles)}</p>
        </div>
        <div className="actions"><button type="button" className="button primary" data-action="new-application" disabled={!roles.author}><Icon name="plus" />Register application</button></div>
      </div>
      <section className="standing-row" aria-labelledby="summary-title">
        <h2 id="summary-title" className="sr-only">Application summary</h2>
        <ul className="standing-cards summary-cards">
          {SUMMARY_CARDS.map(card => {
            const on = list === card.filter;
            return <li key={card.filter}><SummaryCard card={card} summary={summary} on={on} onClick={() => setList(on ? 'active' : card.filter)} /></li>;
          })}
        </ul>
      </section>
      <div className="home-grid">
        <div className="home-main">
          <ApplicationCards workspace={registry} roles={roles} list={list} onList={setList} />
        </div>
        <section className="home-side" aria-labelledby="recent-title">
          <div className="side-card feed-card">
            <div className="section-head"><h2 id="recent-title" className="section-title">Recent activity</h2><a className="more-link" href="#/activity">Full log <Icon name="arrow" /></a></div>
            <ActivityTimeline items={workspace.activity.slice(0, 4)} />
          </div>
        </section>
      </div>
    </>
  );
}
