import { useMemo, useState } from 'react';
import { text } from '../shell-contract';
import type { Roles } from './OverviewPage';
import { shortRevision, type WorkspaceChange } from './rows';
import { CHANGE_FILTERS, STAGE_NAMES, changeStage, isMyTurn, matchesFilter, waitingOnLabel, type ChangeFilter, type Stage } from './stage';

/**
 * The heart of an application's page: its changes. A highlighted band says what is waiting for you; filter chips count the
 * changes by where they stand; each change is one row with a labelled four-step tracker, its status and who acts next. Changes
 * that are waiting for you come first and carry an accent. Reads only the workspace summary: the same stage rules as the Changes
 * page (workspace/stage.ts), nothing new is claimed about a change. Motion is CSS (theme.css, "Application page").
 */
interface Props { readonly appId: string; readonly archived: boolean; readonly changes: readonly WorkspaceChange[]; readonly roles: Roles }
interface Staged { readonly change: WorkspaceChange; readonly stage: Stage; readonly mine: boolean }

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

function Row({ item, index }: { item: Staged; index: number }) {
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

export function ApplicationChanges({ appId, archived, changes, roles }: Props) {
  const [filter, setFilter] = useState<ChangeFilter>('all');
  const staged = useMemo<readonly Staged[]>(() => changes.map(change => { const stage = changeStage(change); return { change, stage, mine: isMyTurn(stage, roles) }; }), [changes, roles]);
  const mine = staged.filter(s => s.mine);
  const shown = staged.filter(s => matchesFilter(filter, s.stage, roles)).sort((a, b) => Number(b.mine) - Number(a.mine));   // yours first; stable otherwise
  const count = (id: ChangeFilter) => staged.filter(s => matchesFilter(id, s.stage, roles)).length;
  return (
    <section className="panel ac-hero" aria-labelledby="changes-heading">
      <div className="ac-head"><h2 id="changes-heading">Changes <span className="ac-count">{changes.length}</span></h2></div>
      {changes.length === 0 ? (
        <div className="ac-empty"><div className="ac-empty-icon" aria-hidden="true">↗</div><h3>No changes yet</h3>
          <p>A change is something you are about to ship. Describe it, and Qivvera works out what must be true before it can go out.</p>
          <button type="button" className="button primary" data-action="new-change" data-app={appId} disabled={!roles.author || archived}>Describe your first change</button></div>
      ) : (<>
        {mine.length ? (
          <div className="ac-callout"><span className="ac-pulse" aria-hidden="true" />
            <p><strong>{mine.length === 1 ? '1 change is' : `${mine.length} changes are`} waiting for you.</strong> Next: <a href={`#/changes/${mine[0]!.change.id}`}>{text(mine[0]!.change.title)}</a></p></div>) : null}
        <div className="ac-filters" role="group" aria-label="Show changes">
          {CHANGE_FILTERS.filter(([id]) => id === 'all' || count(id) > 0).map(([id, label]) => (
            <button key={id} type="button" className={`rv-chip ac-chip tone-${id}`} aria-pressed={filter === id} onClick={() => setFilter(id)}>{label} <b>{count(id)}</b></button>))}
        </div>
        {shown.length ? <ul className="ac-list">{shown.map((item, i) => <Row key={item.change.id} item={item} index={i} />)}</ul> : <p className="muted ac-none">No changes match this filter.</p>}
      </>)}
    </section>
  );
}
