import { useState, type FormEvent } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';

/**
 * Capture New Change (spec/obligation-workflow, prototype screen 2): from a Jira issue, or typed in a form.
 *
 * - From Jira: search the application's Jira projects, preview one issue (nothing is saved), then create the change.
 *   The server checks the issue against Jira again on create; if it changed, the person is asked to preview again.
 * - Form: the same fields a Jira import fills.
 * Everything shown comes from the server as plain text; nothing here is rendered as HTML.
 */

interface IssueRow { readonly key: string; readonly summary: string; readonly type: string; readonly status: string }
interface Preview {
  readonly issueKey: string; readonly url: string; readonly title: string; readonly intent: string; readonly changeType: string;
  readonly components: readonly string[]; readonly acceptanceCriteria: readonly string[]; readonly linkedIssueKeys: readonly string[]; readonly notes: readonly string[];
}
const CHANGE_TYPES: readonly [string, string][] = [['FEATURE', 'Feature'], ['BUG_FIX', 'Bug fix'], ['SECURITY', 'Security'], ['REFACTOR', 'Refactor'], ['CONFIGURATION', 'Configuration'], ['OTHER', 'Other']];
const typeLabel = (value: string) => CHANGE_TYPES.find(([v]) => v === value)?.[1] ?? value;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const commaList = (value: FormDataEntryValue | null) => String(value ?? '').split(',').map(v => v.trim()).filter(Boolean);
const lineList = (value: FormDataEntryValue | null) => String(value ?? '').split('\n').map(v => v.trim()).filter(Boolean);

