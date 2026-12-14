import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CapIcon, KIND_ICON } from './CaptureIcons';
import {
  RESULT_LIMIT, fallbackNote, issueKind, relativeTime, statusTone, typeLabel, untilTime,
  type IssueRow, type PreviewState, type SearchResult,
} from './capture-model';

/** The "From Jira" tab: find an issue (the index first, live Jira as the fallback), read it into a preview that saves nothing, then create the change. */

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function SearchForm({ busy, onSearch }: { busy: string; onSearch: (q: string, direct?: boolean) => void }) {
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const submit = (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); onSearch(query.trim()); };
  const searching = busy === 'search';
  return (
    <form className="cap-search" role="search" aria-label="Search issues" onSubmit={submit} aria-busy={searching}>
      <label htmlFor="jira-search">Issue key or words</label>
      <div className="cap-search-row">
        <div className="cap-search-field">
          <CapIcon name="search" className="cap-search-icon" />
          <input id="jira-search" name="jira-search" ref={input} value={query} onChange={e => setQuery(e.target.value)} maxLength={100}
            aria-describedby="jira-search-hint" autoComplete="off" spellCheck={false} placeholder="Key, or words from the title" />
          {query ? <button type="button" className="cap-clear" aria-label="Clear search" onClick={() => { setQuery(''); input.current?.focus(); }}><CapIcon name="clear" /></button> : null}
        </div>
        <button type="submit" className="button primary cap-search-button" aria-disabled={busy ? true : undefined}>{searching ? 'Searching…' : 'Search'}</button>
      </div>
      <p id="jira-search-hint" className="small muted">Looks in this application's index first, then in its Jira projects.</p>
    </form>
  );
}

function Steps() {
  return (
    <ol className="cap-steps" aria-label="How it works">
      <li><span className="cap-step-num" aria-hidden="true">1</span><div><strong>Find the issue</strong><p>Type the Jira issue key, or words from its title or description.</p></div></li>
      <li><span className="cap-step-num" aria-hidden="true">2</span><div><strong>Check the preview</strong><p>Qivvera reads the issue from Jira and shows the change it would create. Nothing is saved yet.</p></div></li>
      <li><span className="cap-step-num" aria-hidden="true">3</span><div><strong>Create the change</strong><p>Qivvera confirms the issue has not changed in Jira since you looked, then saves it.</p></div></li>
    </ol>
  );
}

function Skeleton() {
  return (
    <ul className="cap-results" aria-hidden="true">
      {[0, 1, 2, 3].map(i => <li key={i} className="cap-skeleton"><span className="cap-skel cap-skel-icon" /><span className="cap-skel-lines"><span className="cap-skel cap-skel-line short" /><span className="cap-skel cap-skel-line" /><span className="cap-skel cap-skel-line mid" /></span></li>)}
    </ul>
  );
}

function IssueItem({ issue, selected, loading, busy, onPick }: { issue: IssueRow; selected: boolean; loading: boolean; busy: boolean; onPick: (key: string) => void }) {
  const kind = issueKind(issue.type), when = relativeTime(issue.updated);
  const info = `cap-issue-${issue.key}-info`;
  return (
    <li>
      <button type="button" id={`cap-issue-${issue.key}`} className={`cap-issue${selected ? ' is-selected' : ''}`} aria-label={`Preview ${issue.key}`} aria-describedby={info}
        aria-pressed={selected} aria-busy={loading || undefined} aria-disabled={busy ? true : undefined} onClick={() => onPick(issue.key)}>
        <span className={`cap-kind cap-kind-${kind}`}><CapIcon name={KIND_ICON[kind]} /></span>
        <span className="cap-issue-main" id={info}>
          <span className="cap-issue-top"><strong className="cap-key">{issue.key}</strong>{issue.type ? <span className="cap-type">{issue.type}</span> : null}</span>
          <span className="cap-summary">{issue.summary || 'No summary'}</span>
          <span className="cap-issue-meta">
            {issue.status ? <span className={`pill ${statusTone(issue.status)}`}>{issue.status}</span> : null}
            {when ? <span className="cap-when"><CapIcon name="clock" />Updated {when}</span> : null}
          </span>
        </span>
        <span className="cap-go" aria-hidden="true">{loading ? <span className="cap-spin" /> : <CapIcon name="chevron" />}</span>
      </button>
    </li>
  );
}

