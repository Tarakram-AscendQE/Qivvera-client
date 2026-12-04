import { Badge, formatDate, obligationLabel } from '../format';
import { text } from '../shell-contract';
import { changeLink } from '../links';
import { QivveraLoader } from '../shared/QivveraLoader';
import {
  comparisonLabel, destination, display, fieldLabel, named, reviewLabel, roleLabel,
  type ChangeTab, type ImpactDifference, type ImpactGuidance, type ImpactObligation, type ImpactReport, type ImpactRevision
} from './report';

export interface ImpactActions {
  /** Remembers which change tab a link opens (S.tab), only while this view is current. */
  selectTab(tab: ChangeTab): void;
  refresh(): void;
  download(): void;
}

function ChangeAction({ tab, label, changeId, revisionId, actions }: { tab: ChangeTab; label: string; changeId: string; revisionId: string; actions: ImpactActions }) {
  return <a className="button" data-impact-tab={tab} href={changeLink(changeId, revisionId)} onClick={() => actions.selectTab(tab)}>{label}</a>;
}

function Differences({ items, beforeLabel = 'Parent revision', afterLabel = 'Selected revision' }: { items: readonly ImpactDifference[]; beforeLabel?: string; afterLabel?: string }) {
  return <>{items.map((item, index) => <div className="impact-field" key={index}><h3>{fieldLabel(item.field)}</h3><div className="impact-comparison"><div><span className="field-label">{beforeLabel}</span><div className="impact-value">{display(item.before)}</div></div><div><span className="field-label">{afterLabel}</span><div className="impact-value">{display(item.after)}</div></div></div></div>)}</>;
}

function RevisionCard({ revision, label }: { revision: ImpactRevision; label: string }) {
  return <div><h3>{label} · Revision {text(revision.number)}</h3><p className="small mono">{text(revision.sourceRevision ?? 'Source commit not supplied')}</p><p className="small muted">Declared source reference</p><span className="field-label">Business intent</span><p className="impact-value">{text(revision.intent || 'Not supplied')}</p><span className="field-label">Revision reason</span><p className="impact-value">{text(revision.reason || 'Not supplied')}</p></div>;
}

function Guidance({ items, report, actions }: { items: readonly ImpactGuidance[]; report: ImpactReport; actions: ImpactActions }) {
  const { change, selectedRevision } = report;
  return <>{items.map((item, index) => {
    const target = selectedRevision.isCurrent ? destination(item.action) : null;
    return <article className="impact-guidance" data-impact-guidance={text(item.code)} key={index}><h4>{roleLabel(item.role)}</h4><p>{text(item.message)}</p>{target && <div className="actions">{target.tab ? <ChangeAction tab={target.tab} label={target.label} changeId={change.id} revisionId={selectedRevision.id} actions={actions} /> : <a className="button" href={target.href}>{target.label}</a>}</div>}</article>;
  })}</>;
}

function Obligation({ item, report, actions }: { item: ImpactObligation; report: ImpactReport; actions: ImpactActions }) {
  const current = item.current, previous = item.baseline, hint = item.priorMappingHint;
  const required = current.reviewStatus !== 'REJECTED';
  return (
    <article className="impact-obligation" data-impact-obligation={text(current.id)}>
      <div className="chip-row"><Badge text={comparisonLabel(item.comparison)} /><Badge text={required ? 'MANDATORY DECLARED SCOPE' : 'RECORDED REJECTION'} kind={required ? 'candidate' : 'rejected'} /><Badge text={reviewLabel(current.reviewStatus)} kind={current.reviewStatus === 'ACCEPTED' ? 'accepted' : current.reviewStatus === 'REJECTED' ? 'rejected' : 'candidate'} /></div>
      <h3>{text(current.statement)}</h3><p className="small muted">{obligationLabel(current.id)} · Version {text(current.version)} · {text(current.criticality)}</p><p><strong>Source:</strong> {text(current.sourceReference || 'Not supplied')}<br /><strong>Source version:</strong> {text(current.sourceVersion || 'Not supplied')}</p>
      {previous ? (
        <>
          <p className="small">Recorded copy from {obligationLabel(previous.id)}, version {text(previous.version)}. Earlier acceptance and evidence do not transfer.</p>
          {item.differences.length ? <details className="guide-detail"><summary>Inspect exact field changes ({item.differences.length})</summary><div><Differences items={item.differences} /></div></details> : <p className="small muted">The recorded statement, source reference, source version and criticality match the parent obligation exactly. Software impact has not been established.</p>}
          <details className="guide-detail"><summary>Inspect parent obligation</summary><div><p className="impact-value">{text(previous.statement)}</p><p><strong>Source:</strong> {text(previous.sourceReference || 'Not supplied')}<br /><strong>Source version:</strong> {text(previous.sourceVersion || 'Not supplied')}</p><p>{text(previous.criticality)} · {text(reviewLabel(previous.reviewStatus))} · Version {text(previous.version)}</p><ChangeAction tab="obligations" label="Open parent obligations" changeId={report.change.id} revisionId={previous.revisionId} actions={actions} /></div></details>
          {item.authorityChanged ? <p className="small muted">The recorded requirement review differs from the parent obligation. Each revision has its own authority decisions.</p> : null}
        </>
      ) : <p className="small muted">No copied-from relationship is recorded for this obligation in the direct parent. Similar wording elsewhere does not create a relationship.</p>}
      {hint ? <details className="guide-detail impact-mapping-hint"><summary>Inspect previous mapping hint</summary><div><p><strong>{text(hint.checkTitle ?? named(hint.checkId))}</strong> · Parent plan {text(hint.planVersion)}</p><p>{text(hint.rationale)}</p><p>{text(hint.notice)}</p><p className="small muted">{hint.contentUnchanged ? 'The selected obligation matches the compared fields in the prior mapped scope.' : 'The selected obligation does not exactly match all compared fields in the prior mapped scope.'} {report.selectedRevision.isCurrent ? 'A Policy Authority must decide whether this supported check applies to the selected revision.' : 'This historical mapping remains available for inspection; further decisions belong to the current revision.'}</p>{previous && <ChangeAction tab="assurance" label="Inspect parent verification plan" changeId={report.change.id} revisionId={previous.revisionId} actions={actions} />}</div></details> : null}
      <Guidance items={item.guidance ?? []} report={report} actions={actions} />
      <div className="actions"><ChangeAction tab="obligations" label="Inspect obligation record" changeId={report.change.id} revisionId={current.revisionId} actions={actions} /></div>
    </article>
  );
}

