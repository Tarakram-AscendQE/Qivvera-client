import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { ANSWER } from './conflict-model';
import type { Answer, Conflict, NewAnswer } from './conflict-model';
import { TestLink } from './TestLink';

/** What follows each choice. The recommendation is the page's own and always the same: a model never sets it. */
const FOLLOWS: Record<Answer, (q: Conflict) => string> = {
  TEST_WRONG: () => 'Recommended: the obligation was reviewed and frozen, so a test has to follow it. The test must then be changed; until it is, the obligation counts as not fully tested.',
  OBLIGATION_WRONG: () => 'The frozen set then needs a new version. Qivvera cannot make one yet, so a plan with this obligation cannot be approved.',
  NO_CONFLICT: q => (q.afterFailure ? 'The test stays as it is, and its failure counts.' : 'The test is used as it is.'),
};
const CHOICES = Object.keys(FOLLOWS) as Answer[];

function AnswerForm({ question, busy, onAnswer }: { question: Conflict; busy: boolean; onAnswer: (answer: NewAnswer) => void }) {
  const name = useId();
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [checks, setChecks] = useState<'ALL' | 'PART' | null>(null);
  const [reason, setReason] = useState('');
  const asksChecks = answer === 'NO_CONFLICT' && !question.afterFailure;
  const ready = answer !== null && (!asksChecks || checks !== null);
  return (
    <form className="pl-form" onSubmit={event => { event.preventDefault(); if (ready && !busy) onAnswer({ answer, checks: asksChecks ? checks : null, reason: reason.trim(), after: question.answers.length }); }}>
      <fieldset><legend>Which one is right?</legend>
        {CHOICES.map(choice => (
          <label key={choice} className="pl-pick"><input type="radio" name={`${name}-answer`} checked={answer === choice} disabled={busy} onChange={() => setAnswer(choice)} />
            <span>{ANSWER[choice]}<span className="small muted pl-where"> {FOLLOWS[choice](question)}</span></span></label>))}
      </fieldset>
      {asksChecks ? <fieldset><legend>How much of the obligation does the test check?</legend>
        {([['ALL', 'All of it'], ['PART', 'Part of it']] as const).map(([value, label]) => (
          <label key={value} className="pl-pick"><input type="radio" name={`${name}-checks`} checked={checks === value} disabled={busy} onChange={() => setChecks(value)} /><span>{label}</span></label>))}
      </fieldset> : null}
      <div className="form-field"><label htmlFor={`${name}-why`}>Reason (optional)</label>
        <textarea id={`${name}-why`} rows={2} maxLength={500} value={reason} disabled={busy} onChange={event => setReason(event.currentTarget.value)} /></div>
      <div className="form-actions"><button type="submit" className="button primary" disabled={busy || !ready}>{busy ? 'Saving…' : 'Save the answer'}</button></div>
    </form>
  );
}

/**
 * One question to the Author: a test and its obligation side by side, where they disagree, and which one to follow (D30). What was chosen
 * and typed stays when saving fails. `note` says what an answer does where it is shown.
 */
export function ConflictQuestion({ question, repository, canAnswer, busy, onAnswer, note }: {
  question: Conflict; repository: string | null; canAnswer: boolean; busy: boolean; onAnswer: (answer: NewAnswer) => void; note?: ReactNode;
}) {
  const heading = useId(), last = question.answers.at(-1);
  const form = canAnswer ? <AnswerForm key={question.answers.length} question={question} busy={busy} onAnswer={onAnswer} /> : null;
  return (
    <div className="cq" role="group" aria-labelledby={heading}>
      <h5 id={heading}><span className={`pill ${last ? 'tone-draft' : 'tone-waiting'}`}>{last ? 'Answered' : 'Question'}</span> The test “{question.title}” disagrees with this obligation</h5>
      <div className="cq-texts">
        <div><p className="cq-who">{question.policy ? `The policy ${question.policy} says` : 'The obligation says'}</p><blockquote>{question.obligationQuote}</blockquote></div>
        <div><p className="cq-who">The test expects</p><pre className="cv-quote" tabIndex={0} aria-label="The line of the test"><code>{question.testQuote}</code></pre>
          <p className="small"><TestLink repository={repository} commit={question.automationCommit} path={question.path} line={question.startLine} /></p></div>
      </div>
      <p className="small">{question.reason} <span className="muted">Found by the AI analyst. Both texts were checked to be exact.</span></p>
      {last ? <p><strong>{ANSWER[last.answer]}</strong>{last.checks ? ` (it checks ${last.checks === 'ALL' ? 'all' : 'part'} of it)` : ''}: {last.by} answered on <time dateTime={last.at}>{new Date(last.at).toLocaleString()}</time>.
        {last.reason ? ` “${last.reason}”` : ''}</p> : null}
      {note ? <p className="small">{note}</p> : null}
      {!last && !canAnswer ? <p className="small">An Author of this application answers this.</p> : null}
      {last && form ? <details className="vf-file"><summary>Change the answer</summary>{form}</details> : form}
    </div>
  );
}
