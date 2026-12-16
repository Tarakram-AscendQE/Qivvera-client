import { useState } from 'react';
import { NEEDS_OWN_CHANGE, NewChangeForPull } from './NewChangeForPull';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import type { EvaluationData } from './EvaluationPage';
import type { PullRow, PullsData } from './PullsPage';
import { BackLink } from '../shared/BackLink';

/**
 * One pull request opened from a change: the dynamic flow for that change at the pull request's live head commit.
 * Evaluate (the agents propose obligations from the PR, the change and the application's indexed sources) →
 * Review obligations (a policy authority) → Freeze the obligation set (locked to the commit). Each step links to
 * its existing screen; Evaluate starts here, for this change only, after the AI-processing confirmation.
 */
export interface ChangePullChange { readonly id: string; readonly title: string; readonly applicationId: string }

type StepState = 'done' | 'now' | 'bad' | 'todo';
interface Step { readonly label: string; readonly sub: string; readonly state: StepState; readonly href?: string | undefined }

const short = (sha: string | undefined) => (sha ?? '').slice(0, 7);
const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9]/g, '').slice(0, 40);

/** The three steps for this change, from the pull request's status for its current head and its latest evaluation. */
export function dynamicSteps(pull: PullRow, forThisChange: boolean, evaluation: EvaluationData | null): readonly Step[] {
  const evaluationHref = pull.evaluationId ? `#/evaluations/${pull.evaluationId}` : undefined;
  const reviewHref = pull.evaluationId ? `#/evaluations/${pull.evaluationId}/review` : undefined;
  const frozenHref = evaluation?.frozenSetId ? `#/frozen-sets/${evaluation.frozenSetId}` : undefined;
  if (!forThisChange) return [
    { label: 'Evaluate', sub: 'Not started for this change', state: 'now' },
    { label: 'Review obligations', sub: 'After the evaluation', state: 'todo' },
    { label: 'Freeze obligation set', sub: 'After the review', state: 'todo' },
  ];
  switch (pull.status) {
    case 'IN_PROGRESS': return [
      { label: 'Evaluate', sub: 'Agents running', state: 'now', href: evaluationHref },
      { label: 'Review obligations', sub: 'After the evaluation', state: 'todo' },
      { label: 'Freeze obligation set', sub: 'After the review', state: 'todo' },
    ];
    case 'AWAITING_REVIEW': return [
      { label: 'Evaluate', sub: `Done at ${short(pull.evaluatedSha ?? pull.headSha)}`, state: 'done', href: evaluationHref },
      { label: 'Review obligations', sub: evaluation?.status === 'IN_REVIEW' ? 'Review in progress' : 'Awaiting a policy authority', state: 'now', href: reviewHref },
      { label: 'Freeze obligation set', sub: 'After the review', state: 'todo' },
    ];
    case 'OBLIGATIONS_FROZEN': return [
      { label: 'Evaluate', sub: `Done at ${short(pull.evaluatedSha ?? pull.headSha)}`, state: 'done', href: evaluationHref },
      { label: 'Review obligations', sub: 'Reviewed', state: 'done', href: reviewHref },
      { label: 'Freeze obligation set', sub: 'Frozen to this commit', state: 'done', href: frozenHref },
    ];
    case 'EVALUATION_FAILED': return [
      { label: 'Evaluate', sub: 'Failed · evaluate again', state: 'bad', href: evaluationHref },
      { label: 'Review obligations', sub: 'After the evaluation', state: 'todo' },
      { label: 'Freeze obligation set', sub: 'After the review', state: 'todo' },
    ];
    case 'NEW_COMMITS': return [
      { label: 'Evaluate', sub: `New commits since ${short(pull.evaluatedSha)}`, state: 'now', href: evaluationHref },
      { label: 'Review obligations', sub: 'After the evaluation', state: 'todo' },
      { label: 'Freeze obligation set', sub: 'After the review', state: 'todo' },
    ];
    default: return [
      { label: 'Evaluate', sub: 'Not started', state: 'now' },
      { label: 'Review obligations', sub: 'After the evaluation', state: 'todo' },
      { label: 'Freeze obligation set', sub: 'After the review', state: 'todo' },
    ];
  }
}

