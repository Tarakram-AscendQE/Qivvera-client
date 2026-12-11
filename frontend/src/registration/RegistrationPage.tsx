import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { isSessionEnded } from '../shell-contract';
import type { Api } from '../shell-contract';
import { ApiDescriptionField, type LoadedSpec } from './ApiDescriptionField';

/**
 * Register an application for the obligation workflow (spec/obligation-workflow, prototype screen 1).
 *
 * Security rules this screen keeps:
 * - Secrets (tokens, API keys, client secret) live only in their password inputs. They are read from the form at
 *   the moment of a request, never held in React state, the URL or a query cache, and the form is cleared after a
 *   save.
 * - "Register application" is enabled only after a check that passed for exactly the values on screen: any edit
 *   invalidates the last result, because the server checks again on save anyway and refuses on any failure.
 * - Results come from the server, which never returns a secret.
 *
 * Accessibility: every control has a label; hints and failures are linked with aria-describedby; results are
 * announced politely; status is written in words, not only colour.
 */

export interface IntegrationResult {
  readonly kind: string;
  readonly label: string;
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly note: string | null;
}

/**
 * The form's sections, the integration kind each one checks, and the field ids that belong to it. An optional section
 * (Xray: not every team has Xray Cloud) is sent only when one of its own fields is filled in, and is then checked in full.
 */
const SECTIONS: readonly { readonly kind: string; readonly fields: readonly string[]; readonly optional?: true }[] = [
  { kind: 'GITHUB_DEVELOPMENT', fields: ['dev-url', 'dev-token', 'dev-api-spec-source', 'dev-api-spec-file', 'dev-api-spec-text'] },
  { kind: 'GITHUB_POLICIES', fields: ['pol-url', 'pol-token'] },
  { kind: 'GITHUB_AUTOMATION', fields: ['aut-url', 'aut-token'] },
  { kind: 'JIRA', fields: ['jira-site', 'jira-email', 'jira-token', 'jira-projects', 'jira-story-types', 'jira-bug-types', 'jira-incident-types', 'jira-ac-field'] },
  { kind: 'XRAY', fields: ['xray-region', 'xray-client-id', 'xray-client-secret'], optional: true },
  { kind: 'OPENROUTER', fields: ['or-key', 'or-model'] },
];

/** Only these fields are checked, so only an edit to one of them invalidates the last check. */
const CHECKED_FIELDS = new Set(SECTIONS.flatMap(s => s.fields));

const words = (value: FormDataEntryValue | null): string[] => String(value ?? '').split(',').map(v => v.trim()).filter(Boolean);
const value = (data: FormData, id: string): string => String(data.get(id) ?? '').trim();

/**
 * The development repository's API description: only the selected source is sent. An uploaded file (`upload`, read
 * by ApiDescriptionField) or pasted text; nothing when the chosen source is empty.
 */
function apiSpecFrom(data: FormData, upload: LoadedSpec | null) {
  if (value(data, 'dev-api-spec-source') === 'TEXT') {
    const text = String(data.get('dev-api-spec-text') ?? ''); // exactly as pasted: the server keeps the text unchanged
    return text.trim() ? { apiSpec: { source: 'TEXT', text } } : {};
  }
  return upload ? { apiSpec: { source: 'UPLOAD', name: upload.name, text: upload.text } } : {};
}

