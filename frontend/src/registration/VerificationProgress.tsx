import type { VerificationRound } from './verification-model';

/** Drawn marks, so a state is told by shape as well as colour. `pathLength` lets CSS draw each one in. */
const PATHS = {
  done: 'M3.5 8.5l3 3 6-7', stop: 'M8 3.5v5.5M8 12v.5', remove: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  wait: 'M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11M8 5.5V8l1.8 1.3', start: 'M5.5 4l6 4-6 4z',
} as const;
export type MarkName = keyof typeof PATHS;
export const Mark = ({ name }: { name: MarkName }) => (
  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d={PATHS[name]} pathLength="24" />
  </svg>
);

type StepState = 'done' | 'current' | 'todo' | 'stopped';
const SPOKEN: Record<StepState, string> = { done: ', done', current: ', now', todo: ', not reached', stopped: ', ended here' };

/** Where this set's verification stands, out of the three things that happen in a round. Read only. */
export function VerificationSteps({ round }: { round: VerificationRound | undefined }) {
  const status = round?.status;
  const dead = status === 'FAILED' || (status === 'RUNNING' && !!round?.timedOut);
  const finished = status === 'PASSED' || status === 'STOPPED';
  const steps: { label: string; state: StepState; here: boolean }[] = [
    { label: 'Read the policies', state: dead ? 'stopped' : !status || status === 'RUNNING' ? 'current' : 'done', here: !status || status === 'RUNNING' || dead },
    { label: 'Author confirms the links', state: finished ? 'done' : status === 'AWAITING_AUTHOR' ? 'current' : 'todo', here: status === 'AWAITING_AUTHOR' },
    { label: status === 'PASSED' ? 'Passed' : status === 'STOPPED' ? 'Stopped: a policy is missing' : 'Result',
      state: status === 'PASSED' ? 'done' : status === 'STOPPED' ? 'stopped' : 'todo', here: finished },
  ];
  return (
    <ol className={`vf-steps${status === 'RUNNING' && !dead ? ' is-running' : ''}`}>
      {steps.map((step, i) => (
        <li key={i} className={`is-${step.state}`} aria-current={step.here ? 'step' : undefined}>
          <span className="vf-dot">{step.state === 'done' ? <Mark name="done" /> : step.state === 'stopped' ? <Mark name="stop" /> : null}</span>
          <span>{step.label}<span className="sr-only">{SPOKEN[step.state]}</span></span>
        </li>))}
    </ol>
  );
}

/** One cell per thing counted: a picture of the counts that the text beside it states. */
export const Strip = ({ cells }: { cells: readonly { key: string; tone: string }[] }) => (
  <span className="vf-strip" aria-hidden="true">{cells.map(cell => <i key={cell.key} data-tone={cell.tone} />)}</span>
);
