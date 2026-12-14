import { useMemo, useState } from 'react';
import { formatDate } from '../format';
import { text } from '../shell-contract';
import type { Roles } from './OverviewPage';
import { shortRevision, type WorkspaceChange } from './rows';
import { CHANGE_FILTERS, STAGE_NAMES, changeStage, isMyTurn, matchesFilter, waitingOnLabel, type ChangeFilter, type Stage } from './stage';

/**
 * The heart of an application's page: its changes. A highlighted band says what is waiting for you; filter chips count the
 * changes by where they stand; each change is one row with a labelled four-step tracker, its status and who acts next. Changes
 * that are waiting for you come first and carry an accent. Reads only the workspace summary: the same stage rules as the Changes
 * page (workspace/stage.ts), nothing new is claimed about a change. Motion is CSS (theme.css, "Application page").
 * The Changes page draws the same rows and band per application (ChangeGroup), so the two pages never disagree.
 */
interface Props {
  readonly appId: string; readonly archived: boolean; readonly changes: readonly WorkspaceChange[];
  /** The application's changes someone deleted with "Delete change": reachable from the Archived chip, and restorable. */
  readonly deleted?: readonly WorkspaceChange[]; readonly roles: Roles;
}
type Shown = ChangeFilter | 'archived';
export interface Staged { readonly change: WorkspaceChange; readonly stage: Stage; readonly mine: boolean }

/** Each change with its stage and whether the signed-in roles act next. */
export const stageChanges = (changes: readonly WorkspaceChange[], roles: Roles): readonly Staged[] =>
  changes.map(change => { const stage = changeStage(change); return { change, stage, mine: isMyTurn(stage, roles) }; });

/** Yours first; otherwise the order given (newest first from the server). */
const yoursFirst = (items: readonly Staged[]): readonly Staged[] => [...items].sort((a, b) => Number(b.mine) - Number(a.mine));

function Tracker({ stage }: { stage: Stage }) {
  return (
    <ol className="ac-track" aria-label={`Stage ${stage.step} of 4: ${STAGE_NAMES[stage.step - 1]}`}>
      {STAGE_NAMES.map((name, i) => {
        const n = i + 1, state = stage.tone === 'ready' || n < stage.step ? 'done' : n === stage.step ? 'now' : 'todo';
        return <li key={name} className={`is-${state}`}><span className="ac-dot" aria-hidden="true">{state === 'done' ? '✓' : n}</span><span className="ac-step">{name}</span></li>;
      })}
    </ol>
  );
}

export function ChangeRow({ item, index }: { item: Staged; index: number }) {
  const { change, stage, mine } = item;
  const waiting = stage.waitingOn ? `Waiting on ${waitingOnLabel(stage.waitingOn)}` : stage.tone === 'active' ? 'Check in progress' : '';
  return (
    <li className={`ac-row tone-${stage.tone}${mine ? ' is-mine' : ''}`} data-i={Math.min(index, 8)}>
      <div className="ac-main">
        <a className="ac-title" href={`#/changes/${change.id}`}>{text(change.title)}</a>
        <span className="ac-meta">Revision <span className="mono">{shortRevision(change.sourceRevision)}</span> · {stage.detail}</span>
      </div>
      <Tracker stage={stage} />
      <div className="ac-side">
        <span className={`pill tone-${stage.tone}`}>{stage.status}</span>
        {mine ? <span className="ac-you"><span className="ac-pulse" aria-hidden="true" />Your turn</span> : waiting ? <span className="small muted">{waiting}</span> : null}
      </div>
    </li>
  );
}

/**
 * Deleted changes, newest first as given: each links to its read-only page and, for an Author or Policy Authority, can be
 * restored. Used by the application page and the Changes page.
 */
export function DeletedChanges({ changes, canRestore }: { changes: readonly WorkspaceChange[]; canRestore: boolean }) {
  return (
    <ul className="ac-list ac-deleted-list" aria-label="Archived changes">
      {changes.map(change => (
        <li className="ac-row ac-deleted" key={change.id}>
          <div className="ac-main">
            <a className="ac-title" href={`#/changes/${change.id}`}>{text(change.title)}</a>
            <span className="ac-meta">Deleted {formatDate(change.archivedAt)} by {text(change.archivedBy)} · read-only, history kept</span>
          </div>
          {canRestore ? <button type="button" className="button compact" data-action="restore-change" data-id={change.id}>Restore</button> : null}
        </li>))}
    </ul>
  );
}

