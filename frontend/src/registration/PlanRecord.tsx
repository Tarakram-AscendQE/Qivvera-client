import { useState } from 'react';
import { ConflictQuestion } from './ConflictQuestion';
import { ANSWER, isOpen } from './conflict-model';
import type { Conflict, NewAnswer } from './conflict-model';
import { PlanChange } from './PlanChange';
import { placeOf, waits } from './plan-model';
import type { LineAction, NamedTest, Operation, Plan, PlanLine, PlannedTest, Suite } from './plan-model';
import { TestLink } from './TestLink';
import { Mark, Strip } from './VerificationProgress';
import type { MarkName } from './VerificationProgress';

/** In the order somebody has to act on them. */
const ACTION: Record<LineAction, { word: string; tone: string; mark: MarkName; cell: string }> = {
  UNDECIDED: { word: 'Undecided', tone: 'tone-not-ready', mark: 'stop', cell: 'missing' },
  WRITE: { word: 'Write a new test', tone: 'tone-waiting', mark: 'start', cell: 'open' },
  UPDATE: { word: 'Update a test', tone: 'tone-waiting', mark: 'wait', cell: 'open' },
  GAP: { word: 'Gap: nothing checks it', tone: 'tone-not-ready', mark: 'remove', cell: 'missing' },
  RUN: { word: 'Run existing tests', tone: 'tone-ready', mark: 'done', cell: 'linked' },
};
const ORDER = Object.keys(ACTION) as LineAction[];
const MOST_AT_ONCE = 50;      // the server's limit for one version
export const lineHeading = (obligationId: string) => `plan-line-${obligationId}`;

const PlanTest = ({ plan, test }: { plan: Plan; test: NamedTest }) => (
  <TestLink repository={plan.automationRepository} commit={plan.body.pins.automationCommit} path={test.path} line={test.startLine} />
);

function Planned({ plan, test }: { plan: Plan; test: PlannedTest }) {
  return (
    <li className="cv-test"><p><strong>{test.title}</strong>{test.modifier ? <strong> (marked {test.modifier}, so it does not run)</strong> : null}</p>
      <p className="small">Checks {test.checks === 'ALL' ? 'all' : 'part'} of it, {test.by === 'coverage' ? 'judged by the coverage check' : `said ${test.by}`}. <PlanTest plan={plan} test={test} /></p>
      {test.ambiguous ? <p className="small">Another test has the same title.</p> : null}</li>
  );
}

function caseWords({ action, keys, reason }: PlanLine['case']): string {
  const names = keys.join(', ');
  if (action === 'NONE') return `${names || 'A test case'} covers it.`;
  if (action === 'UPDATE') return `Update ${names || 'the test case'}. ${reason}`;
  return action === 'WRITE' ? 'Write a new test case.' : `Not planned. ${reason}`;
}

/** What an answer does here, when it does not simply give the next version of the plan. */
function noteOn(plan: Plan): string | undefined {
  if (plan.staleReason) return 'This plan is out of date. An answer is used in the next one.';
  return plan.approval ? 'This plan is already approved, so it stays as it is. An answer counts in the result, and is used when the plan is next changed or made.' : undefined;
}

export interface Questions { readonly asked: readonly Conflict[]; readonly canAnswer: boolean; readonly onAnswer: (question: Conflict, answer: NewAnswer) => void }
function Line({ plan, line, tests, busy, questions, onSave }: {
  plan: Plan; line: PlanLine; tests: readonly NamedTest[] | null; busy: boolean; questions: Questions; onSave: (operation: Operation) => void;
}) {
  const { word, tone, mark } = ACTION[line.action];
  return (
    <li className="cv-item">
      <h4 id={lineHeading(line.obligationId)} tabIndex={-1}>{line.title}</h4>
      <p className="small muted">{line.statement}</p>
      <p className="cv-status"><span className="cv-label">Test script</span><span className={`pill ${tone}`} key={line.action}><Mark name={mark} />{word}</span>
        {line.reason ? <span className="small">{line.reason}</span> : null}</p>
      {questions.asked.filter(q => q.obligationId === line.obligationId).map(q => (q.afterFailure
        ? <p key={q.id} className="small"><strong>The test “{q.title}” failed and disagrees with this obligation.</strong> {q.answers.length ? `An Author answered “${ANSWER[q.answers.at(-1)!.answer]}”. It is` : 'The question is'} under Result, beside the failed test.</p>
        : <ConflictQuestion key={q.id} question={q} repository={plan.automationRepository} canAnswer={questions.canAnswer} busy={busy} note={noteOn(plan)} onAnswer={answer => questions.onAnswer(q, answer)} />))}
      {line.mode ? <p className="small">{line.mode === 'EXTEND' ? 'The test is extended. It still runs, and its failures count.' : 'What it checks is replaced, so its result does not count.'}</p> : null}
      {line.together ? <p className="small">{line.together.by} confirmed that these tests together check all of it.</p> : null}
      {line.tests.length ? <ul className="pl-tests">{line.tests.map(t => <Planned key={placeOf(t)} plan={plan} test={t} />)}</ul> : null}
      {plan.body.xray.read ? <p className="cv-status"><span className="cv-label">Test case</span><span className="small">{caseWords(line.case)}</span></p> : null}
      {line.named.map(n => <p key={n.check} className="small">Named by the policy: <code>{n.check}</code>{n.test ? <> (<PlanTest plan={plan} test={n.test} />)</> : ', which is not among the tests read'}.</p>)}
      {line.changes.length ? (
        <details className="vf-file"><summary>{line.changes.length === 1 ? '1 change' : `${line.changes.length} changes`} by a person</summary>
          <ul className="pl-changes">{line.changes.map((c, i) => <li key={i} className="small">{c.what}, by {c.by}{c.reason ? `: ${c.reason}` : '.'}</li>)}</ul></details>) : null}
      {tests ? (
        <details className="vf-file" key={line.changes.length} open={line.action === 'UNDECIDED' && !waits(line)}><summary>Change this<span className="sr-only">: {line.title}</span></summary>
          <PlanChange line={line} tests={tests} busy={busy} onSave={onSave} /></details>) : null}
    </li>
  );
}