function Assessment({ report, actions }: { report: ImpactReport; actions: ImpactActions }) {
  const context = report.assurance, plan = context.plan, run = context.latestRun;
  const changeId = report.change.id, revisionId = report.selectedRevision.id;
  if (!context.available) return <div className="panel-body"><p>Assurance execution is not available in this workspace. The declared revision comparison remains available.</p><p>Current mappings, worker observations and a disposition cannot be established by this report.</p><a className="button" href="#/support">Open workspace support</a></div>;
  return (
    <div className="panel-body impact-assessment">
      <h3>Verification plan</h3>
      {plan ? <><p>Plan {text(plan.version)} · {plan.current ? 'Matches selected inputs' : report.selectedRevision.isCurrent ? 'Review required for changed inputs' : 'Historical plan'}</p>{plan.reasons?.length ? <ul>{plan.reasons.map((reason, index) => <li key={index}>{text(reason.message)}</li>)}</ul> : null}<p className="small">{plan.mappings.length} explicit mapping{plan.mappings.length === 1 ? '' : 's'}. All other non-rejected obligations remain in scope.</p><ul>{plan.mappings.map((mapping, index) => <li key={index}>{text(mapping.checkTitle ?? named(mapping.checkId))} → {obligationLabel(mapping.obligationId)}</li>)}</ul></> : <p>No verification plan is recorded for this revision. A Policy Authority must approve a current plan before execution.</p>}
      <h3>Newest assessment</h3>
      {run ? <><div className="chip-row"><Badge text={named(run.observedStatus ?? run.status)} /><Badge text={named(run.applicability)} /><Badge text={named(run.evidenceIntegrity)} /></div><dl className="support-list"><dt>Assessment</dt><dd>Run {text(run.number)} · <span className="mono">{text(run.id)}</span></dd><dt>Recorded disposition</dt><dd>{text(run.recordedDisposition ?? 'No accepted disposition')}</dd><dt>Current disposition</dt><dd>{text(run.currentDisposition ?? 'No current disposition established by this run')}</dd>{run.status !== run.observedStatus && <><dt>Saved execution state</dt><dd>{named(run.status)}</dd></>}{run.failureCode ? <><dt>Execution detail</dt><dd>{named(run.failureCode)}</dd></> : null}</dl><p className="small muted">The newest attempt is shown even when it is unfinished or failed. An older successful run is not substituted for it.</p>{run.inputDifferences?.length ? <details className="guide-detail"><summary>Inspect changes since the assessment ({run.inputDifferences.length})</summary><div><Differences items={run.inputDifferences} beforeLabel="Assessment snapshot" afterLabel="Selected inputs now" /></div></details> : null}{run.findings?.length ? <details className="guide-detail"><summary>Inspect recorded obligation findings</summary><div>{run.findings.map((finding, index) => <p key={index}><strong>{obligationLabel(finding.obligationId)} · {named(finding.state)}</strong><br />{named(finding.reason)}</p>)}<p className="small muted">Read these findings with the assessment applicability and integrity shown above. Historical or stale findings do not establish current support.</p></div></details> : null}</> : <p>No assessment has been recorded for this revision. Earlier revision results remain separate.</p>}
      <div className="actions"><ChangeAction tab="assurance" label="Inspect verification plan and runs" changeId={changeId} revisionId={revisionId} actions={actions} /><ChangeAction tab="evidence" label="Inspect evidence" changeId={changeId} revisionId={revisionId} actions={actions} /></div>
      <details className="guide-detail"><summary>Supported checks and configured targets</summary><div><p>These are the configured capabilities available for human review. The report has not selected a mapping or tested a target connection.</p>{context.checks.length ? context.checks.map((check, index) => <article className="impact-catalogue" key={index}><h3>{text(check.title)}</h3><p>{text(check.rule)}</p></article>) : <p>No supported check catalogue is available.</p>}<h3>Targets matching the selected application and source</h3>{context.targetOptions.length ? context.targetOptions.map((target, index) => <article className="impact-catalogue" key={index}><h3>{text(target.name ?? target.id)}</h3><dl className="support-list"><dt>Source commit</dt><dd className="mono">{text(target.sourceRevision)}</dd><dt>Artifact digest</dt><dd className="mono">{text(target.artifactDigest)}</dd><dt>Environment digest</dt><dd className="mono">{text(target.environmentDigest)}</dd><dt>Instance</dt><dd>{text(target.instanceId)}</dd></dl></article>) : <p>No configured target matches these declared inputs. Ask the workspace operator to inspect the configuration.</p>}</div></details>
    </div>
  );
}