export function ApplicationChanges({ appId, archived, changes, deleted = [], roles }: Props) {
  const [chosen, setFilter] = useState<Shown>('all');
  const showDeleted = chosen === 'archived' && deleted.length > 0, filter: ChangeFilter = chosen === 'archived' ? 'all' : chosen;
  const staged = useMemo(() => stageChanges(changes, roles), [changes, roles]);
  const mine = staged.filter(s => s.mine);
  const shown = yoursFirst(staged.filter(s => matchesFilter(filter, s.stage, roles)));
  const count = (id: ChangeFilter) => staged.filter(s => matchesFilter(id, s.stage, roles)).length;
  const emptyState = (
    <div className="ac-empty"><div className="ac-empty-icon" aria-hidden="true">↗</div><h3>No changes yet</h3>
      <p>A change is something you are about to ship. Describe it, and Qivvera works out what must be true before it can go out.</p>
      <button type="button" className="button primary" data-action="new-change" data-app={appId} disabled={!roles.author || archived}>Describe your first change</button></div>
  );
  return (
    <section className="panel ac-hero" aria-labelledby="changes-heading">
      <div className="ac-head"><h2 id="changes-heading">Changes <span className="ac-count">{changes.length}</span></h2></div>
      {changes.length === 0 && !deleted.length ? emptyState : (<>
        {showDeleted ? null : <WaitingCallout mine={mine} />}
        <div className="ac-filters" role="group" aria-label="Show changes">
          {CHANGE_FILTERS.filter(([id]) => id === 'all' || count(id) > 0).map(([id, label]) => (
            <button key={id} type="button" className={`rv-chip ac-chip tone-${id}`} aria-pressed={!showDeleted && filter === id} onClick={() => setFilter(id)}>{label} <b>{count(id)}</b></button>))}
          {deleted.length ? <button type="button" className="rv-chip ac-chip tone-archived" aria-pressed={showDeleted} onClick={() => setFilter('archived')}>Archived <b>{deleted.length}</b></button> : null}
        </div>
        {showDeleted ? <DeletedChanges changes={deleted} canRestore={roles.author || roles.authority} />
          : changes.length === 0 ? emptyState
          : shown.length ? <ul className="ac-list">{shown.map((item, i) => <ChangeRow key={item.change.id} item={item} index={i} />)}</ul> : <p className="muted ac-none">No changes match this filter.</p>}
      </>)}
    </section>
  );
}

/** The band naming how many changes wait for the signed-in roles, and the first of them. Nothing when none do. */
export function WaitingCallout({ mine }: { mine: readonly Staged[] }) {
  const next = mine[0];
  if (!next) return null;
  return (
    <div className="ac-callout"><span className="ac-pulse" aria-hidden="true" />
      <p><strong>{mine.length === 1 ? '1 change is' : `${mine.length} changes are`} waiting for you.</strong> Next: <a href={`#/changes/${next.change.id}`}>{text(next.change.title)}</a></p></div>
  );
}

/**
 * One application's changes on the Changes page: its name (linking to its page) and count as the heading, its waiting
 * band, then its changes as rows, yours first. `id` is null for changes whose application is not listed, so none is
 * dropped or shown under another application.
 */
export function ChangeGroup({ id, name, items }: { id: string | null; name: string; items: readonly Staged[] }) {
  const headingId = `changes-of-${id ?? 'other'}`;
  return (
    <section className="panel ac-hero ac-group" aria-labelledby={headingId}>
      <div className="ac-head"><h2 id={headingId}>{id ? <a className="ac-app" href={`#/applications/${id}`}>{name}</a> : name} <span className="ac-count">{items.length}</span></h2></div>
      <WaitingCallout mine={items.filter(item => item.mine)} />
      <ul className="ac-list" aria-label={`Changes in ${name}`}>{yoursFirst(items).map((item, i) => <ChangeRow key={item.change.id} item={item} index={i} />)}</ul>
    </section>
  );
}