/** The request body for the integrations, read from the form at the moment of the request. Xray only when filled in. */
export function integrationsFrom(data: FormData, upload: LoadedSpec | null = null) {
  const repo = (prefix: string) => ({ repositoryUrl: value(data, `${prefix}-url`), token: value(data, `${prefix}-token`) });
  const acceptance = value(data, 'jira-ac-field');
  return {
    development: { ...repo('dev'), ...apiSpecFrom(data, upload) },
    policies: repo('pol'), automation: repo('aut'),
    jira: {
      siteUrl: value(data, 'jira-site'), email: value(data, 'jira-email'), apiToken: value(data, 'jira-token'), projectKeys: words(data.get('jira-projects')).map(k => k.toUpperCase()),
      mapping: {
        storyTypes: words(data.get('jira-story-types')), bugTypes: words(data.get('jira-bug-types')), incidentTypes: words(data.get('jira-incident-types')),
        ...(acceptance ? { acceptanceCriteriaField: acceptance } : {}),
      },
    },
    // The region has a default, so only the client ID or secret says Xray is wanted. Half a key is sent and refused.
    ...(value(data, 'xray-client-id') || value(data, 'xray-client-secret')
      ? { xray: { region: value(data, 'xray-region') || 'global', clientId: value(data, 'xray-client-id'), clientSecret: value(data, 'xray-client-secret') } }
      : {}),
    openrouter: { apiKey: value(data, 'or-key'), defaultModel: value(data, 'or-model') },
  };
}

function Input({ id, label, hint, type = 'text', secret = false, required = true, defaultValue = '', describedBy = [], invalid = false, autoComplete }: {
  id: string; label: string; hint?: string; type?: string; secret?: boolean; required?: boolean; defaultValue?: string; describedBy?: readonly string[]; invalid?: boolean; autoComplete?: string;
}) {
  const ids = [hint ? `${id}-hint` : '', ...describedBy].filter(Boolean).join(' ') || undefined;
  return (
    <div className="form-field">
      <label htmlFor={id}>{label}{required ? ' *' : ''}</label>
      <input id={id} name={id} type={secret ? 'password' : type} required={required} defaultValue={defaultValue} aria-describedby={ids} aria-invalid={invalid || undefined}
        autoComplete={secret ? 'new-password' : autoComplete ?? 'off'} spellCheck={false} />
      {hint ? <p id={`${id}-hint`} className="small muted">{hint}</p> : null}
    </div>
  );
}