/** The other tests in the same files. A failure there is a warning, so they are ticked to start with and never shown as evidence. */
function Suites({ suites, editable, busy, onSave }: { suites: readonly Suite[]; editable: boolean; busy: boolean; onSave: (operations: Operation[]) => void }) {
  const [changed, setChanged] = useState<ReadonlySet<string>>(new Set());
  const files = [...new Set(suites.map(s => s.path))];
  const included = (s: Suite) => s.included !== changed.has(placeOf(s));
  const toggle = (s: Suite) => setChanged(now => { const next = new Set(now); if (!next.delete(placeOf(s))) next.add(placeOf(s)); return next; });
  const save = () => onSave(suites.filter(s => changed.has(placeOf(s))).map(s => ({ op: 'SET_SUITE', path: s.path, startLine: s.startLine, included: !s.included })));
  return (
    <details className="vf-file"><summary>Suggested tests to run as well: {suites.filter(s => s.included).length} of {suites.length}</summary>
      <p className="small">Other tests near the planned ones. Nobody has judged what they check. If one fails you get a warning; it never decides the result.</p>
      {files.map(path => (
        <fieldset key={path} className="pl-suite"><legend><code>{path}</code></legend>
          {suites.filter(s => s.path === path).map(s => (editable
            ? <label key={placeOf(s)} className="pl-pick"><input type="checkbox" checked={included(s)} disabled={busy} onChange={() => toggle(s)} /><span>{s.title}</span></label>
            : <p key={placeOf(s)} className="small">{s.title}{s.included ? '' : ' (left out)'}</p>))}
        </fieldset>))}
      {changed.size ? <div className="form-actions"><button type="button" className="button primary" disabled={busy || changed.size > MOST_AT_ONCE} onClick={save}>{busy ? 'Saving…' : 'Save the suggested tests'}</button>
        {changed.size > MOST_AT_ONCE ? <p className="small">Save at most {MOST_AT_ONCE} changes at a time. {changed.size} are waiting.</p> : null}</div> : null}
    </details>
  );
}

/** One plan: every accepted obligation once, what needs a person first. `tests` is given only to someone who may change it. */
export function PlanRecord({ plan, tests, busy, questions, onSave }: {
  plan: Plan; tests: readonly NamedTest[] | null; busy: boolean; questions: Questions; onSave: (operations: Operation[], obligationId?: string) => void;
}) {
  const { body } = plan;
  const open = new Set(questions.asked.filter(isOpen).map(q => q.obligationId)), place = (l: PlanLine) => (open.has(l.obligationId) ? -1 : ORDER.indexOf(l.action));
  const lines = [...body.lines].sort((a, b) => place(a) - place(b));
  return (
    <>
      <Strip cells={lines.map(l => ({ key: l.obligationId, tone: open.has(l.obligationId) || waits(l) ? 'missing' : ACTION[l.action].cell }))} />
      <p className="small muted">For commit <code>{body.pins.headSha.slice(0, 7)}</code>, with the tests of {plan.automationRepository} at <code>{body.pins.automationCommit.slice(0, 7)}</code>.
        {body.xray.read ? null : <> No Xray test case is planned: {body.xray.note}</>}</p>
      {body.environment ? <p className="small">Every run starts with <code>{body.environment.title}</code> (<PlanTest plan={plan} test={body.environment} />). It checks that the test environment reports the commit above.</p> : null}
      {body.lines.some(l => l.policies.some(p => p.check === null)) ? <p className="small">The checks that the policies name were not recorded for this policy check. A newer policy check records them.</p> : null}
      <ul className="cv-items">{lines.map(line => <Line key={line.obligationId} plan={plan} line={line} tests={tests} busy={busy} questions={questions} onSave={operation => onSave([operation], line.obligationId)} />)}</ul>
      {body.suites.length ? <Suites key={plan.id} suites={body.suites} editable={!!tests} busy={busy} onSave={operations => onSave(operations)} /> : null}
    </>
  );
}
