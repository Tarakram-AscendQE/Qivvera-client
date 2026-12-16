import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeShell } from '../test-utils';
import type { Api, ApiOptions } from '../shell-contract';
import { createRegistrationUI } from './registration-module';

const shell = fakeShell();
const APP = 'a1';
const NEW_KEY = 'sk-or-v1-replacementkey0123456789';
const integrations = {
  applicationId: APP, name: 'VendorPay', archived: false, credentialsReady: true, myRoles: ['AUTHOR'], embeddingConsent: null,
  integrations: [
    { kind: 'GITHUB_DEVELOPMENT', label: 'Development repository', status: 'OK', details: { repository: 'acme/app', apiSpec: { source: 'UPLOAD', name: 'openapi.yaml', version: 'OpenAPI 3.0.3', bytes: 2048 } } },
    { kind: 'GITHUB_POLICIES', label: 'Policies repository', status: 'OK', details: { repository: 'acme/policies' } },
    { kind: 'GITHUB_AUTOMATION', label: 'Automation repository', status: 'OK', details: { repository: 'acme/verifiers' } },
    { kind: 'JIRA', label: 'Jira Cloud', status: 'OK', details: { siteUrl: 'https://acme.atlassian.net', email: 'reader@acme.example', projectKeys: ['VP', 'INC'],
      mapping: { storyTypes: ['Story'], bugTypes: ['Bug'], incidentTypes: ['Incident'], acceptanceCriteriaField: 'customfield_10034' } } },
    { kind: 'XRAY', label: 'Xray Cloud', status: 'OK', details: { region: 'eu', clientIdEnding: '89AB' } },
    { kind: 'OPENROUTER', label: 'OpenRouter', status: 'OK', details: { defaultModel: 'openai/gpt-6-luna' } },
  ],
};
const application = { id: APP, name: 'VendorPay', description: 'Supplier payments', repositoryUrl: 'https://github.com/acme/app' };

let api: ReturnType<typeof vi.fn<Api>>;
let refresh: ReturnType<typeof vi.fn<() => Promise<void>>>;
let toast: ReturnType<typeof vi.fn<(text: string) => void>>;
let writes: ((options: ApiOptions) => unknown)[];

async function open() {
  location.hash = `#/applications/${APP}/edit`;
  await createRegistrationUI({ S: { session: null }, api, shell, refresh, toast }).showEdit(APP);
}
const field = (label: RegExp) => screen.getByLabelText(label) as HTMLInputElement;
const set = (label: RegExp, value: string) => fireEvent.input(field(label), { target: { value } });
const save = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save changes' })); }); };
const sent = () => api.mock.calls.slice(2).map(([path, options]) => [path, options?.method, options?.data]);

beforeEach(() => {
  writes = [];
  refresh = vi.fn(async () => {});
  toast = vi.fn();
  api = vi.fn<Api>(async (path, options) => {
    if (!options?.method) return path.endsWith('/integrations') ? integrations : application;
    const next = writes.shift();
    if (!next) throw new Error('unexpected write ' + path);
    return next(options);
  });
});
afterEach(() => shell.reset());