export function CapturePage({ api, applicationId, applicationName, onCreated }: {
  api: Api; applicationId: string; applicationName: string; onCreated: (changeId: string) => Promise<void>;
}) {
  const base = `/api/applications/${applicationId}`;
  const [tab, setTab] = useState<'jira' | 'form'>('jira');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [issues, setIssues] = useState<readonly IssueRow[] | null>(null);
  const [preview, setPreview] = useState<{ id: string; expiresAt: string; data: Preview } | null>(null);

  async function run(label: string, work: () => Promise<void>) {
    if (busy) return;
    setBusy(label); setError('');
    try { await work(); }
    catch (err) { if (!isSessionEnded(err)) setError(message(err)); }
    finally { setBusy(''); }
  }
  const search = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const q = String(new FormData(event.currentTarget).get('jira-search') ?? '').trim();
    if (!q) { setError('Enter an issue key or words to search for.'); return; }
    void run('search', async () => {
      setPreview(null);
      const answer = await api(`${base}/jira/issues?q=${encodeURIComponent(q)}`) as { issues: IssueRow[] };
      setIssues(answer.issues);
    });
  };
  const showPreview = (key: string) => run('preview', async () => {
    const answer = await api(`${base}/changes/jira-preview`, { method: 'POST', data: { issueKey: key } }) as { previewId: string; expiresAt: string; preview: Preview };
    setPreview({ id: answer.previewId, expiresAt: answer.expiresAt, data: answer.preview });
  });
  const createFromPreview = () => run('create', async () => {
    const answer = await api(`${base}/changes`, { method: 'POST', data: { previewId: preview!.id } }) as { change: { id: string } };
    await onCreated(answer.change.id);
  });
  const createFromForm = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const element = event.currentTarget;
    if (!element.reportValidity()) return;
    const data = new FormData(element);
    void run('create', async () => {
      const answer = await api(`${base}/changes`, { method: 'POST', data: { form: {
        title: String(data.get('change-title') ?? '').trim(), intent: String(data.get('change-intent') ?? '').trim(), changeType: String(data.get('change-type')),
        components: commaList(data.get('change-components')), acceptanceCriteria: lineList(data.get('change-criteria')), linkedIssueKeys: commaList(data.get('change-links')).map(k => k.toUpperCase()),
      } } }) as { change: { id: string } };
      await onCreated(answer.change.id);
    });
  };

  return (
    <div className="registration">
      <div className="heading"><div><h1>Capture new change</h1><p className="sub">For {applicationName}. Describe what is changing and why; everything Qivvera collects later is gathered around this change.</p></div></div>
      <div className="form-error" role="alert">{error}</div>
      <div role="tablist" aria-label="How to capture the change" className="actions">
        <button type="button" role="tab" id="tab-jira" aria-controls="panel-jira" aria-selected={tab === 'jira'} className={tab === 'jira' ? 'button primary' : 'button'} onClick={() => setTab('jira')}>From Jira</button>
        <button type="button" role="tab" id="tab-form" aria-controls="panel-form" aria-selected={tab === 'form'} className={tab === 'form' ? 'button primary' : 'button'} onClick={() => setTab('form')}>Form</button>
      </div>

      <section id="panel-jira" role="tabpanel" aria-labelledby="tab-jira" hidden={tab !== 'jira'} className="panel"><div className="panel-body">
        <form onSubmit={search} aria-busy={busy === 'search'}>
          <div className="form-field"><label htmlFor="jira-search">Issue key or words</label>
            <input id="jira-search" name="jira-search" maxLength={100} aria-describedby="jira-search-hint" autoComplete="off" />
            <p id="jira-search-hint" className="small muted">Searches only this application's Jira projects.</p></div>
          <div className="form-actions"><button type="submit" className="button" disabled={!!busy}>{busy === 'search' ? 'Searching…' : 'Search Jira'}</button></div>
        </form>
        <div aria-live="polite">
          {issues && !issues.length ? <p>No issues found. Try an issue key such as VP-184.</p> : null}
          {issues?.length ? <ul className="check-results">{issues.map(issue =>
            <li key={issue.key}><button type="button" className="button" disabled={!!busy} onClick={() => void showPreview(issue.key)} aria-label={`Preview ${issue.key}`}>Preview</button> <strong>{issue.key}</strong> · {issue.type} · {issue.summary}</li>)}</ul> : null}
        </div>
        {preview ? (
          <section aria-labelledby="preview-heading" className="panel"><div className="panel-body">
            <h2 id="preview-heading">Preview: {preview.data.issueKey}</h2>
            <p className="small muted"><span className="pill">Preview, not saved</span> Only you can create the change from this preview, until {new Date(preview.expiresAt).toLocaleTimeString()}. <a href={preview.data.url} target="_blank" rel="noreferrer noopener">Open in Jira</a></p>
            <dl className="capture-preview">
              <dt>Title</dt><dd>{preview.data.title}</dd>
              <dt>Intent</dt><dd className="preserve-lines">{preview.data.intent || 'None in Jira.'}</dd>
              <dt>Change type</dt><dd>{typeLabel(preview.data.changeType)}</dd>
              <dt>Components</dt><dd>{preview.data.components.join(', ') || 'None'}</dd>
              <dt>Acceptance criteria</dt><dd>{preview.data.acceptanceCriteria.length ? <ol>{preview.data.acceptanceCriteria.map((c, i) => <li key={i}>{c}</li>)}</ol> : 'None found'}</dd>
              <dt>Related issues</dt><dd>{preview.data.linkedIssueKeys.join(', ') || 'None'}</dd>
            </dl>
            {preview.data.notes.length ? <ul className="small muted">{preview.data.notes.map((n, i) => <li key={i}>{n}</li>)}</ul> : null}
            <div className="form-actions">
              <button type="button" className="button" onClick={() => setPreview(null)} disabled={!!busy}>Cancel</button>
              <button type="button" className="button primary" onClick={() => void createFromPreview()} disabled={!!busy}>{busy === 'create' ? 'Creating…' : `Create change from ${preview.data.issueKey}`}</button>
            </div>
          </div></section>
        ) : null}
      </div></section>

      <section id="panel-form" role="tabpanel" aria-labelledby="tab-form" hidden={tab !== 'form'} className="panel"><div className="panel-body">
        <form onSubmit={createFromForm}>
          <div className="form-field"><label htmlFor="change-title">Title *</label><input id="change-title" name="change-title" required maxLength={160} autoComplete="off" /></div>
          <div className="form-field"><label htmlFor="change-intent">Intent: what changes and why</label><textarea id="change-intent" name="change-intent" maxLength={4000}></textarea></div>
          <div className="form-field"><label htmlFor="change-type">Change type *</label>
            <select id="change-type" name="change-type" defaultValue="FEATURE">{CHANGE_TYPES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
          <div className="form-field"><label htmlFor="change-components">Components</label><input id="change-components" name="change-components" aria-describedby="change-components-hint" autoComplete="off" /><p id="change-components-hint" className="small muted">Comma-separated, such as Payments, Supplier onboarding</p></div>
          <div className="form-field"><label htmlFor="change-criteria">Acceptance criteria</label><textarea id="change-criteria" name="change-criteria" aria-describedby="change-criteria-hint"></textarea><p id="change-criteria-hint" className="small muted">One per line</p></div>
          <div className="form-field"><label htmlFor="change-links">Related Jira issues</label><input id="change-links" name="change-links" aria-describedby="change-links-hint" autoComplete="off" /><p id="change-links-hint" className="small muted">Comma-separated keys, such as VP-170, INC-31. Linked issues are the strongest signal when Qivvera looks for related stories, bugs and incidents.</p></div>
          <div className="form-actions"><button type="submit" className="button primary" disabled={!!busy}>{busy === 'create' ? 'Creating…' : 'Create change'}</button></div>
        </form>
      </div></section>
    </div>
  );
}
