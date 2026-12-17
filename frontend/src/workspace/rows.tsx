import { Badge, formatDate } from '../format';
import { lookup } from '../json';
import { text } from '../shell-contract';
import { Icon } from './icons';

/** The workspace summary the shell keeps in S.workspace. Server values are shown only as text. */
export interface WorkspaceChange {
  readonly id: string;
  readonly title?: unknown;
  readonly applicationId?: unknown;
  readonly sourceRevision?: unknown;
  readonly assuranceError?: unknown;
  readonly disposition?: unknown;
  readonly assessmentStatus?: unknown;
  readonly latestAssessment?: { readonly applicability?: unknown } | null;
  readonly obligationCount?: number;
  readonly acceptedCount?: number;
  readonly inReviewCount?: number;
  readonly draftCount?: number;
  /** Deleted with "Delete change": kept, but out of the lists and counts. */
  readonly archived?: boolean;
  readonly archivedAt?: unknown;
  readonly archivedBy?: unknown;
}
export interface WorkspaceActivity { readonly action: unknown; readonly detail?: unknown; readonly createdAt: unknown; readonly actor?: unknown; readonly entityId?: unknown }
/** An application's GitHub connection as the workspace summary carries it (PR assurance on). Never a token. */
export interface GitHubConnectionView {
  readonly app?: { readonly repository?: unknown };
  readonly tests?: { readonly repository?: unknown; readonly ref?: unknown };
  readonly profiles?: { readonly repository?: unknown; readonly commit?: unknown };
  readonly rules?: { readonly source?: unknown; readonly repository?: unknown; readonly commit?: unknown; readonly policies?: unknown; readonly obligations?: unknown } | null;
  readonly configuredBy?: unknown;
  readonly configuredAt?: unknown;
}
/**
 * The Workspace page's application counts, worked out by the server over all registered applications (archived
 * included). `withoutPolicyAuthority` is null when roles are not held per application (obligation workflow off).
 */
export interface ApplicationSummary {
  readonly total: number;
  readonly withChanges: number;
  readonly archived: number;
  readonly withoutPolicyAuthority: number | null;
}
export interface WorkspaceSummary {
  readonly applications: readonly {
    readonly id: string; readonly name?: unknown; readonly repositoryUrl?: unknown; readonly createdAt?: unknown; readonly archived?: boolean;
    readonly archivedAt?: unknown; readonly archivedBy?: unknown; readonly github?: GitHubConnectionView | null;
    /** Active Policy Authorities on this application (obligation workflow on); absent when roles are not per application. */
    readonly policyAuthorities?: number;
    /** Registration saved a GitHub source that can still be used (obligation workflow on). Not the `github` connection above. */
    readonly githubSource?: boolean;
  }[];
  readonly changes: readonly WorkspaceChange[];
  readonly activity: readonly WorkspaceActivity[];
  readonly applicationSummary?: ApplicationSummary;
}

/** The status-pill style for a disposition or finding state. */
export function resultKind(value: unknown): string {
  if (value === 'NOT_READY' || value === 'VIOLATED') return 'finding-bad';
  if (value === 'READY' || value === 'SUPPORTED') return 'finding-good';
  if (value === 'INDETERMINATE' || value === 'INSUFFICIENT') return 'finding-gap';
  return '';
}

/** The first 12 characters of a declared source revision. */
export const shortRevision = (value: unknown): string => (value ? String(value).slice(0, 12) : 'Not supplied');

function changeStatus(change: WorkspaceChange): unknown {
  if (change.assuranceError) return 'ASSURANCE UNAVAILABLE';
  if (change.disposition != null) return change.disposition;
  if (change.latestAssessment?.applicability === 'STALE_INPUTS') return 'REASSESSMENT REQUIRED';
  return change.assessmentStatus != null ? String(change.assessmentStatus).replaceAll('_', ' ') : 'NOT ASSESSED';
}