/** Where these results came from, and how fresh they are. The preview always reads live Jira, whatever answered here. */
function SourceNote({ result, busy, onDirect }: { result: SearchResult; busy: boolean; onDirect: () => void }) {
  const { source, indexedAt, semantic, fallback } = result;
  const age = indexedAt ? relativeTime(indexedAt) : '';
  const why = fallbackNote(fallback);
  return (
    <div className="cap-source">
      <p className="cap-source-line">
        <span className={`pill cap-pill ${source === 'INDEX' ? 'tone-active' : 'tone-draft'}`}><CapIcon name={source === 'INDEX' ? 'index' : 'ticket'} />{source === 'INDEX' ? 'From the index' : 'Live from Jira'}</span>
        <span className="small muted">
          {source === 'INDEX' ? `${age ? `Index updated ${age}. ` : ''}${semantic ? 'Matched by words and meaning. ' : ''}Preview reads the issue live from Jira.` : why}
        </span>
      </p>
      {source === 'INDEX' ? <button type="button" className="cap-link" aria-disabled={busy ? true : undefined} onClick={() => { if (!busy) onDirect(); }}>Search Jira directly</button> : null}
    </div>
  );
}

function Results({ result, searching, busy, pendingKey, selectedKey, onPick, onDirect }: {
  result: SearchResult | null; searching: boolean; busy: boolean; pendingKey: string; selectedKey: string; onPick: (key: string) => void; onDirect: () => void;
}) {
  if (searching) return <Skeleton />;
  if (!result) return <Steps />;
  const { issues, q } = result;
  if (!issues.length) {
    return (
      <div className="cap-empty">
        <span className="cap-empty-icon"><CapIcon name="search" /></span>
        <h2>No issues found</h2>
        <p>{result.direct ? `Nothing matched “${q}” in this application's Jira projects.` : `Nothing matched “${q}” in the index or in this application's Jira projects.`}</p>
        <p className="small muted">{fallbackNote(result.fallback)} Jira matches whole words, so try a complete word, or paste the full issue key.</p>
      </div>
    );
  }
  return (
    <>
      <div className="cap-results-head">
        <h2>{plural(issues.length, 'issue', 'issues')} for “{q}”</h2>
        {issues.length > 1 ? <p className="small muted">{result.source === 'INDEX' ? 'Best match first.' : 'Most recently updated first.'}</p> : null}
      </div>
      <SourceNote result={result} busy={busy} onDirect={onDirect} />
      <ul className="cap-results">{issues.map(issue => <IssueItem key={issue.key} issue={issue} selected={selectedKey === issue.key} loading={pendingKey === issue.key} busy={busy} onPick={onPick} />)}</ul>
      {issues.length >= RESULT_LIMIT ? <p className="small muted cap-limit">Showing the {RESULT_LIMIT} {result.source === 'INDEX' ? 'best' : 'most recently updated'} matches. Use more words, or the issue key, to narrow them.</p> : null}
    </>
  );
}

function Chips({ items, empty }: { items: readonly string[]; empty: string }) {
  return items.length ? <ul className="cap-chips">{items.map(item => <li key={item} className="cap-chip">{item}</li>)}</ul> : <span className="muted">{empty}</span>;
}

