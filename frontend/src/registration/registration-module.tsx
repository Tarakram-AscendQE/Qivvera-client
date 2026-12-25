import { RegistrationPage, savedForm, type SavedIntegration } from './RegistrationPage';
import { EditApplicationPage } from './EditApplicationPage';
import type { EmbeddingConsent } from './EmbeddingConsentSection';
import { CapturePage } from './CapturePage';
import { PullsPage, type PullsData } from './PullsPage';
import { ChangePullPage, type ChangePullChange } from './ChangePullPage';
import { EvaluationPage, type EvaluationData } from './EvaluationPage';
import { ReviewPage, type ReviewData } from './ReviewPage';
import { NotificationsPage, type NotificationsData } from './NotificationsPage';
import { FreezePanel, FrozenSetPage, type FrozenSetData } from './FrozenSetPage';
import type { Api, Shell, ShellState } from '../shell-contract';
import { BackLink } from '../shared/BackLink';

export interface RegistrationBridge {
  readonly S: ShellState;
  readonly api: Api;
  readonly shell: Shell;
  /** Re-reads the workspace summary, so the new application is known before its page opens. */
  readonly refresh: () => Promise<void>;
  readonly toast: (text: string) => void;
}

export interface RegistrationUI {
  show(): Promise<void>;
  /** Edit application: the registration form filled in with the saved details. Authors of the application only. */
  showEdit(applicationId: string): Promise<void>;
  /** Capture New Change for one application (from Jira or the form). */
  showCapture(applicationId: string): Promise<void>;
  /** Open pull requests of the application's development repository, and Evaluate. */
  showPulls(applicationId: string, fromChangeId?: string): Promise<void>;
  /** One pull request opened from a change: its dynamic flow for that change (evaluate → review → freeze). */
  showChangePull(change: ChangePullChange, number: number): Promise<void>;
  /** One evaluation's progress. */
  showEvaluation(evaluationId: string): Promise<void>;
  /** Authority review of one evaluation's obligations. */
  showReview(evaluationId: string): Promise<void>;
  /** The signed-in person's notifications. */
  showNotifications(): Promise<void>;
  /** One frozen obligation set. */
  showFrozenSet(setId: string): Promise<void>;
}

/** The standing EMBEDDING consent from GET …/integrations, or null when there is none or it is not in the expected shape. */
function embeddingConsentOf(value: unknown): EmbeddingConsent | null {
  if (!value || typeof value !== 'object') return null;
  const { provider, model, confirmedBy, confirmedAt } = value as Record<string, unknown>;
  return typeof provider === 'string' && typeof model === 'string' && typeof confirmedBy === 'string' && typeof confirmedAt === 'string'
    ? { provider, model, confirmedBy, confirmedAt } : null;
}

