import { useCallback, useState } from 'react';
import { apiUrl } from '../app/api-origin';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import type { ReviewData } from './ReviewPage';
import { Icon } from './review-icons';
import { AI_OPINION, CriticSays } from './SpeculatedBasis';
import { keptIdeas, openWords, type Quality, type Strength } from './review-model';
import { QualityCard } from './QualityCard';
import { StrengthBadge } from './StrengthBadge';
import { BackLink } from '../shared/BackLink';
import { CoverageSection } from './CoverageSection';
import { PlanSection } from './PlanSection';
import { ResultSection } from './ResultSection';
import { RunsSection } from './RunsSection';
import { VerificationSection } from './VerificationSection';

/**
 * The frozen obligation set: what a Policy Authority approved for one pull request's exact head commit, with the
 * SHA-256 of its canonical body checked again on this read. Never edited; downloadable as JSON with its digest.
 * A set frozen with speculated obligations (body v2) marks them and folds what they rested on: nothing supported them, only the
 * Critic's opinion and the Author's note, shown as text. Earlier sets (v1) carry none of that and are shown as they always were.
 */
export interface FrozenSpeculation {
  readonly ideaId: string; readonly criticReason: string | null; readonly criticConcern: string | null; readonly criticChecked: string | null; readonly reasoning: string;
  readonly toConfirm: string; readonly note: string | null; readonly submittedBy: string | null; readonly submittedAt: string | null;
}
export interface FrozenSetData {
  readonly id: string; readonly evaluationId: string; readonly version: number; readonly headSha: string; readonly digest: string; readonly digestVerified: boolean;
  readonly approvedBy: string; readonly rationale: string; readonly approvedAt: string;
  readonly indexVersions: Record<string, { readonly status: string; readonly version: string | null; readonly failureCode: string | null }>;
  readonly body: { readonly kind?: string; readonly pullRequest: { readonly repository: string; readonly number: number; readonly url: string };
    /** v2 only: kept ideas that no Author submitted or dismissed before the freeze. */
    readonly speculation?: { readonly untriaged: number };
    /** The card as it stood when the set was frozen (inside the digest). Sets frozen before the card existed have none. */
    readonly quality?: Quality;
    readonly obligations: readonly { readonly id: string; readonly version: number; readonly title: string; readonly statement: string; readonly criticality: string;
      readonly decision: string; readonly decidedBy: string | null; readonly origin: string; readonly speculation?: FrozenSpeculation | null; readonly strength?: Strength }[] };
}
const SOURCE: Record<string, string> = { CODE_GRAPH: 'Code graph', POLICY_GRAPH: 'Policy graph', API_DOCS: 'API description', JIRA: 'Jira', XRAY: 'Xray' };