export function ImpactLoading() {
  return (
    <>
      <div className="heading"><div><div className="eyebrow">Declared revision impact</div><h1>Impact &amp; next checks</h1><p className="sub" role="status">Loading the saved revision context…</p></div></div>
      <section className="panel"><div className="qv-loading"><QivveraLoader size={48} /></div></section>
    </>
  );
}

/** A read-only explanation of saved revision scope; it never grants authority or queues work. */
export function ImpactPage({ report, founderReview, actions }: { report: ImpactReport; founderReview: boolean; actions: ImpactActions }) {
  const selected = report.selectedRevision, parent = report.baselineRevision, summary = report.summary;
  const changeId = report.change.id, revisionId = selected.id;
  return (
    <div id="impact-report">
      <a className="back" data-impact-tab="overview" href={changeLink(changeId, revisionId)} onClick={() => actions.selectTab('overview')}>← Back to change</a>
      <div className="heading"><div><div className="eyebrow">Declared revision impact · Revision {text(selected.number)}</div><h1>Impact &amp; next checks</h1><p className="sub">{text(report.change.title)}</p></div></div>
      {!selected.isCurrent && <div className="notice warning"><strong>Historical revision · read-only</strong><span>This report explains saved records for an earlier revision. <a data-impact-tab="obligations" href={`#/changes/${changeId}`} onClick={() => actions.selectTab('obligations')}>Open current revision →</a></span></div>}
      {founderReview && <div className="notice warning"><strong>Founder-review mode</strong><span>Same-person authority decisions are permitted and labelled. This report does not establish independent approval.</span></div>}
      <div className="notice"><span><strong>Read-only guidance.</strong> This report compares saved declarations and explains the next review or verification steps. It does not analyze source-code dependencies, prove complete scope, approve a requirement or transfer evidence.</span></div>
      <div className="actions impact-toolbar"><button className="button" id="impact-refresh" onClick={actions.refresh}>Refresh impact report</button><button className="button" id="impact-download" onClick={actions.download}>Download impact report</button><ChangeAction tab="obligations" label="Open obligations" changeId={changeId} revisionId={revisionId} actions={actions} /></div><p className="small muted impact-snapshot-note">Snapshot generated {formatDate(report.generatedAt)}. Refresh to see later edits. Download saves the exact report currently displayed and can contain business requirements and source references.</p>
      <section className="panel impact-section"><div className="panel-head"><div><h2>Revision comparison</h2><p>{parent ? <>Revision {text(parent.number)} → Revision {text(selected.number)} · direct parent relationship</> : 'No earlier revision · this is the first registered revision.'}</p></div><Badge text={selected.isCurrent ? 'CURRENT REVISION' : 'HISTORICAL REVISION'} /></div><div className="panel-body"><div className="impact-comparison">{parent ? <RevisionCard revision={parent} label="Parent revision" /> : <div><h3>No earlier revision</h3><p>There is no parent scope to compare. Review every declared obligation and any requirements that still need to be recorded.</p></div>}<RevisionCard revision={selected} label="Selected revision" /></div>{parent && <details className="guide-detail"><summary>Inspect declared revision field changes ({report.revisionDifferences.length})</summary><div>{report.revisionDifferences.length ? <Differences items={report.revisionDifferences} /> : <p>No compared revision fields differ. This does not establish unchanged software behaviour.</p>}</div></details>}</div></section>
      <section className="panel impact-section"><div className="panel-head"><div><h2>What to do next</h2><p>{selected.isCurrent ? 'Use these reasons to inspect the existing workflow. Each action rechecks the current records and your role.' : 'Historical records remain available for inspection. Open the current revision to continue work.'}</p></div></div><div className="panel-body">{report.guidance.length ? <Guidance items={report.guidance} report={report} actions={actions} /> : <p>No further report guidance is available. Inspect the full declared scope and evidence before making a separate decision.</p>}</div></section>
      <section className="panel impact-section"><div className="panel-head"><div><h2>Selected revision obligations</h2><p>Every non-rejected recorded obligation remains mandatory, including drafts and requirements with no supported mapping. These counts do not establish complete requirements.</p><div className="impact-facts"><span><strong>{text(summary['mandatory'])}</strong> mandatory</span><span><strong>{text(summary['awaitingAuthority'])}</strong> awaiting authority</span><span><strong>{text(summary['accepted'])}</strong> accepted</span><span><strong>{text(summary['rejected'])}</strong> rejected</span><span><strong>{text(summary['new'])}</strong> without copy links</span><span><strong>{text(summary['copiedUnchanged'])}</strong> copied unchanged</span><span><strong>{text(summary['copiedChanged'])}</strong> copied changed</span></div></div></div>{report.obligations.length ? report.obligations.map((item, index) => <Obligation key={index} item={item} report={report} actions={actions} />) : <div className="empty"><h3>No obligations on this revision</h3><p>An empty declared scope does not establish readiness or prove that no requirements apply.</p></div>}</section>
      <section className="panel impact-section"><div className="panel-head"><div><h2>Not carried forward</h2><p>{parent ? 'Parent obligations without a recorded copied descendant on the selected revision. Their absence does not establish that they stopped applying.' : 'There is no parent revision to inspect for omitted obligations.'}</p></div></div>{report.notCarriedForward.length ? report.notCarriedForward.map((previous, index) => <article className="impact-previous" data-impact-previous={text(previous.id)} key={index}><div className="chip-row"><Badge text={reviewLabel(previous.reviewStatus)} /><Badge text={previous.reviewStatus === 'REJECTED' ? 'HISTORICAL REJECTION' : 'REVIEW POSSIBLE SCOPE OMISSION'} kind="candidate" /></div><h3>{text(previous.statement)}</h3><p>{text(previous.notice)}</p><p className="small">{text(previous.criticality)} · Source: {text(previous.sourceReference || 'Not supplied')} · Version {text(previous.sourceVersion || 'Not supplied')}</p><div className="actions"><ChangeAction tab="obligations" label="Inspect parent obligation" changeId={changeId} revisionId={previous.revisionId} actions={actions} /></div></article>) : <div className="panel-body"><p>{parent ? 'Every parent obligation has a recorded descendant, or the parent contained no obligations. This does not establish complete scope.' : 'No parent comparison is available.'}</p></div>}</section>
      <section className="panel impact-section"><div className="panel-head"><div><h2>Assessment &amp; verification context</h2><p>Authority, mappings and execution evidence retain their existing meanings and boundaries.</p></div></div><Assessment report={report} actions={actions} /></section>
      <section className="panel impact-section"><div className="panel-head"><h2>Report boundary</h2></div><div className="panel-body"><ul>{(report.limitations ?? []).map((item, index) => <li key={index}>{text(item)}</li>)}</ul><details className="guide-detail"><summary>Snapshot identity</summary><div><dl className="support-list"><dt>Report format</dt><dd>{text(report.schema)}</dd><dt>Review mode</dt><dd>{report.reviewMode === 'founder-review' ? 'Founder review · same-person decisions permitted' : report.reviewMode === 'independent' ? 'Independent review mode' : 'Not stated in this report'}</dd><dt>Generated at</dt><dd>{text(report.generatedAt)}</dd><dt>Snapshot digest</dt><dd className="mono" data-impact-digest="">{text(report.snapshotDigest)}</dd><dt>Selected revision</dt><dd className="mono">{text(selected.id)}</dd>{report.assurance.scopeDigest ? <><dt>Declared scope digest</dt><dd className="mono">{text(report.assurance.scopeDigest)}</dd></> : null}</dl><p className="small muted">A digest identifies report content. It is not a signature, trusted timestamp or approval. This report is computed from saved records; opening it does not save a review decision.</p></div></details></div></section>
    </div>
  );
}