export function ChangeRows({ changes, workspace }: { changes: readonly WorkspaceChange[]; workspace: WorkspaceSummary }) {
  if (!changes.length) {
    return <div className="empty"><div className="empty-icon">↗</div><h3>No changes registered yet</h3><p>Changes start from an application. Open one in the <a href="#/overview">Workspace</a> and choose + Register change request.</p></div>;
  }
  return <>{changes.map(change => <div className="row" key={change.id}><div><a href={`#/changes/${change.id}`}>{text(change.title)}</a><span className="muted">{text(workspace.applications.find(app => app.id === change.applicationId)?.name ?? 'Application')} &nbsp;·&nbsp; Revision {shortRevision(change.sourceRevision)}</span></div><Badge text={changeStatus(change)} kind={change.assuranceError ? 'finding-gap' : resultKind(change.disposition)} /></div>)}</>;
}

const ACTIVITY_LABELS: Readonly<Record<string, string>> = {
  APPLICATION_CREATED: 'Application registered', APPLICATION_ARCHIVED: 'Application archived', APPLICATION_RESTORED: 'Application restored', APPLICATION_GITHUB_CONNECTED: 'GitHub access saved', CHANGE_CREATED: 'Change created', CHANGE_ARCHIVED: 'Change deleted', CHANGE_RESTORED: 'Change restored', REVISION_CREATED: 'New revision recorded',
  OBLIGATION_PROPOSED: 'Candidate obligation added', OBLIGATION_UPDATED: 'Candidate draft updated',
  OBLIGATION_SUBMIT: 'Sent for review', OBLIGATION_WITHDRAW: 'Review request withdrawn', OBLIGATION_ACCEPT: 'Requirement accepted',
  OBLIGATION_REJECT: 'Requirement rejected', OBLIGATION_REQUEST_CLARIFICATION: 'Clarification requested',
  ASSURANCE_PLAN_APPROVED: 'Check plan approved', ASSURANCE_QUEUED: 'Check requested', ASSURANCE_COMPLETED: 'Check finished',
  ASSURANCE_CANCELLED: 'Check cancelled', GITHUB_SOURCE_IMPORTED: 'Pull request imported', GITHUB_PR_EVENT_RECORDED: 'Pull-request activity received',
  DRAFTING_REQUESTED: 'Drafts requested', DRAFTING_COMPLETED: 'Drafts ready', DRAFTING_FAILED: 'Drafting failed',
  ACCOUNT_CREATED: 'Account created', ACCOUNT_DISABLED: 'Account disabled', ACCOUNT_ENABLED: 'Account enabled',
  ACCOUNT_PASSWORD_CHANGED: 'Password changed', ACCOUNT_ROLES_CHANGED: 'Roles changed'
};

/** A readable name for an activity code. Unknown codes become sentence case ("TEMPLATE_ARCHIVED" → "Template archived"). */
export function activityLabel(action: unknown): string {
  const known = lookup(ACTIVITY_LABELS, action);
  if (known) return known;
  const words = text(action).toLowerCase().replaceAll('_', ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : 'Activity';
}

/** Review states written into activity details ("IN_REVIEW: …") read as words. */
const readableDetail = (detail: unknown): string => text(detail).replace(/^(IN_REVIEW|ACCEPTED|REJECTED|CLARIFICATION_REQUIRED|DRAFT):\s*/, (_match, state: string) => state.charAt(0) + state.slice(1).toLowerCase().replaceAll('_', ' ') + ': ');

export function ActivityRows({ items }: { items: readonly WorkspaceActivity[] }) {
  if (!items.length) return <p className="small muted">Your saved actions will appear here. No activity has been recorded yet.</p>;
  return <>{items.map((item, index) => <div className="activity" key={index}><strong>{activityLabel(item.action)}</strong><p>{item.action === 'OBLIGATION_UPDATED' ? 'Previous draft retained in activity record.' : readableDetail(item.detail)}</p><p>{formatDate(item.createdAt)} · {text(item.actor)}</p></div>)}</>;
}

/** Which agent or person an activity came from: drafts written by the agents say so at the start of their detail. */
const AGENT_PREFIX = /^Generated by Qivvera agents(?: \([^)]*\))?:\s*/;
/** A requirement that opens with an HTTP endpoint ("GET /api/payments/:id must …"): the list shows only the text after it. */
const ENDPOINT = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/\S*)\s+([\s\S]+)$/;