export function FrozenSetPage({ api, set }: { api: Api; set: FrozenSetData }) {
  const [stage, setStage] = useState('');          // the policy check's latest round and state: coverage follows it
  const [coverage, setCoverage] = useState('');    // the coverage check's, the same way: the plan follows both
  const [plan, setPlan] = useState('');            // and the test runs follow the plan
  const [runs, setRuns] = useState('');            // the result follows the runs, and the plan it may be out of date with
  const [answers, setAnswers] = useState('');      // the plan also follows the questions asked and answered beside the result
  const [refused, setRefused] = useState(0);       // a refused run may mean the plan went out of date: it is read again
  const planRefused = useCallback(() => setRefused(n => n + 1), []);
  const accepted = set.body.obligations.filter(o => o.decision === 'ACCEPTED'), untriaged = set.body.speculation?.untriaged ?? 0;
  return (
    <div className="registration frozen-set">
      <BackLink href={`#/evaluations/${set.evaluationId}`} to="Evaluation" />
      <div className="heading"><div><h1>Frozen obligation set</h1>
        <p className="sub"><a href={set.body.pullRequest.url} target="_blank" rel="noreferrer noopener">{set.body.pullRequest.repository} #{set.body.pullRequest.number}</a> at <code title={set.headSha}>{set.headSha}</code> · version {set.version}</p></div></div>
      <section className="panel" aria-label="Integrity"><div className="panel-body">
        <p>{set.digestVerified ? <span className="pill tone-ready">Digest verified</span> : <span className="pill tone-not-ready">Digest does not match</span>}{' '}
          <code className="small">{set.digest}</code></p>
        <p className="small muted">Frozen by {set.approvedBy} on {new Date(set.approvedAt).toLocaleString()}: "{set.rationale}". A frozen set never changes; a new commit needs a new evaluation.</p>
        {set.digestVerified ? <a className="button" href={apiUrl(`/api/frozen-sets/${set.id}/export`)} download>Download JSON</a> : <p className="form-error">The stored set no longer matches its digest; it cannot be downloaded.</p>}
      </div></section>
      <VerificationSection key={set.id} api={api} setId={set.id} digest={set.digest} digestVerified={set.digestVerified} obligations={accepted} onStage={setStage} />
      <CoverageSection key={`coverage-${set.id}`} api={api} setId={set.id} stage={stage} obligations={accepted} onStage={setCoverage} />
      <PlanSection key={`plan-${set.id}`} api={api} setId={set.id} stage={coverage && `${coverage} ${stage} ${refused} ${answers}`} onStage={setPlan} />
      <RunsSection key={`runs-${set.id}`} api={api} setId={set.id} stage={plan} onStage={setRuns} onRefused={planRefused} />
      <ResultSection key={`result-${set.id}`} api={api} setId={set.id} stage={`${plan} ${runs}`} onStage={setAnswers} />
      <section className="panel" aria-labelledby="frozen-obligations"><div className="panel-body table-wrap">
        <h2 id="frozen-obligations">Obligations ({accepted.length} accepted, {set.body.obligations.length - accepted.length} rejected)</h2>
        {untriaged > 0 ? <p className="small">{untriaged} kept {untriaged === 1 ? 'idea was' : 'ideas were'} never submitted or dismissed before this set was frozen. {untriaged === 1 ? 'It is' : 'They are'} not in it.</p> : null}
        <table className="change-table" aria-label="Frozen obligations">
          <thead><tr><th scope="col">Obligation</th><th scope="col">Decision</th><th scope="col">Criticality</th><th scope="col">Decided by</th></tr></thead>
          <tbody>{set.body.obligations.map(o => (
            <tr key={o.id}><td>{o.title}{o.origin === 'SPECULATED' ? <> <span className="pill rv-spec">Speculated</span> <span className="pill sp-pill">No evidence</span></> : null}
              <div className="small muted">{o.statement}</div><StrengthBadge o={o} />{o.origin === 'SPECULATED' ? <RestedOn link={o.speculation} /> : null}</td>
              <td><span className={o.decision === 'ACCEPTED' ? 'pill tone-ready' : 'pill tone-not-ready'}>{o.decision === 'ACCEPTED' ? 'Accepted' : 'Rejected'}</span></td>
              <td>{o.criticality}</td><td>{o.decidedBy ?? '—'}</td></tr>))}</tbody>
        </table>
      </div></section>
      {set.body.quality ? <QualityCard quality={set.body.quality} heading="Obligation quality, as it stood when frozen" startOpen />
        : <section className="panel" aria-labelledby="ql-heading"><div className="panel-body"><h2 id="ql-heading">Obligation quality</h2>
          <p className="small muted">This set was frozen before the quality card existed.</p></div></section>}
      <section className="panel" aria-labelledby="frozen-index"><div className="panel-body table-wrap">
        <h2 id="frozen-index">What the agents read</h2>
        {Object.keys(set.indexVersions).length ? <table className="change-table" aria-label="Index versions">
          <thead><tr><th scope="col">Source</th><th scope="col">Status</th><th scope="col">Version</th></tr></thead>
          <tbody>{Object.entries(set.indexVersions).map(([target, v]) => (
            <tr key={target}><td>{SOURCE[target] ?? target}</td><td>{v.status}{v.failureCode ? ` (${v.failureCode})` : ''}</td><td><code className="small">{v.version ?? '—'}</code></td></tr>))}</tbody>
        </table> : <p className="small muted">No index runs were recorded for this evaluation.</p>}
      </div></section>
    </div>
  );
}

