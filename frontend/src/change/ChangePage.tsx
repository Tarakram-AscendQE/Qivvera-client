import { text, type Api } from '../shell-contract';
import { ResolutionChangeTab } from '../resolution/parts';
import { formatDate } from '../format';
import { shortRevision } from '../workspace/rows';
import { AssuranceTab, EvidenceTab } from './AssuranceTabs';
import { ChangeHero } from './ChangeHero';
import { RunButton } from './Guidance';
import { PullsTab } from './PullsTab';
import { HistoryTab, ObligationsTab, OverviewTab, ReviewNotes, RevisionsTab, requirementsShown } from './RecordTabs';
import type { ChangeView } from './types';
import { BackLink } from '../shared/BackLink';

function TabBody({ view }: { view: ChangeView }) {
  switch (view.tab) {
    case 'overview': return <OverviewTab view={view} />;
    case 'pulls': return <PullsTab view={view} />;
    case 'obligations': return requirementsShown(view) ? <ObligationsTab view={view} /> : null;
    case 'assurance': return <AssuranceTab view={view} />;
    case 'evidence': return <EvidenceTab view={view} />;
    case 'revisions': return <RevisionsTab view={view} />;
    case 'history': return <HistoryTab view={view} />;
    case 'resolutions': return view.resolution ? <ResolutionChangeTab state={view.resolution} /> : <div className="notice">Resolution is not enabled on this deployment.</div>;
    default: return null;
  }
}

type StepState = 'done' | 'now' | 'bad' | 'todo';
interface Step { readonly tab: string; readonly label: string; readonly sub: string; readonly state: StepState }

const ACTIVE = ['QUEUED', 'RUNNING'];

/**
 * The workflow as steps, each opening one section of the change. States come only from recorded
 * requirements, the current plan and the latest current assessment; a step is never marked done
 * on the strength of a later step's hope.
 */
function steps(view: ChangeView): readonly Step[] {
  const { change, runs, context, workspace } = view;
  const required = change.obligations.filter(o => o.reviewStatus !== 'REJECTED');
  const drafts = required.filter(o => o.reviewStatus === 'DRAFT' || o.reviewStatus === 'CLARIFICATION_REQUIRED').length;
  const inReview = required.filter(o => o.reviewStatus === 'IN_REVIEW').length;
  const accepted = required.filter(o => o.reviewStatus === 'ACCEPTED').length;
  const latest = runs[0], current = latest?.applicability === 'CURRENT';
  const requirementsDone = accepted > 0 && !drafts && !inReview;
  const requirements: Step = {
    tab: 'obligations', label: 'Requirements', state: requirementsDone ? 'done' : 'todo',
    sub: !required.length ? 'None yet' : drafts ? `${drafts} ${drafts === 1 ? 'draft' : 'drafts'}` : inReview ? `${inReview} in review` : accepted ? `${accepted} accepted` : 'All rejected'
  };
  const checked = current && latest!.status === 'COMPLETED';
  const plan: Step = {
    tab: 'assurance', label: 'Plan & check', state: checked ? 'done' : 'todo',
    sub: !accepted ? 'Needs an accepted requirement' : current && ACTIVE.includes(latest!.status) ? (latest!.status === 'QUEUED' ? 'Check queued' : 'Check running')
      : checked ? 'Checked' : context?.plan?.current ? 'Plan approved · ready to run' : 'Plan needed'
  };
  const disposition = checked ? latest!.disposition : null;
  const result: Step = {
    tab: 'evidence', label: 'Result',
    state: disposition === 'READY' ? 'done' : disposition === 'NOT_READY' ? 'bad' : 'todo',
    sub: disposition === 'READY' ? 'Ready' : disposition === 'NOT_READY' ? 'Not ready' : disposition === 'INDETERMINATE' ? 'Can’t decide yet' : checked ? 'No accepted result' : 'No result yet'
  };
  const list: Step[] = [{ tab: 'overview', label: 'Describe', sub: 'Done', state: 'done' }, requirements, plan, result];
  if (workspace.capabilities['resolutionWorkflow']) list.push({ tab: 'resolutions', label: 'Resolutions', sub: disposition === 'NOT_READY' ? 'Track the fix here' : 'Fixes for failed checks', state: 'todo' });
  // The first unfinished step of the main flow is "now"; a failed result stays red.
  const next = list.slice(1, 4).find(step => step.state === 'todo');
  return list.map(step => (step === next ? { ...step, state: 'now' as const } : step));
}

/** The step bar. Each step is a button that opens its section; the status line sits beside it so the button's name stays the step's name. */
function StepTracker({ view }: { view: ChangeView }) {
  return (
    <section className="flow-card">
      <nav aria-label="Change steps">
        <ol className="flow-steps">
          {steps(view).map((step, index) => (
            <li key={step.tab} className={`flow-step flow-${step.state}${view.tab === step.tab ? ' selected' : ''}`}>
              <button type="button" data-action="tab" data-tab={step.tab} aria-current={view.tab === step.tab ? 'step' : undefined}>
                <span className="flow-dot" aria-hidden="true">{step.state === 'done'
                  ? <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 8.5l3 3 6-7" /></svg>
                  : step.state === 'bad' ? <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg> : index + 1}</span>
                {step.label}
              </button>
              <span className="flow-sub">{step.sub}</span>
            </li>
          ))}
        </ol>
      </nav>
      <nav className="records" aria-label="Records">
        <span>Records</span>
        {['revisions', 'history'].map(tab => <button key={tab} type="button" className={view.tab === tab ? 'active' : ''} data-action="tab" data-tab={tab} aria-current={view.tab === tab ? 'page' : undefined}>{tab === 'revisions' ? 'Revisions' : 'History'}</button>)}
      </nav>
    </section>
  );
}

