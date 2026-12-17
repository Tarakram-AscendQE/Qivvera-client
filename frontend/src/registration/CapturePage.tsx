import { useState, type FormEvent, type KeyboardEvent } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { FormPanel } from './CaptureForm';
import { CapIcon } from './CaptureIcons';
import { JiraPanel } from './CaptureJira';
import { commaList, lineList, message, toSearchResult, type Preview, type PreviewState, type SearchAnswer, type SearchResult } from './capture-model';
import { BackLink } from '../shared/BackLink';

/**
 * Capture New Change (spec/obligation-workflow, prototype screen 2): from a Jira issue, or typed in a form.
 *
 * - From Jira: search (the application's index first, live Jira when the index has nothing or the person asks), preview one
 *   issue (nothing is saved), then create the change. Preview and create read live Jira, so an out-of-date index row
 *   cannot be imported unseen; if the issue changed, the person is asked to preview again.
 * - Form: the same fields a Jira import fills.
 * Everything shown comes from the server as plain text; nothing here is rendered as HTML.
 * One request at a time: a second click while one is running does nothing.
 */

const TABS = [['jira', 'From Jira', 'ticket'], ['form', 'Form', 'form']] as const;
type Tab = (typeof TABS)[number][0];

export function CapturePage({ api, applicationId, applicationName, onCreated }: {
  api: Api; applicationId: string; applicationName: string; onCreated: (changeId: string) => Promise<void>;
}) {
  const base = `/api/applications/${applicationId}`;
  const [tab, setTab] = useState<Tab>('jira');
  const [busy, setBusy] = useState('');
  const [pendingKey, setPendingKey] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState<SearchResult | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);

  async function run(label: string, work: () => Promise<void>) {
    if (busy) return;
    setBusy(label); setError('');
    try { await work(); }
    catch (err) { if (!isSessionEnded(err)) setError(message(err)); }
    finally { setBusy(''); setPendingKey(''); }
  }
  /** The index answers first; `direct` asks for live Jira instead (source=jira). */
  const search = (q: string, direct = false) => {
    if (busy) return;
    if (!q) { setError('Enter an issue key or words to search for.'); return; }
    void run('search', async () => {
      setPreview(null);
      const answer = await api(`${base}/jira/issues?q=${encodeURIComponent(q)}${direct ? '&source=jira' : ''}`) as SearchAnswer;
      setResult(toSearchResult(q, answer, direct));
    });
  };
  const showPreview = (key: string) => {
    if (busy) return;
    setPendingKey(key);
    void run('preview', async () => {
      const answer = await api(`${base}/changes/jira-preview`, { method: 'POST', data: { issueKey: key } }) as { previewId: string; expiresAt: string; preview: Preview };
      setPreview({ id: answer.previewId, expiresAt: answer.expiresAt, data: answer.preview });
    });
  };
  const createFromPreview = () => run('create', async () => {
    const answer = await api(`${base}/changes`, { method: 'POST', data: { previewId: preview!.id } }) as { change: { id: string } };
    await onCreated(answer.change.id);
  });
  const createFromForm = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const element = event.currentTarget;
    if (busy || !element.reportValidity()) return;
    const data = new FormData(element);
    void run('create', async () => {
      const answer = await api(`${base}/changes`, { method: 'POST', data: { form: {
        title: String(data.get('change-title') ?? '').trim(), intent: String(data.get('change-intent') ?? '').trim(), changeType: String(data.get('change-type')),
        components: commaList(data.get('change-components')), acceptanceCriteria: lineList(data.get('change-criteria')), linkedIssueKeys: commaList(data.get('change-links')).map(k => k.toUpperCase()),
      } } }) as { change: { id: string } };
      await onCreated(answer.change.id);
    });
  };
  /** Arrow keys, Home and End move between the tabs (WAI-ARIA tabs pattern); only the selected tab is in the Tab order. */
  const tabKeys = (event: KeyboardEvent<HTMLButtonElement>) => {
    const at = TABS.findIndex(([id]) => id === tab);
    const to = event.key === 'ArrowRight' ? (at + 1) % TABS.length : event.key === 'ArrowLeft' ? (at + TABS.length - 1) % TABS.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : -1;
    if (to < 0) return;
    event.preventDefault();
    const next = TABS[to]![0];
    setTab(next);
    document.getElementById(`tab-${next}`)?.focus();
  };

  return (
    <div className="registration cap-page">
      <div className="heading"><div>
        <BackLink className="cap-back" href={`#/applications/${applicationId}`} to={applicationName}><CapIcon name="back" />Back</BackLink>
        <h1>Capture new change request</h1>
        <p className="sub">For {applicationName}. Describe what is changing and why; everything Qivvera collects later is gathered around this change.</p>
      </div></div>
      <div className="form-error" role="alert">{error ? <><CapIcon name="warn" /><span>{error}</span></> : null}</div>
      <div role="tablist" aria-label="How to capture the change" className="cap-tabs">
        {TABS.map(([id, label, icon]) =>
          <button key={id} type="button" role="tab" id={`tab-${id}`} aria-controls={`panel-${id}`} aria-selected={tab === id} tabIndex={tab === id ? 0 : -1}
            className="cap-tab" onClick={() => setTab(id)} onKeyDown={tabKeys}><CapIcon name={icon} />{label}</button>)}
      </div>

      <section id="panel-jira" role="tabpanel" aria-labelledby="tab-jira" hidden={tab !== 'jira'} className="cap-panel">
        <JiraPanel busy={busy} pendingKey={pendingKey} result={result} preview={preview} onSearch={search} onPreview={showPreview} onCancel={() => { if (!busy) setPreview(null); }} onCreate={() => void createFromPreview()} />
      </section>
      <section id="panel-form" role="tabpanel" aria-labelledby="tab-form" hidden={tab !== 'form'} className="cap-panel">
        <FormPanel busy={busy} onSubmit={createFromForm} />
      </section>
    </div>
  );
}