/** What a speculated obligation rested on, as frozen: only an AI opinion and the Author's note. Read from the set, never recomputed. */
function RestedOn({ link }: { link: FrozenSpeculation | null | undefined }) {
  if (!link) return <p className="small muted">The set records no reasoning for this obligation.</p>;
  return (
    <details className="sp-frozen"><summary>What it rested on: no evidence</summary>
      <p className="sp-label"><Icon name="model" />{AI_OPINION}</p>
      <CriticSays reason={link.criticReason} concern={link.criticConcern} checked={link.criticChecked} toConfirm={link.toConfirm} raised={link.reasoning} />
      {link.note ? (<div className="sp-note"><h3>The Author&apos;s note</h3><p>{link.note}</p>
        <p className="small muted">{link.submittedBy}{link.submittedAt ? <> · <time dateTime={link.submittedAt}>{new Date(link.submittedAt).toLocaleString()}</time></> : null}</p></div>) : null}
    </details>
  );
}

/** On the review page, for a Policy Authority once every obligation is decided: freeze exactly what is shown. */
export function FreezePanel({ api, data, onFrozen }: { api: Api; data: ReviewData; onFrozen: (setId: string) => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!data.canFreeze) return null;
  async function freeze() {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const set = await api(`/api/evaluations/${data.evaluation.id}/freeze`, { method: 'POST',
        data: { rationale: reason.trim(), expected: data.obligations.map(o => ({ id: o.id, version: o.version })) } }) as { id: string };
      onFrozen(set.id);
    } catch (err) { if (!isSessionEnded(err)) setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  const accepted = data.obligations.filter(o => o.reviewState === 'ACCEPTED').length, waiting = keptIdeas(data).length;
  // Advisory only: it never blocks the freeze. Undecided obligations cannot be here (the panel needs them decided) and the kept ideas have their own line.
  const before = (data.quality?.open ?? []).filter(i => i.kind !== 'UNDECIDED_OBLIGATION' && i.kind !== 'UNTRIAGED_SPECULATION').map(openWords);
  return (
    <section className="panel" aria-labelledby="freeze-heading"><div className="panel-body">
      <h2 id="freeze-heading">Freeze this set</h2>
      {before.length ? <p className="small ql-before">Before you freeze: {before.join(' · ')}. They are listed in Obligation quality. Freezing is still your decision.</p> : null}
      {waiting ? <p className="small">{waiting} kept {waiting === 1 ? 'idea has' : 'ideas have'} not been submitted or dismissed. Freezing does not wait for {waiting === 1 ? 'it' : 'them'}; the set records that {waiting} {waiting === 1 ? 'was' : 'were'} never triaged.</p> : null}
      <p className="small">Every obligation is decided: {accepted} accepted, {data.obligations.length - accepted} rejected. Freezing records exactly these versions for commit <code>{data.evaluation.headSha.slice(0, 7)}</code>; it cannot be undone.</p>
      <div className="form-error" role="alert">{error}</div>
      <div className="form-field"><label htmlFor="freeze-reason">Reason *</label>
        <textarea id="freeze-reason" value={reason} maxLength={2000} onChange={e => setReason(e.currentTarget.value)} aria-describedby="freeze-hint" />
        <p id="freeze-hint" className="small muted">At least 10 characters. It is part of the frozen record.</p></div>
      <div className="form-actions"><button type="button" className="button primary" disabled={busy || reason.trim().length < 10} onClick={() => void freeze()}>{busy ? 'Freezing…' : 'Freeze set'}</button></div>
    </div></section>
  );
}
