import { RegistrationPage } from './RegistrationPage';
import { CapturePage } from './CapturePage';
import type { Api, Shell, ShellState } from '../shell-contract';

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
  /** Capture New Change for one application (from Jira or the form). */
  showCapture(applicationId: string): Promise<void>;
}

/** Obligation workflow: registering an application with its checked, encrypted integrations. */
export function createRegistrationUI(bridge: RegistrationBridge): RegistrationUI {
  return {
    async show() {
      bridge.shell(<RegistrationPage api={bridge.api} onRegistered={async id => {
        await bridge.refresh();
        bridge.toast('Application registered. Its credentials are stored encrypted.');
        location.hash = `#/applications/${id}`;
      }} />, 'applications', 'Register application');
    },
    async showCapture(applicationId) {
      const applications = (bridge.S.workspace as { applications?: readonly { id: string; name?: unknown }[] } | null | undefined)?.applications ?? [];
      const name = String(applications.find(a => a.id === applicationId)?.name ?? 'this application');
      bridge.shell(<CapturePage api={bridge.api} applicationId={applicationId} applicationName={name} onCreated={async changeId => {
        await bridge.refresh();
        bridge.toast('Change captured.');
        location.hash = `#/changes/${changeId}`;
      }} />, 'changes', 'Capture new change');
    },
  };
}
