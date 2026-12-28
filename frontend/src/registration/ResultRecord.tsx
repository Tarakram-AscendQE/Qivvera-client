import { ConflictQuestion } from './ConflictQuestion';
import { TestLink } from './TestLink';
import { byUrgency, failuresByTest, runWords } from './result-model';
import type { ResultBody, ResultItem, ResultTest, State, Why } from './result-model';
import { OUTCOME } from './RunRecord';
import { Mark, Strip } from './VerificationProgress';
import type { MarkName } from './VerificationProgress';

const STATE: Record<State, { word: string; tone: string; mark: MarkName; cell: string }> = {
  VIOLATED: { word: 'Broken', tone: 'tone-not-ready', mark: 'remove', cell: 'missing' },
  INSUFFICIENT: { word: 'Not fully tested', tone: 'tone-waiting', mark: 'stop', cell: 'open' },
  NOT_ASSESSED: { word: 'Could not be checked', tone: 'tone-waiting', mark: 'stop', cell: 'open' },
  SUPPORTED: { word: 'Holds', tone: 'tone-ready', mark: 'done', cell: 'linked' },
};
/** Why an obligation has its state, and what to do about it. The server decides which one; the words are here. */
const WHY: Record<Why, { because: string; next: string }> = {
  PASSED: { because: 'Its approved tests check all of it, and they passed.', next: '' },
  FAILED: { because: 'A test found that the application does not do this.', next: 'Fix the application. The new commit then needs a new evaluation. If it is the test that is wrong, that cannot be recorded here yet.' },
  COULD_NOT_RUN: { because: 'A test of it did not get as far as its check.', next: 'Look at the run on GitHub to see why, then run the tests again.' },
  RUN_DOES_NOT_COUNT: { because: 'The run could not confirm that the right commit was being tested, so no test of it counts.', next: 'Check the test environment, then run the tests again.' },
  NO_TEST: { because: 'No test checks it.', next: 'Write a test, check coverage again and approve the new plan.' },
  NO_TEST_RAN: { because: 'Its tests are marked so that they do not run.', next: 'Take the mark off in the automation repository, then check coverage again.' },
  PART_ONLY: { because: 'Its tests passed, but they check only part of it.', next: 'Extend a test, then check coverage again. If they check all of it together, an Author can say so in the plan.' },
  TEST_OUTDATED: { because: 'Its test is outdated: it checks something else than what is required now.', next: 'Replace the test, then check coverage again.' },
  TEST_WRONG: { because: 'A test of it is wrong, so it does not count. The obligation cannot hold while that test is still there.', next: 'Change the test in the automation repository so that it checks what the obligation says. Then check coverage again, approve the new plan and run it.' },
  OBLIGATION_WRONG: { because: 'An Author said that the obligation itself is wrong.', next: 'The frozen set needs a new version with the corrected obligation. Qivvera cannot make one yet.' },
};

function Tested({ body, test }: { body: ResultBody; test: ResultTest }) {
  const look = test.outcome ? OUTCOME[test.outcome] : { word: 'Did not run', tone: 'tone-draft', mark: 'stop' as const };
  return (
    <li className="cv-test">
      <p className="cv-status"><span className={`pill ${look.tone}`}><Mark name={look.mark} />{look.word}</span><strong>{test.title}</strong></p>
      {test.conflictId ? <p className="small"><strong>Does not count: the test is wrong.</strong></p> : null}
      <p className="small">{test.outcome ? `In run ${body.run.number}. ` : ''}Checks {test.checks === 'ALL' ? 'all' : 'part'} of it. <TestLink repository={body.run.automationRepository} commit={body.pins.automationCommit} path={test.path} line={test.line} /></p>
      {test.reason ? <p className="small">{test.reason}</p> : null}
    </li>
  );
}