/** Obligation workflow: registering an application with its checked, encrypted integrations. */
export function createRegistrationUI(bridge: RegistrationBridge): RegistrationUI {
  return {
    async show() {
      bridge.shell(<RegistrationPage api={bridge.api} onRegistered={async id => {
        await bridge.refresh();
        bridge.toast('Application registered. Its credentials are stored encrypted.');
        location.hash = `#/applications/${id}`;
      }} />, 'overview', 'Register Application');
    },
    async showEdit(applicationId) {
      const hash = location.hash;
      const [application, saved] = await Promise.all([bridge.api(`/api/applications/${applicationId}`), bridge.api(`/api/applications/${applicationId}/integrations`)]) as
        [{ name?: unknown; description?: unknown }, { archived?: unknown; myRoles?: unknown; integrations?: readonly SavedIntegration[]; embeddingConsent?: unknown }];
      if (location.hash !== hash) return; // a newer route started while these were read
      const name = String(application.name ?? ''), title = 'Edit application';
      const notice = (message: string) => bridge.shell(<section className="panel"><div className="empty"><h2>{title}</h2><p>{message}</p>
        <BackLink className="button" href={`#/applications/${applicationId}`} to={name} /></div></section>, 'overview', title);
      if (!Array.isArray(saved.myRoles) || !saved.myRoles.includes('AUTHOR')) return notice('Only an Author of this application can edit it.');
      if (saved.archived === true) return notice('This application is archived. Restore it before editing it.');
      const data = { id: applicationId, name, description: String(application.description ?? ''), form: savedForm(name, String(application.description ?? ''), saved.integrations ?? []),
        embeddingConsent: embeddingConsentOf(saved.embeddingConsent) };
      bridge.shell(<EditApplicationPage key={applicationId} api={bridge.api} data={data} onSaved={async connections => {
        await bridge.refresh();
        bridge.toast(connections ? 'Application updated. Changed connections were checked and saved.' : 'Application updated.');
        location.hash = `#/applications/${applicationId}`;
      }} />, 'overview', title);
    },
    async showCapture(applicationId) {
      const applications = (bridge.S.workspace as { applications?: readonly { id: string; name?: unknown }[] } | null | undefined)?.applications ?? [];
      const name = String(applications.find(a => a.id === applicationId)?.name ?? 'this application');
      bridge.shell(<CapturePage api={bridge.api} applicationId={applicationId} applicationName={name} onCreated={async changeId => {
        await bridge.refresh();
        bridge.toast('Change captured. Choose the pull request that implements it.');
        // A captured change has no pull request yet, so its page opens on choosing one (change/pull-gate.ts).
        location.hash = `#/changes/${changeId}`;
      }} />, 'changes', 'Capture new change request');
    },
    async showPulls(applicationId, fromChangeId) {
      const hash = location.hash;
      const data = await bridge.api(`/api/applications/${applicationId}/pulls`) as PullsData;
      if (location.hash !== hash) return; // a newer route started while GitHub answered
      bridge.shell(<PullsPage api={bridge.api} applicationId={applicationId} fromChangeId={fromChangeId} data={data} onEvaluating={id => { location.hash = `#/evaluations/${id}`; }} />, 'overview', 'Pull requests');
    },
    async showChangePull(change, number) {
      const hash = location.hash;
      // Read live from GitHub: the pull request's current head and its status, so Evaluate binds to the commit shown.
      const data = await bridge.api(`/api/applications/${change.applicationId}/pulls`) as PullsData;
      const evaluationId = data.pulls.find(row => row.number === number)?.evaluationId;
      const evaluation = evaluationId ? await bridge.api(`/api/evaluations/${evaluationId}`) as EvaluationData : null;
      if (location.hash !== hash) return;
      bridge.shell(<ChangePullPage key={`${change.id}-${number}`} api={bridge.api} change={change} number={number} data={data} evaluation={evaluation}
        onEvaluating={id => { location.hash = `#/evaluations/${id}`; }} />, 'changes', `PR #${number}`);
    },
    async showEvaluation(evaluationId) {
      const hash = location.hash;
      // The log first, then the evaluation with its steps: read the other way round (or at the same moment), a step could finish in between and the
      // boxes would show it still working beside a log that says it is done.
      const timeline = await bridge.api(`/api/evaluations/${evaluationId}/events?after=0`) as { events: { seq: number; kind: string; message: string; at: string }[] };
      const evaluation = await bridge.api(`/api/evaluations/${evaluationId}`) as EvaluationData;
      if (location.hash !== hash) return;
      bridge.shell(<EvaluationPage key={evaluationId} api={bridge.api} initial={evaluation} initialEvents={timeline.events} />, 'overview', 'Evaluation');
    },
    async showReview(evaluationId) {
      const hash = location.hash;
      const data = await bridge.api(`/api/evaluations/${evaluationId}/review`) as ReviewData;
      if (location.hash !== hash) return;
      bridge.shell(<ReviewPage key={evaluationId} api={bridge.api} initial={data}
        onFreeze={current => <FreezePanel api={bridge.api} data={current} onFrozen={async setId => { bridge.toast('Obligation set frozen.'); location.hash = `#/frozen-sets/${setId}`; }} />} />,
      'overview', 'Review obligations');
    },
    async showFrozenSet(setId) {
      const hash = location.hash;
      const set = await bridge.api(`/api/frozen-sets/${setId}`) as FrozenSetData;
      if (location.hash !== hash) return;
      bridge.shell(<FrozenSetPage api={bridge.api} set={set} />, 'overview', 'Frozen obligation set');
    },
    async showNotifications() {
      const hash = location.hash;
      const data = await bridge.api('/api/notifications') as NotificationsData;
      if (location.hash !== hash) return;
      bridge.shell(<NotificationsPage api={bridge.api} initial={data} />, 'notifications', 'Notifications');
    },
  };
}
