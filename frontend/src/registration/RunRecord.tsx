import { TestLink } from './PlanRecord';
import { OUTCOMES, testsFor, worstFirst } from './run-model';
import type { Outcome, RunDetail, RunLine, TestResult, TestTime } from './run-model';
import { Mark, Strip } from './VerificationProgress';
import type { MarkName } from './VerificationProgress';

export const OUTCOME: Record<Outcome, { word: string; tone: string; mark: MarkName; cell: string }> = {
  FAILED_AT_CHECK: { word: 'Failed at its check', tone: 'tone-not-ready', mark: 'remove', cell: 'missing' },
  DID_NOT_REACH: { word: 'Did not reach its check', tone: 'tone-waiting', mark: 'stop', cell: 'open' },
  MISSING: { word: 'Missing', tone: 'tone-waiting', mark: 'stop', cell: 'open' },
  SKIPPED: { word: 'Skipped', tone: 'tone-waiting', mark: 'stop', cell: 'open' },
  PASSED: { word: 'Passed', tone: 'tone-ready', mark: 'done', cell: 'linked' },
};
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** What one time running a test left behind. The messages come from the test: shown as plain text, never as markup. */
function Messages({ time }: { time: TestTime }) {
  return (
    <>
      {time.reason ? <p className="small">{time.reason}</p> : null}
      {time.errors.map((e, i) => (
        <div key={i}>
          <p className="small"><strong>{e.check ? 'The check that failed' : 'Error'}</strong>{e.path ? <>, at {e.path}{e.line === null ? '' : `, line ${e.line}`}</> : null}</p>
          <pre className="cv-quote" role="group" tabIndex={0} aria-label="Message of the test">{e.message}{e.cut ? '\n… (cut)' : ''}</pre>
        </div>))}
      {time.moreErrors ? <p className="small">{time.moreErrors} more {time.moreErrors === 1 ? 'error is' : 'errors are'} in the GitHub run.</p> : null}
    </>
  );
}

function Result({ run, test }: { run: RunDetail; test: TestResult }) {
  const { word, tone, mark } = OUTCOME[test.outcome], worst = test.times[0];
  return (
    <li className="cv-test">
      <p className="cv-status"><span className={`pill ${tone}`}><Mark name={mark} />{word}</span><strong>{test.title}</strong></p>
      <p className="small"><TestLink repository={run.automationRepository} commit={run.automationCommit} path={test.path} line={test.line} />{worst ? `, ${seconds(worst.durationMs)}` : null}</p>
      {worst ? <Messages time={worst} /> : <p className="small">The run gave no result for it.</p>}
      {test.times.length > 1 ? <p className="small">It ran {test.times.length} times and the worst one counts: {test.times.map(t => `${OUTCOME[t.outcome].word.toLowerCase()} (${[t.project, `try ${t.attempt}`].filter(Boolean).join(', ')})`).join('; ')}.</p> : null}
    </li>
  );
}

function whyNoTest({ action, mode }: RunLine): string {
  if (action === 'WRITE') return 'a new test has to be written';
  if (action === 'UPDATE' && mode === 'REPLACE') return 'its test is outdated and has to be replaced';
  return action === 'GAP' ? 'the plan leaves it as a gap' : 'its tests are marked so that they do not run';
}

/** What a completed run found: failures first, by obligation. It says what the tests did, never whether the change is ready. */
export function RunRecord({ run }: { run: RunDetail }) {
  const { results } = run;
  if (!results) return null;
  const environment = results.tests.find(t => t.environment);
  const errors = results.errors.length ? <div><h3 className="vf-earlier">Errors outside the tests</h3>{results.errors.map((e, i) => <pre key={i} className="cv-quote" role="group" tabIndex={0} aria-label="Error outside the tests">{e}</pre>)}</div> : null;
  if (!results.counts) return (
    <>
      <p><strong>{results.problem}</strong></p>
      {environment ? <ul className="pl-tests"><Result run={run} test={environment} /></ul> : null}
      {errors}
    </>
  );
  const rank = (tests: readonly TestResult[]) => OUTCOMES.indexOf(tests[0]!.outcome);
  const lines = run.lines.map(line => ({ line, tests: testsFor(line, results.tests) }));
  const ran = lines.filter(l => l.tests.length).sort((a, b) => rank(a.tests) - rank(b.tests)), notRun = lines.filter(l => !l.tests.length);
  const suggested = worstFirst(results.tests.filter(t => !t.planned && !t.environment)), warnings = suggested.filter(t => t.outcome !== 'PASSED').length;
  return (
    <>
      <Strip cells={worstFirst(results.tests.filter(t => t.planned)).map(t => ({ key: `${t.line} ${t.path}`, tone: OUTCOME[t.outcome].cell }))} />
      <ul className="cv-items">{ran.map(({ line, tests }) => (
        <li key={line.obligationId} className="cv-item">
          <h4>{line.title}</h4>
          {line.action === 'UPDATE' ? <p className="small">These tests check only part of it. The plan says to extend them.</p> : null}
          <ul className="pl-tests">{tests.map(t => <Result key={`${t.line} ${t.path}`} run={run} test={t} />)}</ul>
        </li>))}</ul>
      {notRun.length ? <div className="pl-blocked"><h3>No test ran for {notRun.length === 1 ? 'this obligation' : `these ${notRun.length} obligations`}</h3>
        <ul>{notRun.map(({ line }) => <li key={line.obligationId}>{line.title}: {whyNoTest(line)}.</li>)}</ul></div> : null}
      {suggested.length ? (
        <details className="vf-file" open={warnings > 0}><summary>Suggested tests: {warnings ? `${warnings} of ${suggested.length} did not pass` : `all ${suggested.length} passed`}</summary>
          <p className="small">Nobody has judged what these check. A failure here is a warning; it never decides the result.</p>
          <ul className="pl-tests">{suggested.map(t => <Result key={`${t.line} ${t.path}`} run={run} test={t} />)}</ul></details>) : null}
      {errors}
      {environment ? <p className="small muted">The check that the right commit was running passed.</p> : null}
    </>
  );
}