function Steps({ steps }: { steps: readonly Step[] }) {
  return (
    <section className="flow-card">
      <nav aria-label="Dynamic flow for this pull request">
        <ol className="flow-steps">
          {steps.map((step, index) => {
            const dot = <span className="flow-dot" aria-hidden="true">{step.state === 'done'
              ? <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 8.5l3 3 6-7" /></svg>
              : step.state === 'bad' ? <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg> : index + 1}</span>;
            return (
              <li key={step.label} className={`flow-step flow-${step.state}`}>
                {step.href ? <a className="flow-label" href={step.href}>{dot}{step.label}</a> : <span className="flow-label">{dot}{step.label}</span>}
                <span className="flow-sub">{step.sub}</span>
              </li>
            );
          })}
        </ol>
      </nav>
    </section>
  );
}

/**
 * The one way the browser starts an evaluation (POST /api/changes/:id/evaluations), shared by Start evaluation below and
 * the change page's Restart evaluation (change/ChangeHero.tsx). The caller asks only after the person's AI-processing
 * consent is known. At most once: a lost answer keeps the request key, so clicking again replays rather than repeats.
 */
export function useStartEvaluation(api: Api, changeId: string, pull: PullRow, onEvaluating: (evaluationId: string) => void) {
  const [requestKey, setRequestKey] = useState(newKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // The change has moved on past this commit, so this pull request needs a change of its own.
  const [conflict, setConflict] = useState(false);

  async function start() {
    if (busy) return;
    setBusy(true); setError(''); setConflict(false);
    try {
      const evaluation = await api(`/api/changes/${changeId}/evaluations`, { method: 'POST',
        data: { pullNumber: pull.number, expectedHeadSha: pull.headSha, aiConfirmed: true, requestKey } }) as { id: string };
      onEvaluating(evaluation.id);
    } catch (err) {
      if (isSessionEnded(err)) return;
      // A definite answer ends this attempt: the next click is a new request.
      if (typeof (err as { status?: unknown }).status === 'number') setRequestKey(newKey());
      setError(err instanceof Error ? err.message : String(err));
      setConflict(NEEDS_OWN_CHANGE.includes(String((err as { code?: unknown }).code)));
    } finally { setBusy(false); }
  }
  return { start, busy, error, conflict };
}

/**
 * Evaluate this pull request for this change: the exact commit, the model named, and the AI-processing confirmation.
 * Also drawn in the change page's hero (change/ChangeHero.tsx) once a pull request is chosen there.
 */
export function EvaluatePanel({ api, change, pull, llmModel, again, onEvaluating }: {
  api: Api; change: ChangePullChange; pull: PullRow; llmModel: string | null; again: boolean; onEvaluating: (evaluationId: string) => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const { start: send, busy, error, conflict } = useStartEvaluation(api, change.id, pull, onEvaluating);
  const start = async () => { if (confirmed) await send(); };

  return (
    <section className="panel pr-flow-evaluate" aria-labelledby="evaluate-heading"><div className="panel-body">
      <h2 id="evaluate-heading">{again ? 'Evaluate again' : 'Start the evaluation'}</h2>
      <p className="small muted">The agents read this pull request at its exact commit with the change <strong>{change.title}</strong> and the application's indexed code, policies, API description and Jira and Xray history, then propose obligations for a policy authority to review.</p>
      <div className="form-field"><span id="evaluate-commit-label">Commit evaluated</span><p aria-labelledby="evaluate-commit-label"><code>{pull.headSha}</code></p>
        <p className="small muted">Qivvera evaluates exactly this commit. If the pull request gets new commits, start a new evaluation; nothing carries over.</p></div>
      <label className="acknowledge"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.currentTarget.checked)} />
        <span>Send this change's code excerpts, Jira, Xray and policy text to <strong>{llmModel ?? 'the configured model'}</strong> (the application's OpenRouter key) to propose obligations.</span></label>
      <div className="form-error" role="alert">{error}</div>
      {conflict ? <NewChangeForPull api={api} applicationId={change.applicationId} pull={pull} onCreated={id => { location.hash = `#/changes/${id}/pulls/${pull.number}`; }} /> : null}
      <div className="form-actions">
        <p id="evaluate-why" className="small muted">{confirmed ? 'Ready to start.' : 'Confirm the AI processing above to start.'}</p>
        <button type="button" className="button primary" onClick={() => void start()} disabled={busy || !confirmed} aria-describedby="evaluate-why">{busy ? 'Starting…' : 'Start evaluation'}</button>
      </div>
    </div></section>
  );
}