function Section({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  const id = 'reg-' + title.toLowerCase().replace(/[^a-z]+/g, '-');
  return (
    <section className="panel" aria-labelledby={id}>
      <div className="panel-body">
        <h2 id={id}>{title}</h2>
        <p className="small muted">{hint}</p>
        {children}
      </div>
    </section>
  );
}

const pill = (result: IntegrationResult | undefined, skipped = false) => skipped ? <span className="pill">Not connected</span>
  : !result ? <span className="pill">Not checked</span>
  : result.ok ? <span className="pill tone-ready">Passed</span> : <span className="pill tone-not-ready">Failed</span>;

export function RegistrationPage({ api, onRegistered }: { api: Api; onRegistered: (applicationId: string) => Promise<void> }) {
  const form = useRef<HTMLFormElement>(null);
  const [results, setResults] = useState<readonly IntegrationResult[] | null>(null);
  const [checkedEdit, setCheckedEdit] = useState(-1);
  const [edit, setEdit] = useState(0);
  const [busy, setBusy] = useState<'' | 'check' | 'save'>('');
  const [error, setError] = useState('');
  const [upload, setUpload] = useState<LoadedSpec | null>(null);
  const byKind = new Map((results ?? []).map(r => [r.kind, r]));
  // Every required section was checked and passed; an optional one passed too, or was not sent.
  const allPassed = !!results && SECTIONS.every(s => s.optional || byKind.has(s.kind)) && results.every(r => r.ok);
  const current = allPassed && checkedEdit === edit;
  const failureIds = (kind: string) => (byKind.get(kind) && !byKind.get(kind)!.ok ? [`result-${kind}`] : []);

  async function check() {
    const element = form.current;
    if (!element || busy || !element.reportValidity()) return;
    const at = edit;
    setBusy('check'); setError('');
    try {
      const answer = await api('/api/registrations/check', { method: 'POST', data: integrationsFrom(new FormData(element), upload) }) as { results: readonly IntegrationResult[] };
      setResults(answer.results); setCheckedEdit(at);
    } catch (err) {
      if (isSessionEnded(err)) return;
      setResults(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(''); }
  }

  async function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const element = event.currentTarget;
    if (busy || !current || !element.reportValidity()) return;
    const data = new FormData(element);
    setBusy('save'); setError('');
    try {
      const saved = await api('/api/registrations', { method: 'POST', data: {
        application: { name: value(data, 'app-name'), description: value(data, 'app-description') },
        integrations: integrationsFrom(data, upload), embeddingConsent: data.get('embedding-consent') === 'on',
      } }) as { application: { id: string } };
      element.reset(); // the secrets leave the page with the save
      setResults(null); setUpload(null);
      await onRegistered(saved.application.id);
    } catch (err) {
      if (isSessionEnded(err)) return;
      // A refused save (for example a check that failed this time) changes nothing: check again.
      setCheckedEdit(-1);
      setError((err instanceof Error ? err.message : String(err)) + ' Nothing was saved. Run Check access again.');
    } finally { setBusy(''); }
  }

  const blocked = busy !== '';
  return (
    <form ref={form} className="registration" noValidate={false} onSubmit={event => void register(event)} onInput={event => { if (CHECKED_FIELDS.has((event.target as HTMLInputElement).name)) setEdit(n => n + 1); }} aria-busy={blocked}>
      <div className="heading"><div><h1>Register application</h1>
        <p className="sub">Connect the repositories, Jira, OpenRouter and, if you use it, Xray that Qivvera reads for every change. Qivvera only reads from them. Every credential is checked before anything is saved, stored encrypted and never shown again.</p></div></div>
      <div className="form-error" role="alert">{error}</div>

      <Section title="Application" hint="The name people will see.">
        <Input id="app-name" label="Name" hint="For example: VendorPay" />
        <div className="form-field"><label htmlFor="app-description">Description</label><textarea id="app-description" name="app-description" maxLength={2000}></textarea></div>
      </Section>

      <Section title="Repositories" hint="One fine-grained GitHub token per repository.">
        <Input id="dev-url" label="Development repository URL" type="url" hint="Pull requests and code come from here. Token needs Metadata, Contents and Pull requests: read." describedBy={failureIds('GITHUB_DEVELOPMENT')} invalid={!!failureIds('GITHUB_DEVELOPMENT').length} />
        <Input id="dev-token" label="Development repository token" secret describedBy={failureIds('GITHUB_DEVELOPMENT')} />
        <ApiDescriptionField failureIds={failureIds('GITHUB_DEVELOPMENT')} upload={upload} onUpload={setUpload} onChange={() => setEdit(n => n + 1)} />
        <Input id="pol-url" label="Policies repository URL" type="url" hint="Policy YAML and .qivvera/rules-snapshot.json. Token needs Contents: read." describedBy={failureIds('GITHUB_POLICIES')} invalid={!!failureIds('GITHUB_POLICIES').length} />
        <Input id="pol-token" label="Policies repository token" secret describedBy={failureIds('GITHUB_POLICIES')} />
        <Input id="aut-url" label="Automation repository URL" type="url" hint="Used by later verification. Actions write access is confirmed on the first run." describedBy={failureIds('GITHUB_AUTOMATION')} invalid={!!failureIds('GITHUB_AUTOMATION').length} />
        <Input id="aut-token" label="Automation repository token" secret describedBy={failureIds('GITHUB_AUTOMATION')} />
      </Section>

      <Section title="Jira Cloud" hint="Stories, bugs and incidents related to each change. Read only.">
        <Input id="jira-site" label="Jira site" type="url" hint="Your Jira Cloud address, such as https://your-team.atlassian.net" describedBy={failureIds('JIRA')} invalid={!!failureIds('JIRA').length} />
        <Input id="jira-email" label="Account email" type="email" autoComplete="off" describedBy={failureIds('JIRA')} />
        <Input id="jira-token" label="API token" secret describedBy={failureIds('JIRA')} />
        <Input id="jira-projects" label="Project keys" hint="Comma-separated, such as VP, INC" describedBy={failureIds('JIRA')} />
        <Input id="jira-story-types" label="Story issue types" defaultValue="Story" />
        <Input id="jira-bug-types" label="Bug issue types" defaultValue="Bug" />
        <Input id="jira-incident-types" label="Incident issue types" defaultValue="Incident" />
        <Input id="jira-ac-field" label="Acceptance-criteria field" required={false} hint="Optional field id, such as customfield_10034" />
      </Section>

      <Section title="Xray Cloud" hint="Optional. Tests and their latest runs, with a key separate from the Jira token. Leave the client ID and secret empty if you do not use Xray; Xray tests are then not indexed.">
        <div className="form-field"><label htmlFor="xray-region">Region</label>
          <select id="xray-region" name="xray-region" defaultValue="global" aria-describedby={failureIds('XRAY').join(' ') || undefined}>
            <option value="global">Global</option><option value="us">United States</option><option value="eu">Europe</option><option value="au">Australia</option>
          </select></div>
        <Input id="xray-client-id" label="Client ID" required={false} describedBy={failureIds('XRAY')} invalid={!!failureIds('XRAY').length} />
        <Input id="xray-client-secret" label="Client secret" secret required={false} describedBy={failureIds('XRAY')} />
      </Section>

      <Section title="OpenRouter" hint="The application's own key for the agents (bring your own key).">
        <Input id="or-key" label="API key" secret hint="Starts with sk-or-" describedBy={failureIds('OPENROUTER')} invalid={!!failureIds('OPENROUTER').length} />
        <Input id="or-model" label="Default model" hint="For example anthropic/claude-sonnet-4.5" describedBy={failureIds('OPENROUTER')} />
      </Section>

      <Section title="Processing consent" hint="Indexing sends Jira, Xray and API-documentation text to an embedding service.">
        <label className="acknowledge"><input type="checkbox" name="embedding-consent" /> I confirm that Jira, Xray and API-documentation text of this application may be sent to the configured embedding service for indexing.</label>
      </Section>

      <section className="panel" aria-labelledby="reg-access"><div className="panel-body">
        <h2 id="reg-access">Access check</h2>
        <p className="small muted">Nothing is saved until every check passes{results && checkedEdit !== edit ? '. You changed a field after the last check, so check again.' : '.'}</p>
        <ul className="check-results" aria-live="polite">
          {SECTIONS.map(({ kind, optional }) => {
            const result = byKind.get(kind);
            // Checked without this optional section: it was left empty on purpose, not forgotten.
            const skipped = !!optional && !!results && !result;
            const text = result ? result.message
              : skipped ? `${labelOf(kind)}: optional, not connected. Xray tests are not indexed.`
              : optional ? `${labelOf(kind)} (optional)` : labelOf(kind);
            return <li key={kind}>{pill(result, skipped)} <span id={`result-${kind}`}>{text}{result?.note ? ` ${result.note}` : ''}</span></li>;
          })}
        </ul>
        <div className="form-actions">
          <button type="button" className="button" onClick={() => void check()} disabled={blocked}>{busy === 'check' ? 'Checking…' : 'Check access'}</button>
          <button type="submit" className="button primary" disabled={blocked || !current} aria-describedby="register-why">{busy === 'save' ? 'Registering…' : 'Register application'}</button>
        </div>
        <p id="register-why" className="small muted">{current ? 'Every check passed for the values above.' : 'Available once Check access passes for the values above.'}</p>
      </div></section>
    </form>
  );
}

function labelOf(kind: string): string {
  return ({ GITHUB_DEVELOPMENT: 'Development repository', GITHUB_POLICIES: 'Policies repository', GITHUB_AUTOMATION: 'Automation repository',
    JIRA: 'Jira Cloud', XRAY: 'Xray Cloud', OPENROUTER: 'OpenRouter' } as Record<string, string>)[kind] ?? kind;
}