/** What found the obligation broken. The message comes from the test: shown as plain text, never as markup. */
function Failures({ body, item }: { body: ResultBody; item: ResultItem }) {
  const found = failuresByTest(item.failures), erased = found.some(({ newest, runs }) => !newest.conflictId && !runs.includes(body.run.number));
  return (
    <>
      <ul className="pl-tests">{found.map(({ newest, runs }) => (
        <li key={`${newest.path} ${newest.title}`} className="cv-test">
          <p><strong>{newest.title}</strong> failed at its check in {runWords(runs)}.{newest.conflictId ? <strong> Does not count: the test is wrong.</strong> : null}</p>
          <p className="small"><TestLink repository={body.run.automationRepository} commit={newest.automationCommit} path={newest.path} line={newest.line} />
            {newest.at?.path ? <>. The check that failed is at {newest.at.path}{newest.at.line === null ? '' : `, line ${newest.at.line}`}.</> : null}</p>
          <pre className="cv-quote" role="group" tabIndex={0} aria-label="Message of the test">{newest.message}{newest.cut ? '\n… (cut)' : ''}</pre>
        </li>))}</ul>
      {erased ? <p className="small"><strong>A later pass does not erase a failure at the same commit.</strong></p> : null}
    </>
  );
}

function Item({ body, item }: { body: ResultBody; item: ResultItem }) {
  const { word, tone, mark } = STATE[item.state], { because, next } = WHY[item.why];
  const failed = new Set(item.failures.map(f => `${f.path} ${f.title}`)), others = item.tests.filter(t => t.outcome !== 'FAILED_AT_CHECK' || !failed.has(`${t.path} ${t.title}`));
  return (
    <li className="cv-item">
      <h4>{item.title}</h4>
      <p className="small muted">{item.statement}</p>
      <p className="cv-status"><span className={`pill ${tone}`}><Mark name={mark} />{word}</span><span>{because}</span></p>
      {item.failures.length ? <Failures body={body} item={item} /> : null}
      {others.length ? <ul className="pl-tests">{others.map(t => <Tested key={`${t.line} ${t.path}`} body={body} test={t} />)}</ul> : null}
      {body.conflicts.filter(q => q.obligationId === item.obligationId).map(({ answer, ...q }) => <ConflictQuestion key={q.id} question={{ ...q, answers: [answer] }} repository={body.run.automationRepository} canAnswer={false} busy={false} onAnswer={() => {}} />)}
      {next ? <p className="rs-next"><strong>What to do:</strong> {next}</p> : null}
      <p className="small muted">{item.policies.length ? <>Policy: {item.policies.map(p => p.policyObligationId).join(', ')}. </> : 'It has no policy. '}
        {item.severityStated ? `Severity: ${item.severity}.` : 'Counts as critical, because a policy states no severity.'}</p>
    </li>
  );
}

/** One result, as it was stored: every accepted obligation once, what stands in the way of READY first. */
export function ResultRecord({ body }: { body: ResultBody }) {
  const items = byUrgency(body), open = items.filter(i => i.state !== 'SUPPORTED'), holds = items.filter(i => i.state === 'SUPPORTED');
  const list = (shown: readonly ResultItem[]) => <ul className="cv-items">{shown.map(item => <Item key={item.obligationId} body={body} item={item} />)}</ul>;
  return (
    <>
      <Strip cells={items.map(i => ({ key: i.obligationId, tone: STATE[i.state].cell }))} />
      <p className="small muted">For commit <code>{body.pins.headSha.slice(0, 7)}</code>, from run {body.run.number} with version {body.plan.version} of the plan, approved by {body.plan.approvedBy}.
        {body.run.githubUrl ? <> <a href={body.run.githubUrl} target="_blank" rel="noreferrer">Open run {body.run.number} on GitHub</a></> : null}</p>
      {body.damagedRuns.length ? <p className="small"><strong>The stored evidence of {runWords(body.damagedRuns)} is damaged or missing.</strong> What {body.damagedRuns.length === 1 ? 'it' : 'they'} found cannot be read, so this commit cannot be READY.</p> : null}
      {open.length ? list(open) : null}
      {holds.length ? <details className="vf-file" open={!open.length}><summary>{holds.length === 1 ? '1 obligation holds' : `${holds.length} obligations hold`}</summary>{list(holds)}</details> : null}
      {body.warnings.length ? (
        <details className="vf-file"><summary>{body.warnings.length === 1 ? '1 suggested test did not pass' : `${body.warnings.length} suggested tests did not pass`}</summary>
          <p className="small">Nobody has judged what these check. This is a warning; it never decides the result.</p>
          <ul className="pl-changes">{body.warnings.map(w => <li key={`${w.line} ${w.path}`} className="small">{w.title}: {OUTCOME[w.outcome].word.toLowerCase()}. <TestLink repository={body.run.automationRepository} commit={body.pins.automationCommit} path={w.path} line={w.line} /></li>)}</ul></details>) : null}
    </>
  );
}
