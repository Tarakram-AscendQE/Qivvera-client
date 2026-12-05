import { RegistrationPage } from './RegistrationPage';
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
  };
}