/**
 * Where Back goes: the page the change was opened from. An application page only counts when it is this change's own
 * application; anything else (or a direct link) falls back to the Changes list. The label is not shown: the link always reads
 * "Back", so an application's name does not sit above the change's own title; it names the destination for screen readers and on hover.
 */
function backLink(origin: string, applicationId: unknown, applicationName: unknown): { href: string; label: string } {
  if (origin === '#/overview') return { href: origin, label: 'Workspace' };
  if (origin === '#/activity') return { href: origin, label: 'Activity' };
  if (origin === `#/applications/${text(applicationId)}`) return { href: origin, label: text(applicationName) || 'Application' };
  return { href: '#/changes', label: 'Changes' };
}

/** One change revision: its declared context, requirements, plan, evidence and history. Buttons act through data-action. */
export function ChangePage({ view, api }: { view: ChangeView; api: Api }) {
  const { change, workspace } = view, current = !!change.isCurrentRevision;
  const application = workspace.applications.find(app => app.id === change.applicationId);
  const back = backLink(view.origin ?? '', change.applicationId, application?.name);
  // In the dynamic flow (obligation workflow on) the work starts from a pull request and Run assurance is not offered.
  // With the list drawn on this page (PR assurance on) there is no Pull requests button either: a change without a pull
  // request opens on the list (pull-gate.ts), and one with it shows it in the hero. Without PR assurance, the header's
  // link to the separate pull-request page stays: it is then the only way to choose one.
  const deleted = !!change.archived;
  const dynamicFlow = !!workspace.capabilities['obligationWorkflow'];
  const pullsClass = `button${dynamicFlow ? ' primary' : ''}`;
  const pullsAction = deleted ? null : workspace.capabilities['prAssurance']
    ? dynamicFlow ? null : <button type="button" className={`${pullsClass}${view.tab === 'pulls' ? ' on' : ''}`} data-action="show-pulls" aria-pressed={view.tab === 'pulls'}>Pull requests</button>
    : dynamicFlow ? <a className={pullsClass} href={`#/applications/${text(change.applicationId)}/pulls/for/${change.id}`}>Pull requests</a> : null;
  return (
    <>
      <BackLink href={back.href} to={back.label} />
      <div className="heading">
        <div>
          <h1>{text(change.title)}</h1>
          <p className="change-meta"><span>{text(application?.name)}</span><span>Revision {text(change.revision.number)} · <span className="mono">{shortRevision(change.sourceRevision)}</span></span><span>Declared, not verified</span></p>
        </div>
        <div className="actions">{view.canManage && !deleted ? <button type="button" className="button danger" data-action="delete-change" data-id={change.id} title="Hides this change from the lists. Nothing is erased, and you can restore it.">Delete change</button> : null}{dynamicFlow ? null : pullsAction}{workspace.capabilities['revisionImpact'] ? <a className="button" href={`#/impact/${change.id}/${change.revision.id}`} title="Compares this revision with the one before it, read-only. It runs nothing.">Impact &amp; next checks</a> : null}{dynamicFlow ? pullsAction : <RunButton view={view} />}</div>
      </div>
      {deleted ? (
        <div className="notice warning cp-deleted" role="note"><strong>Deleted change · read-only</strong>
          <span>Deleted {formatDate(change.archivedAt)} by {text(change.archivedBy)}. It is hidden from the lists and nothing can be changed on it. Its requirements, evaluations and evidence are kept.</span>
          {view.canManage ? <button type="button" className="button" data-action="restore-change" data-id={change.id}>Restore change</button> : null}</div>
      ) : null}
      {!current ? <div className="notice warning"><strong>Historical revision · read-only</strong><span><a href={`#/changes/${change.id}`}>Open current revision →</a></span></div> : null}
      {view.session.reviewMode === 'founder-review' ? (
        <div className="cp-founder" role="note">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3 4.5 6v5.5c0 4.5 3 7.6 7.5 9.5 4.5-1.9 7.5-5 7.5-9.5V6z" /><path d="M12 8.5v4M12 15.5h.01" /></svg>
          <div><strong>Founder-review mode</strong><span>Same-person decisions are permitted and labelled. They do not establish independent approval.</span></div>
        </div>
      ) : null}
      {dynamicFlow && !deleted ? <ChangeHero view={view} api={api} /> : null}
      {/* In the dynamic flow the work runs from the pull request, so the step card is not drawn: the page opens on the
          requirements, and only the pull-request link changes section. The older flow keeps it: it is how its sections are reached. */}
      {dynamicFlow ? null : <StepTracker view={view} />}
      {/* The step bar says where the change stands; the assessment and next-step cards are not drawn. One fact stays:
          when the assessment details could not be read, nothing on this page may be taken as a result. */}
      {view.assuranceError ? <div className="notice warning" role="alert"><strong>Assessment information unavailable</strong><span>No readiness claim can be made from this view. Reload, or contact the deployment owner if it continues.</span><button type="button" className="link-button" data-action="refresh-assurance">Reload assessment details</button></div> : null}
      <TabBody view={view} />
      <ReviewNotes view={view} />
    </>
  );
}