describe('edit application page', () => {
  it('marks each working connection as Connected, and opens the optional blocks that already hold saved values', async () => {
    await open();
    expect(screen.getAllByText('Connected', { selector: '.reg-chip' })).toHaveLength(6);
    expect((document.querySelector('details[data-step="xray"]') as HTMLDetailsElement).open).toBe(true);   // a key is saved
    expect((document.querySelector('details.reg-more') as HTMLDetailsElement).open).toBe(true);           // an acceptance-criteria field is saved
  });

  it('opens the registration form filled in with the saved details, and never a saved secret', async () => {
    await open();
    expect(shell).toHaveBeenCalledWith(expect.anything(), 'overview', 'Edit application');
    expect(screen.getByRole('heading', { level: 1, name: 'Edit VendorPay' })).toBeTruthy();
    expect(field(/^Name/).value).toBe('VendorPay');
    expect(field(/^Description/).value).toBe('Supplier payments');
    expect(field(/^Development repository URL/).value).toBe('https://github.com/acme/app');
    expect(field(/^Policies repository URL/).value).toBe('https://github.com/acme/policies');
    expect(field(/^Automation repository URL/).value).toBe('https://github.com/acme/verifiers');
    expect(field(/^Jira site/).value).toBe('https://acme.atlassian.net');
    expect(field(/^Account email/).value).toBe('reader@acme.example');
    expect(field(/^Project keys/).value).toBe('VP, INC');
    expect(field(/^Acceptance-criteria field/).value).toBe('customfield_10034');
    expect((screen.getByLabelText(/^Region/) as HTMLSelectElement).value).toBe('eu');
    expect(field(/^Default model/).value).toBe('openai/gpt-6-luna');
    expect(screen.getByText(/Saved: openapi\.yaml · OpenAPI 3\.0\.3 · 2 KB/)).toBeTruthy();
    expect(screen.getByText(/saved key ending 89AB/)).toBeTruthy();
    // Saved secrets are never shown: their fields start empty, are optional and say so.
    for (const label of [/^Development repository token/, /^API token/, /^Client secret/, /^API key/]) {
      const input = field(label);
      expect([input.value, input.type, input.required]).toEqual(['', 'password', false]);
      expect(input.getAttribute('aria-describedby')).toMatch(/hint/);
    }
    expect(screen.getAllByText(/Leave empty to keep the saved/).length).toBeGreaterThanOrEqual(5);
    expect(screen.queryByRole('button', { name: 'Register application' })).toBeNull();
  });

  it('sends only the OpenRouter section when only its key is replaced, then returns to the application', async () => {
    await open();
    writes.push(() => ({ results: [{ kind: 'OPENROUTER', label: 'OpenRouter', ok: true, code: 'OK', message: 'OpenRouter: access confirmed.', note: null }] }));
    set(/^API key/, NEW_KEY);
    await save();
    expect(sent()).toEqual([[`/api/applications/${APP}/integrations`, 'PATCH', { openrouter: { apiKey: NEW_KEY, defaultModel: 'openai/gpt-6-luna' } }]]);
    expect(field(/^API key/).value).toBe('');
    expect(refresh).toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('Application updated. Changed connections were checked and saved.');
    expect(location.hash).toBe(`#/applications/${APP}`);
  });

  it('keeps a saved secret by sending it empty when only other details of a connection change', async () => {
    await open();
    writes.push(() => ({ results: [] }));
    set(/^Default model/, 'anthropic/claude-sonnet-4.5');
    set(/^Project keys/, 'vp');
    await save();
    const [[, , data]] = sent() as [[string, string, Record<string, Record<string, unknown>>]];
    expect(Object.keys(data)).toEqual(['jira', 'openrouter']);
    expect(data['openrouter']).toEqual({ apiKey: '', defaultModel: 'anthropic/claude-sonnet-4.5' });
    expect(data['jira']).toMatchObject({ siteUrl: 'https://acme.atlassian.net', apiToken: '', projectKeys: ['VP'] });
  });

  it('saves a new name and description on their own', async () => {
    await open();
    writes.push(options => ({ application: { ...application, ...(options.data as object) } }));
    set(/^Name/, 'VendorPay Payments');
    await save();
    expect(sent()).toEqual([[`/api/applications/${APP}`, 'PATCH', { name: 'VendorPay Payments', description: 'Supplier payments' }]]);
    expect(toast).toHaveBeenCalledWith('Application updated.');
  });

  it('shows each failed check and saves nothing more; says when part was saved', async () => {
    await open();
    writes.push(() => { throw Object.assign(new Error('One or more integrations failed their check. Nothing was saved.'), { status: 400, code: 'INTEGRATION_CHECK_FAILED',
      results: [{ kind: 'OPENROUTER', label: 'OpenRouter', ok: false, code: 'OPENROUTER_KEY_REJECTED', message: 'OpenRouter rejected this key. Check it, or create a new one in OpenRouter → Keys.', note: null }] }); });
    set(/^API key/, 'sk-or-v1-badkey000000000000000000');
    set(/^Name/, 'VendorPay Payments');
    await save();
    expect(sent()).toHaveLength(1); // the name is not saved when a connection failed its check
    expect(screen.getByRole('alert').textContent).toMatch(/Nothing was saved/);
    const results = screen.getByRole('list', { name: 'Check results' });
    expect(within(results).getByText(/OpenRouter rejected this key/)).toBeTruthy();
    expect(within(results).getByText('Failed')).toBeTruthy();
    expect(location.hash).toBe(`#/applications/${APP}/edit`);
    // Connections saved, then the name refused: the page says what was saved.
    writes.push(() => ({ results: [] }), () => { throw Object.assign(new Error('An application with this name already exists.'), { status: 409, code: 'DUPLICATE_APPLICATION' }); });
    set(/^API key/, NEW_KEY);
    await save();
    expect(screen.getByRole('alert').textContent).toBe('The connections were checked and saved. The name and description were not: An application with this name already exists.');
  });

  it('says when nothing changed, and when an Xray region change needs its key', async () => {
    await open();
    await save();
    expect(api).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert').textContent).toBe('Nothing changed. Edit a detail, then save.');
    set(/^Region/, 'us');
    await save();
    expect(screen.getByRole('alert').textContent).toBe('To change the Xray region, enter its client ID and secret too.');
  });

  it('is only for Authors of the application, and not for archived ones', async () => {
    const read = api.getMockImplementation()!;
    api.mockImplementation(async (path, options) => path.endsWith('/integrations') ? { ...integrations, myRoles: ['VIEWER'] } : read(path, options));
    await open();
    expect(screen.getByText('Only an Author of this application can edit it.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    shell.reset();
    api.mockImplementation(async (path, options) => path.endsWith('/integrations') ? { ...integrations, archived: true } : read(path, options));
    await open();
    expect(screen.getByText('This application is archived. Restore it before editing it.')).toBeTruthy();
  });
});

describe('edit application page: processing consent after registration', () => {
  const CONSENT_PATH = `/api/applications/${APP}/embedding-consent`, INDEX_PATH = `/api/applications/${APP}/index`;
  const given = { provider: 'openai', model: 'text-embedding-3-small', confirmedBy: 'author@example.test', confirmedAt: '2026-12-16T10:00:00.000Z' };
  const card = () => screen.getByRole('region', { name: 'Processing consent' });
  const giveConsent = async () => { await act(async () => { fireEvent.click(within(card()).getByRole('button', { name: 'Give consent' })); }); };

  it('asks for the confirmation, records it on its own, then starts indexing the sources that need it', async () => {
    await open();
    await giveConsent();
    expect(within(card()).getByRole('alert').textContent).toBe('Tick the confirmation first.');
    expect(sent()).toEqual([]);
    writes.push(() => ({ created: true, embeddingConsent: given }), () => ({ requested: true }));
    fireEvent.click(within(card()).getByRole('checkbox', { name: /I confirm that Jira, Xray and API-documentation text of this application may be sent/ }));
    await giveConsent();
    expect(sent()).toEqual([[CONSENT_PATH, 'POST', { confirm: true }], [INDEX_PATH, 'POST', { targets: ['JIRA', 'API_DOCS', 'XRAY'] }]]);
    expect(within(card()).getByRole('status').textContent).toMatch(/^Consent given\. Indexing of Jira, Xray and the API description has started/);
    expect(within(card()).getByRole('link', { name: 'Pull requests page' }).getAttribute('href')).toBe(`#/applications/${APP}/pulls`);
    expect(within(card()).getByText(/Given by author@example\.test/)).toBeTruthy();
    expect(within(card()).queryByRole('checkbox')).toBeNull();
    // A separate write: the page stays, and nothing else was saved or refreshed.
    expect([location.hash, refresh.mock.calls.length]).toEqual([`#/applications/${APP}/edit`, 0]);
  });

  it('shows a standing consent, who gave it and the model, with nothing to tick', async () => {
    const read = api.getMockImplementation()!;
    api.mockImplementation(async (path, options) => path.endsWith('/integrations') ? { ...integrations, embeddingConsent: given } : read(path, options));
    await open();
    expect(card().textContent).toMatch(/Given by author@example\.test on .+ for openai \(text-embedding-3-small\)/);
    expect(within(card()).queryByRole('checkbox')).toBeNull();
    expect(within(card()).queryByRole('button', { name: 'Give consent' })).toBeNull();
  });

  it('says when the consent was saved but indexing did not start, and where to start it', async () => {
    await open();
    writes.push(() => ({ created: true, embeddingConsent: given }),
      () => { throw Object.assign(new Error('Indexing is not available: this deployment has no agents service.'), { status: 503, code: 'AGENTS_NOT_CONFIGURED' }); });
    fireEvent.click(within(card()).getByRole('checkbox'));
    await giveConsent();
    expect(within(card()).getByRole('alert').textContent)
      .toBe('Consent given, but indexing did not start: Indexing is not available: this deployment has no agents service. Use Index now on the Pull requests page.');
    expect(within(card()).getByText(/Given by author@example\.test/)).toBeTruthy();
  });

  it('says a refused consent was not saved, and a lost answer may have been', async () => {
    await open();
    writes.push(() => { throw Object.assign(new Error('This application is archived. Restore it before giving consent.'), { status: 409, code: 'APPLICATION_ARCHIVED' }); });
    fireEvent.click(within(card()).getByRole('checkbox'));
    await giveConsent();
    expect(within(card()).getByRole('alert').textContent).toBe('This application is archived. Restore it before giving consent.');
    writes.push(() => { throw new Error('Network error'); });
    await giveConsent();
    expect(within(card()).getByRole('alert').textContent).toBe('Network error It may have been saved: reload the page before trying again.');
    expect(sent().map(([path]) => path)).toEqual([CONSENT_PATH, CONSENT_PATH]);
  });
});