export function ChangePullPage({ api, change, number, data, evaluation, onEvaluating }: {
  api: Api; change: ChangePullChange; number: number; data: PullsData; evaluation: EvaluationData | null; onEvaluating: (evaluationId: string) => void;
}) {
  const pull = data.pulls.find(row => row.number === number) ?? null;
  const author = data.myRoles.includes('AUTHOR');
  const back = <BackLink href={`#/changes/${change.id}`} to={change.title} />;
  if (!pull) return (
    <>
      {back}
      <div className="heading"><div><h1>Pull request #{number}</h1><p className="sub">{data.repository}</p></div></div>
      <div className="notice warning"><strong>Not open on GitHub.</strong><span>Pull request #{number} is not an open pull request in {data.repository}, so it cannot be evaluated. Only open pull requests are evaluated, at their current head commit.</span></div>
    </>
  );

  const forThisChange = !pull.changeId || pull.changeId === change.id;
  const otherChange = forThisChange ? null : data.changes.find(c => c.id === pull.changeId)?.title ?? 'another change';
  const status = forThisChange ? pull.status : 'NEEDS_EVALUATION';
  const canEvaluate = ['NEEDS_EVALUATION', 'EVALUATION_FAILED', 'NEW_COMMITS'].includes(status);
  const next = !forThisChange || !pull.evaluationId ? null
    : status === 'IN_PROGRESS' ? <a className="button primary" href={`#/evaluations/${pull.evaluationId}`}>Follow the evaluation</a>
    : status === 'AWAITING_REVIEW' ? <a className="button primary" href={`#/evaluations/${pull.evaluationId}/review`}>Review obligations</a>
    : status === 'OBLIGATIONS_FROZEN' && evaluation?.frozenSetId ? <a className="button primary" href={`#/frozen-sets/${evaluation.frozenSetId}`}>Open the frozen obligation set</a>
    : null;

  return (
    <>
      {back}
      <div className="heading">
        <div>
          <h1>{pull.title}</h1>
          <p className="sub">PR #{pull.number} · <span className="mono">{pull.headRef}</span> · head <span className="mono">{short(pull.headSha)}</span> · {pull.author} · <a href={`https://github.com/${data.repository}/pull/${pull.number}`} target="_blank" rel="noreferrer noopener">Open on GitHub</a></p>
        </div>
        <div className="actions">
          {forThisChange && pull.evaluationId && status !== 'IN_PROGRESS' ? <a className="button" href={`#/evaluations/${pull.evaluationId}`}>Open the evaluation</a> : null}
          {next}
        </div>
      </div>
      {otherChange ? <div className="notice"><strong>Evaluated for another change.</strong><span>The latest evaluation of this pull request was for <strong>{otherChange}</strong>. Evaluating it here starts a separate evaluation for this change.</span></div> : null}
      <Steps steps={dynamicSteps(pull, forThisChange, evaluation)} />
      {canEvaluate
        ? author ? <EvaluatePanel api={api} change={change} pull={pull} llmModel={data.llmModel} again={status !== 'NEEDS_EVALUATION'} onEvaluating={onEvaluating} />
          : <div className="notice"><strong>An Author starts the evaluation.</strong><span>Only an Author of this application can evaluate a pull request.</span></div>
        : null}
    </>
  );
}
