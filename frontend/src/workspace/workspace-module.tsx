import { ChangePage } from '../change/ChangePage';
import { NO_PULLS, type ChangeView } from '../change/types';
import type { ResolutionPage } from '../resolution/parts';
import type { ReactNode } from 'react';
import { AssessmentCaseDialog, MultiPlanDialog, RequestAssessmentDialog, SinglePlanDialog, type AssessmentCase, type PlanCheck, type PlanContext } from '../dialogs/AssuranceDialogs';
import { dialogHost } from '../dialogs/dialog-host';
import { openFormDialog } from '../dialogs/open-form';
import type { DialogEnvironment } from '../dialogs/FormDialog';
import { ArchiveApplicationDialog, ArchiveChangeDialog, ConnectGitHubDialog, HistoryDialog, NewApplicationDialog, NewChangeDialog, ObligationDialog, ReviewDialog, type HistoryEvent, type ReviewAction } from '../dialogs/RecordDialogs';
import type { Api, Can, Refresh, Reroute, Shell, ShellState, Toast } from '../shell-contract';
import type { ActiveCheck } from '../visits';
import { OverviewPage, type Roles } from './OverviewPage';
import { ActivityPage, ApplicationPage, ChangesPage } from './RegistryPages';
import { activeWorkspace, deletedChanges, type WorkspaceSummary } from './rows';

export interface WorkspaceBridge {
  readonly S: ShellState;
  readonly shell: Shell;
  readonly can: Can;
  readonly api: Api;
  readonly refresh: Refresh;
  readonly toast: Toast;
  readonly route: Reroute;
  /** The shell's closeDialog(): ends the current dialog generation and empties the dialog. */
  readonly closeDialog: () => void;
  /** The shell's viewContext(): true while the visible view is the one that asked. */
  readonly viewContext: () => ActiveCheck;
  /** Starts a new dialog generation (a dialog that loads first claims its place before reading). */
  readonly nextDialog: () => number;
  readonly dialogGeneration: () => number;
  /** True when the resolution workflow is loaded for this session. */
  readonly resolutionEnabled?: () => boolean;
}

export interface WorkspaceUI {
  showOverview(): void;
  /** The shell shows its own error page when the application does not exist. */
  showApplication(id: string): void;
  showChanges(): void;
  showActivity(): void;
  /** Draws S.change on the selected tab; the Resolutions tab needs the resolution workflow to be enabled. */
  showChange(resolutionEnabled: boolean): void;
  openNewApplication(): void;
  openNewChange(applicationId?: string): void;
  /** Confirm, then archive (hide) or restore an application. Nothing is deleted. */
  openArchiveApplication(id: string, archive: boolean): void;
  /** Confirm, then delete or restore a change ("Delete change"). Nothing is erased: a deleted change is hidden and read-only. */
  openArchiveChange(id: string, archive: boolean): void;
  /** Adds or replaces an application's GitHub repositories and token (PR assurance). */
  openConnectGitHub(id: string): void;
  /** Proposes a new obligation, or revises the one with this id. */
  openObligation(id?: string): void;
  openReview(id: string, action: ReviewAction): void;
  showObligationHistory(id: string): Promise<void>;
  /** Approve or revise the verification plan (one check, or the two-check form when checks are listed). */
  openPlan(): void;
  openRequestAssessment(): void;
  showAssessment(id: string): Promise<void>;
  /** Removes a React dialog; the shell's closeDialog() calls it before it empties the dialog element. */
  unmountDialog(): void;
}

/**
 * The workspace screens, drawn from the shell's saved workspace summary, and the change and assurance
 * dialogs. Rendering is synchronous. Buttons carry data-action attributes; the shell's click handler
 * calls the matching opener here.
 */