function PreviewCard({ preview, busy, onCancel, onCreate }: { preview: PreviewState; busy: string; onCancel: () => void; onCreate: () => void }) {
  const { data } = preview;
  const card = useRef<HTMLDivElement>(null), heading = useRef<HTMLHeadingElement>(null);
  // The preview opens: move focus to it, and on a narrow screen (where it sits under the results) bring it into view.
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    if (window.matchMedia?.('(max-width: 999px)').matches)
      card.current?.scrollIntoView?.({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }, []);
  const until = untilTime(preview.expiresAt), creating = busy === 'create';
  return (
    <div className="cap-preview" ref={card}>
      {/* The body scrolls when the card is taller than the window, so it is a named region the keyboard can reach. */}
      <div className="cap-preview-body" role="region" aria-labelledby="preview-heading" tabIndex={0}>
        <div className="cap-preview-top">
          <span className="pill tone-draft cap-pill"><CapIcon name="eye" />Preview, not saved</span>
          <a className="cap-extlink" href={data.url} target="_blank" rel="noreferrer noopener">Open in Jira<CapIcon name="external" /></a>
        </div>
        <h2 id="preview-heading" tabIndex={-1} ref={heading}>Preview: {data.issueKey}</h2>
        <p className="small muted">Only you can create the change from this preview{until ? `, until ${until}` : ''}.</p>
        <p className="cap-title">{data.title}</p>
        <dl className="cap-fields">
          <div className="cap-field"><dt>Intent</dt><dd className="preserve-lines">{data.intent || 'None in Jira.'}</dd></div>
          <div className="cap-field cap-field-inline"><dt>Change type</dt><dd><span className="pill tone-active">{typeLabel(data.changeType)}</span></dd></div>
          <div className="cap-field"><dt>Components</dt><dd><Chips items={data.components} empty="None" /></dd></div>
          <div className="cap-field"><dt>Acceptance criteria</dt><dd>{data.acceptanceCriteria.length ? <ol className="cap-criteria">{data.acceptanceCriteria.map((c, i) => <li key={i}>{c}</li>)}</ol> : <span className="muted">None found</span>}</dd></div>
          <div className="cap-field"><dt>Related issues</dt><dd><Chips items={data.linkedIssueKeys} empty="None" /></dd></div>
        </dl>
        {data.notes.length ? <div className="cap-notes"><CapIcon name="info" /><ul>{data.notes.map((n, i) => <li key={i}>{n}</li>)}</ul></div> : null}
      </div>
      <div className="cap-preview-foot">
        <button type="button" className="button" onClick={onCancel} aria-disabled={busy ? true : undefined}>Cancel</button>
        <button type="button" className="button primary" onClick={onCreate} aria-disabled={busy ? true : undefined}>{creating ? 'Creating…' : `Create change from ${data.issueKey}`}</button>
      </div>
    </div>
  );
}

export function JiraPanel({ busy, pendingKey, result, preview, onSearch, onPreview, onCancel, onCreate }: {
  busy: string; pendingKey: string; result: SearchResult | null; preview: PreviewState | null;
  onSearch: (q: string, direct?: boolean) => void; onPreview: (key: string) => void; onCancel: () => void; onCreate: () => void;
}) {
  const status = busy === 'search' ? 'Searching…' : busy === 'preview' && pendingKey ? `Reading ${pendingKey} from Jira…`
    : result ? (result.issues.length ? `${plural(result.issues.length, 'issue', 'issues')} found ${result.source === 'INDEX' ? 'in the index' : 'in Jira'}.` : 'No issues found.') : '';
  // Not while a request is running: a Cancel pressed during Create would hide the preview, then the change would still be created.
  const cancel = () => { if (busy) return; const key = preview?.data.issueKey; onCancel(); if (key) document.getElementById(`cap-issue-${key}`)?.focus(); };
  return (
    <div className="cap-jira">
      <div className="cap-find">
        <SearchForm busy={busy} onSearch={onSearch} />
        <p className="sr-only" role="status">{status}</p>
        <Results result={result} searching={busy === 'search'} busy={!!busy} pendingKey={pendingKey} selectedKey={preview?.data.issueKey ?? ''} onPick={onPreview} onDirect={() => result && onSearch(result.q, true)} />
      </div>
      <div className="cap-side">
        {preview ? <PreviewCard key={preview.id} preview={preview} busy={busy} onCancel={cancel} onCreate={onCreate} />
          : <div className="cap-placeholder"><span className="cap-empty-icon"><CapIcon name="eye" /></span><strong>Your preview appears here</strong><p>Choose an issue to see the title, intent and acceptance criteria Qivvera would use. Nothing is saved until you create the change.</p></div>}
      </div>
    </div>
  );
}