/** An activity's detail as the timeline shows it: who wrote it, and its text without a leading endpoint. */
export function activityParts(item: WorkspaceActivity): { readonly by: string; readonly body: string } {
  let detail = item.action === 'OBLIGATION_UPDATED' ? 'Previous draft retained in activity record.' : readableDetail(item.detail);
  const agent = AGENT_PREFIX.exec(detail);
  if (agent) detail = detail.slice(agent[0].length);
  const by = agent ? 'Qivvera agents' : text(item.actor);
  const endpoint = ENDPOINT.exec(detail);
  return { by, body: endpoint ? endpoint[3]! : detail };
}

/** "Today", "Yesterday" or the date, for the day an activity happened on this device's calendar. */
function dayLabel(date: Date, now: Date): string {
  if (Number.isNaN(date.getTime())) return 'Earlier';
  const day = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((day(now) - day(date)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' }).format(date);
}

/** Activities that add something (a change, an application, a requirement) get the "added" mark in the timeline. */
const ADDS = /_(CREATED|PROPOSED|IMPORTED)$/;

/**
 * Recent activity as a timeline grouped by day: each entry's label and time, its text (a leading endpoint left out),
 * and who did it. Server text is rendered as text only.
 */
export function ActivityTimeline({ items }: { items: readonly WorkspaceActivity[] }) {
  if (!items.length) return <p className="small muted feed-empty">Your saved actions will appear here. No activity has been recorded yet.</p>;
  const now = new Date();
  const days: { label: string; entries: WorkspaceActivity[] }[] = [];
  for (const item of items) {
    const label = dayLabel(new Date(String(item.createdAt)), now);
    const last = days[days.length - 1];
    if (last && last.label === label) last.entries.push(item); else days.push({ label, entries: [item] });
  }
  return <>{days.map((group, groupIndex) => (
    <div className="feed-day" key={groupIndex}>
      <p className="feed-day-label">{group.label}</p>
      <ul className="feed">{group.entries.map((item, index) => {
        const parts = activityParts(item), date = new Date(String(item.createdAt));
        return (
          <li className="feed-item" key={index}>
            <span className={`feed-mark${ADDS.test(text(item.action)) ? ' adds' : ''}`} aria-hidden="true"><Icon name={ADDS.test(text(item.action)) ? 'plus' : 'list'} /></span>
            <div className="feed-body">
              <p className="feed-title"><strong>{activityLabel(item.action)}</strong>{Number.isNaN(date.getTime()) ? null : <time dateTime={date.toISOString()}>{new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date)}</time>}</p>
              <p className="feed-text">{parts.body}</p>
              {parts.by ? <p className="feed-by"><span className="feed-tag">{parts.by}</span></p> : null}
            </div>
          </li>
        );
      })}</ul>
    </div>
  ))}</>;
}

/** The workspace without archived applications and deleted changes (archived records stay reachable by link). */
export function activeWorkspace<W extends WorkspaceSummary>(workspace: W): W {
  const archived = new Set(workspace.applications.filter(app => app.archived).map(app => app.id));
  if (!archived.size && !workspace.changes.some(change => change.archived)) return workspace;
  return { ...workspace, applications: workspace.applications.filter(app => !archived.has(app.id)), changes: workspace.changes.filter(change => !change.archived && !archived.has(String(change.applicationId))) };
}

/** The changes someone deleted with "Delete change" and can still restore (those of an archived application stay with it). */
export function deletedChanges(workspace: WorkspaceSummary): readonly WorkspaceChange[] {
  const archived = new Set(workspace.applications.filter(app => app.archived).map(app => app.id));
  return workspace.changes.filter(change => change.archived && !archived.has(String(change.applicationId)));
}
