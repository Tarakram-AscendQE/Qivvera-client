import { useRef, useState, type FormEvent } from 'react';
import { isSessionEnded, type Api } from '../shell-contract';
import type { LoadedSpec } from './ApiDescriptionField';
import { ApplicationFields, SECRET_FIELDS, SECTIONS, apiSpecFrom, integrationsFrom, labelOf, pill, value, type IntegrationResult, type SavedForm } from './RegistrationPage';
import { BackLink } from '../shared/BackLink';
import { EmbeddingConsentSection, type EmbeddingConsent } from './EmbeddingConsentSection';

/**
 * Edit application: the registration form, filled in with the saved details (ApplicationFields with `saved`).
 *
 * - Saved secrets are never shown. A secret left empty keeps the saved one; the server allows that only for the same
 *   destination (repository, Jira site and account) and asks for it again otherwise (SECRET_REQUIRED).
 * - Only what changed is sent: the changed connections to PATCH /api/applications/:id/integrations, which checks them
 *   all before saving any; then a new name or description to PATCH /api/applications/:id. The two are separate
 *   writes, so the message says exactly what was saved when the second one is refused.
 * - Secrets are read from the form at the moment of the request, never held in state, and the form is reset after
 *   a save. A write whose answer was lost may have been saved: the message says so, and nothing is retried.
 * - Processing consent, for an application registered without it, is its own write (EmbeddingConsentSection), not part of Save changes.
 */
export interface EditApplicationData {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly form: SavedForm;
  readonly embeddingConsent: EmbeddingConsent | null;
}

/** The connections whose fields differ from the saved values, or whose secret was entered. */
function changedSections(data: FormData, saved: SavedForm, upload: LoadedSpec | null): string[] {
  return SECTIONS.filter(section => {
    if (section.kind === 'XRAY') return !!(value(data, 'xray-client-id') || value(data, 'xray-client-secret'));
    if (section.kind === 'GITHUB_DEVELOPMENT' && 'apiSpec' in apiSpecFrom(data, upload)) return true;
    return section.fields.some(id => id.startsWith('dev-api-spec') ? false
      : SECRET_FIELDS.has(id) ? !!value(data, id) : value(data, id) !== (saved.values[id] ?? ''));
  }).map(section => section.key);
}

/** The results of a check the server refused (ApiError.results), when it sent them. */
function resultsOf(error: unknown): readonly IntegrationResult[] | null {
  const results = (error as { results?: unknown } | null)?.results;
  return Array.isArray(results) ? results as IntegrationResult[] : null;
}

/** True when the server answered with a refusal: nothing was written. Otherwise the outcome is unknown. */
const refused = (error: unknown): boolean => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500;
};

export function EditApplicationPage({ api, data, onSaved }: { api: Api; data: EditApplicationData; onSaved: (connections: boolean) => Promise<void> }) {
  const form = useRef<HTMLFormElement>(null);
  const [results, setResults] = useState<readonly IntegrationResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [upload, setUpload] = useState<LoadedSpec | null>(null);
  const byKind = new Map((results ?? []).map(r => [r.kind, r]));
  const failureIds = (kind: string) => (byKind.get(kind) && !byKind.get(kind)!.ok ? [`result-${kind}`] : []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const element = event.currentTarget;
    if (busy || !element.reportValidity()) return;
    const entered = new FormData(element);
    const sections = changedSections(entered, data.form, upload);
    const name = value(entered, 'app-name'), description = value(entered, 'app-description');
    const details = name !== data.name || description !== data.description;
    if (value(entered, 'xray-region') !== (data.form.values['xray-region'] ?? 'global') && !sections.includes('xray')) {
      setError('To change the Xray region, enter its client ID and secret too.'); return;
    }
    if (!sections.length && !details) { setError('Nothing changed. Edit a detail, then save.'); return; }
    setBusy(true); setError(''); setResults(null);
    let connectionsSaved = false;
    try {
      if (sections.length) {
        const all = integrationsFrom(entered, upload) as Record<string, unknown>;
        const answer = await api(`/api/applications/${data.id}/integrations`, { method: 'PATCH', data: Object.fromEntries(sections.map(key => [key, all[key]])) }) as { results?: readonly IntegrationResult[] };
        connectionsSaved = true;
        setResults(answer.results ?? null);
      }
      if (details) await api(`/api/applications/${data.id}`, { method: 'PATCH', data: { name, description } });
      element.reset(); // the secrets leave the page with the save
      setUpload(null);
      await onSaved(connectionsSaved);
    } catch (err) {
      if (isSessionEnded(err)) return;
      const checked = resultsOf(err);
      if (checked) setResults(checked);
      const message = err instanceof Error ? err.message : String(err);
      const outcome = refused(err) ? '' : ' It may have been saved: reload the application before trying again.';
      setError(connectionsSaved ? `The connections were checked and saved. The name and description were not: ${message}${outcome}` : message + outcome);
    } finally { setBusy(false); }
  }

  return (
    <form ref={form} className="registration reg-page reg-edit" onSubmit={event => void save(event)} aria-busy={busy}
      onInvalidCapture={event => { const block = (event.target as HTMLElement).closest('details'); if (block) block.open = true; }}>
      <BackLink href={`#/applications/${data.id}`} to={data.name} />
      <div className="heading"><div><h1>Edit {data.name}</h1>
        <p className="sub">Change any detail, then save. Saved tokens and keys are never shown: leave one empty to keep it. A new repository, Jira site or account needs its token again. Every changed connection is checked before anything is saved.</p></div></div>
      <div className="form-error" role="alert">{error}</div>

      <ApplicationFields failureIds={failureIds} upload={upload} onUpload={setUpload} onSpecChange={() => setError('')} saved={data.form} />
      <EmbeddingConsentSection api={api} applicationId={data.id} saved={data.embeddingConsent} />

      <section className="reg-card reg-save" aria-labelledby="edit-save"><div className="reg-card-body">
        <h2 id="edit-save">Save changes</h2>
        <p className="small muted">Only what you changed is sent. A changed connection is saved only when every changed connection passes its check.</p>
        {results?.length ? (
          <ul className="check-results" aria-label="Check results" aria-live="polite">
            {results.map(result => <li key={result.kind}>{pill(result)} <span id={`result-${result.kind}`}>{result.message || labelOf(result.kind)}{result.note ? ` ${result.note}` : ''}</span></li>)}
          </ul>) : null}
        <div className="form-actions">
          <a className="button" href={`#/applications/${data.id}`}>Cancel</a>
          <button type="submit" className="button primary" disabled={busy}>{busy ? 'Checking and saving…' : 'Save changes'}</button>
        </div>
      </div></section>
    </form>
  );
}