export function createWorkspaceUI(bridge: WorkspaceBridge): WorkspaceUI {
  const { S, shell, can, api } = bridge;
  const workspace = () => S.workspace as unknown as WorkspaceSummary;
  const roles = (): Roles => ({ author: can('AUTHOR'), authority: can('POLICY_AUTHORITY') });
  const state = S as ShellState & { change: ChangeView['change']; session: { email: unknown }; tab?: string };

  const openForm = (render: (env: DialogEnvironment) => ReactNode, active?: ActiveCheck) => openFormDialog(bridge, render, active);
  /** Resolution items can be tracked when the workflow is on and the person is an Author or Policy Authority. */
  const capabilityOn = (name: string) => !!(S.workspace as { capabilities?: Record<string, unknown> } | null)?.capabilities?.[name];
  const canTrack = () => !!(S.workspace as { capabilities?: Record<string, unknown> } | null)?.capabilities?.['resolutionWorkflow'] && (can('AUTHOR') || can('POLICY_AUTHORITY'));
  /** Reads for the application page's pull-request panels. */
  const sources = { api, viewContext: bridge.viewContext };
  const obligation = (id: string) => state.change.obligations.find(candidate => candidate.id === id);

  return {
    showOverview() {
      shell(<OverviewPage workspace={activeWorkspace(workspace())} registry={workspace()} roles={roles()} />, 'overview', 'Workspace');
    },
    showApplication(id) {
      const app = workspace().applications.find(candidate => candidate.id === id);
      if (!app) throw new Error('Application not found.');
      shell(<ApplicationPage app={app} workspace={workspace()} roles={roles()} sources={sources} />, 'overview', String(app.name));
    },
    showChanges() {
      shell(<ChangesPage workspace={activeWorkspace(workspace())} deleted={deletedChanges(workspace())} roles={roles()} />, 'changes', 'Changes');
    },
    showActivity() {
      shell(<ActivityPage workspace={workspace()} />, 'activity', 'Activity');
    },
    showChange(resolutionEnabled) {
      const shellState = S as unknown as { change: ChangeView['change']; session: ChangeView['session']; tab: string; obligationsOpen?: boolean; selectedPull?: number | null; runs: ChangeView['runs']; assuranceContext: ChangeView['context']; assuranceError: string | null; changeOrigin?: string; sources?: ChangeView['sources'] | null; sourceError?: string | null; pulls?: ChangeView['pulls'] | null; resolutions?: ResolutionPage | null; resolutionError?: string | null };
      // A deleted change is read-only: nothing on its page offers an edit, a review or a run, only Restore (canManage).
      const manage = roles(), deleted = !!state.change.archived;
      const view: ChangeView = {
        change: state.change, workspace: workspace() as ChangeView['workspace'], session: shellState.session, roles: deleted ? { author: false, authority: false } : manage, canManage: manage.author || manage.authority, tab: shellState.tab, obligationsOpen: !!shellState.obligationsOpen, selectedPull: shellState.selectedPull ?? null,
        origin: shellState.changeOrigin ?? '', runs: shellState.runs, context: shellState.assuranceContext, assuranceError: shellState.assuranceError,
        sources: shellState.sources ?? [], sourceError: shellState.sourceError ?? null, pulls: shellState.pulls ?? NO_PULLS,
        resolution: resolutionEnabled ? { resolutions: shellState.resolutions ?? null, resolutionError: shellState.resolutionError ?? null, runs: shellState.runs as never, canTrack: canTrack() } : null
      };
      shell(<ChangePage view={view} api={api} />, 'changes', String(shellState.change.title));
    },
    openNewApplication() {
      // With the obligation workflow on, registration is a full page: six integrations, each checked before saving.
      if (capabilityOn('obligationWorkflow')) { location.hash = '#/register-application'; return; }
      openForm(env => <NewApplicationDialog env={env} api={api} github={capabilityOn('prAssurance')} />);
    },
    openNewChange(applicationId = '') {
      // With the obligation workflow on, a change for a known application is captured on its own page (Jira or form).
      if (applicationId && capabilityOn('obligationWorkflow')) { location.hash = `#/applications/${applicationId}/capture-change`; return; }
      const active = bridge.viewContext();
      openForm(env => <NewChangeDialog env={env} api={api} applications={activeWorkspace(workspace()).applications} selected={applicationId} openObligations={() => { if (active()) state.tab = 'obligations'; }} />, active);
    },
    openArchiveApplication(id, archive) {
      const app = workspace().applications.find(candidate => candidate.id === id);
      if (!app) return;
      openForm(env => <ArchiveApplicationDialog env={env} api={api} application={app} archive={archive} />);
    },
    openArchiveChange(id, archive) {
      const target = state.change?.id === id ? state.change : workspace().changes.find(candidate => candidate.id === id);
      if (!target) return;
      openForm(env => <ArchiveChangeDialog env={env} api={api} change={target} archive={archive} />);
    },
    openConnectGitHub(id) {
      const app = workspace().applications.find(candidate => candidate.id === id);
      if (!app) return;
      openForm(env => <ConnectGitHubDialog env={env} api={api} application={app as never} />);
    },
    openObligation(id) {
      const change = state.change, existing = id ? obligation(id) ?? null : null;
      openForm(env => <ObligationDialog env={env} api={api} change={change} obligation={existing} />);
    },
    openReview(id, action) {
      const change = state.change, target = obligation(id);
      if (!target) return;
      const own = [target.proposedBy, target.lastEditedBy].includes(state.session.email);
      openForm(env => <ReviewDialog env={env} api={api} change={change} obligation={target} action={action} own={own} />);
    },
    async showObligationHistory(id) {
      const active = bridge.viewContext(), dialog = bridge.nextDialog();
      const events = await api(`/api/obligations/${obligation(id)?.id}/history`) as HistoryEvent[];
      if (!active() || dialog !== bridge.dialogGeneration()) return;
      dialogHost.show(<HistoryDialog events={events} close={bridge.closeDialog} />);
    },
    openPlan() {
      const change = state.change, context = (S as unknown as { assuranceContext: PlanContext }).assuranceContext;
      const accepted = change.obligations.filter(candidate => candidate.reviewStatus === 'ACCEPTED');
      if (!accepted.length) { bridge.toast('Accept an obligation before mapping a verifier.'); return; }
      const checks = context.checks;
      if (checks?.length) openForm(env => <MultiPlanDialog env={env} api={api} context={{ ...context, checks: checks as readonly PlanCheck[] }} accepted={accepted} />);
      else openForm(env => <SinglePlanDialog env={env} api={api} change={change} context={context} accepted={accepted} />);
    },
    openRequestAssessment() {
      const active = bridge.viewContext(), change = state.change, context = (S as unknown as { assuranceContext: PlanContext | null }).assuranceContext;
      const requestKey = crypto.randomUUID();
      if (!context?.plan?.current) return;
      openForm(env => <RequestAssessmentDialog env={env} api={api} change={change} context={context} requestKey={requestKey} openAssurance={() => { if (active()) state.tab = 'assurance'; }} />, active);
    },
    async showAssessment(id) {
      const active = bridge.viewContext(), dialog = bridge.nextDialog();
      const record = await api(`/api/assessments/${id}`) as AssessmentCase;
      if (!active() || dialog !== bridge.dialogGeneration()) return;
      dialogHost.show(<AssessmentCaseDialog record={record} close={bridge.closeDialog} resolution={bridge.resolutionEnabled?.() ? { canTrack: canTrack() } : null} />);
    },
    unmountDialog: dialogHost.unmount
  };
}
