import { useState } from 'react';
import { ConflictQuestion } from './ConflictQuestion';
import type { Conflict, NewAnswer } from './conflict-model';
import { failuresByTest, isAbout, runWords } from './result-model';
import type { Comparison, Failure, ResultBody, ResultItem, ResultsData } from './result-model';
import { TestLink } from './TestLink';

/** What can be done about a failed test, in the newest result only (D30). An earlier result is read as it was stored. */
export interface Asking extends Pick<ResultsData, 'conflicts' | 'checks' | 'canAnswer' | 'ask'> {
  readonly busy: boolean;
  readonly onAsk: (failure: Failure, obligationId: string) => void;
  readonly onAnswer: (question: Conflict, answer: NewAnswer) => void;
}

/** An Author has the test compared with its obligation. What is sent, and to which model, is confirmed each time. */
function Compare({ failure, ask, again, busy, onAsk }: { failure: Failure; ask: NonNullable<Asking['ask']>; again: boolean; busy: boolean; onAsk: () => void }) {
  const [ticked, setTicked] = useState(false);
  return (
    <details className="vf-file" open={again}><summary>{again ? 'Compare it again' : 'Is it the test that is wrong?'}<span className="sr-only"> ({failure.title})</span></summary>
      <p className="small">A test can fail because it expects something else than the obligation says. The AI analyst can compare the two. It is not told that the test failed.
        If they disagree, you decide which one is right. If they do not, that is final for this test at this commit, and its failure counts.</p>
      {ask.blocked ? <p className="small"><strong>{ask.blocked}</strong></p> : <>
        <label className="acknowledge"><input type="checkbox" checked={ticked} disabled={busy} onChange={event => setTicked(event.currentTarget.checked)} />
          <span>Send this obligation with its policies&apos; text, and the code of this test and the helpers it calls, to <strong>{ask.model}</strong> (the application&apos;s OpenRouter key).
            Test code is sent as written, including anything its authors put in it.</span></label>
        <div className="form-actions"><button type="button" className="button" disabled={busy || !ticked} onClick={onAsk}>{busy ? 'Working…' : 'Compare them'}</button></div>
      </>}
    </details>
  );
}

/** Where the comparison of one failed test stands. */
function stateOf(check: Comparison): string {
  if (check.status === 'DONE') return 'Compared with this obligation: they do not disagree. The failure counts, and that is final for this test at this commit.';
  if (check.timedOut) return 'It was compared with this obligation, but there was no answer for 15 minutes.';
  return check.status === 'RUNNING' ? `The test is being compared with this obligation. ${check.askedBy} asked for it.` : `It could not be compared with this obligation. ${check.failureMessage ?? ''}`;
}

/** The one place on the page for what an Author can do about this failure: the question, where the comparison stands, or the offer to compare. */
function Next({ failure, obligationId, repository, asking }: { failure: Failure; obligationId: string; repository: string; asking: Asking }) {
  const question = asking.conflicts.filter(q => isAbout(failure, obligationId, q, q.startLine)), check = asking.checks.filter(k => isAbout(failure, obligationId, k, k.line)).at(-1);
  if (question.length) {
    return <>{question.map(q => (q.afterFailure
      ? <ConflictQuestion key={q.id} question={q} repository={repository} canAnswer={asking.canAnswer} busy={asking.busy} onAnswer={answer => asking.onAnswer(q, answer)}
        note={q.answers.length ? undefined : 'An answer that changes the result gives the next one at once. It never makes the change READY by itself.'} />
      : <p key={q.id} className="small">The coverage check found that this test disagrees with the obligation. That question is in the verification plan above.</p>))}</>;
  }
  const over = !check || check.status === 'FAILED' || check.timedOut;
  return (
    <>
      <p className="small rn-notice" role="status">{check ? stateOf(check) : ''}</p>
      {over && asking.ask && !failure.conflictId ? <Compare key={check?.id ?? 'first'} failure={failure} ask={asking.ask} again={!!check} busy={asking.busy} onAsk={() => asking.onAsk(failure, obligationId)} /> : null}
    </>
  );
}

/** What found the obligation broken. The message comes from the test: shown as plain text, never as markup. */
export function FailedTests({ body, item, asking }: { body: ResultBody; item: ResultItem; asking: Asking | null }) {
  const found = failuresByTest(item.failures), now = new Set(item.failures.filter(f => f.runNumber === body.run.number).map(f => `${f.path} ${f.title}`));
  const erased = found.some(({ newest }) => !newest.conflictId && !now.has(`${newest.path} ${newest.title}`));
  return (
    <>
      <ul className="pl-tests">{found.map(({ key, newest, runs }) => (
        <li key={key} className="cv-test">
          <p><strong>{newest.title}</strong> failed at its check in {runWords(runs)}.{newest.conflictId ? <strong> Does not count: the test is wrong.</strong> : null}</p>
          <p className="small"><TestLink repository={body.run.automationRepository} commit={newest.automationCommit} path={newest.path} line={newest.line} />
            {newest.at?.path ? <>. The check that failed is at {newest.at.path}{newest.at.line === null ? '' : `, line ${newest.at.line}`}.</> : null}</p>
          <pre className="cv-quote" role="group" tabIndex={0} aria-label="Message of the test">{newest.message}{newest.cut ? '\n… (cut)' : ''}</pre>
          {asking ? <Next failure={newest} obligationId={item.obligationId} repository={body.run.automationRepository} asking={asking} /> : null}
        </li>))}</ul>
      {erased ? <p className="small"><strong>A later pass does not erase a failure at the same commit.</strong></p> : null}
    </>
  );
}
