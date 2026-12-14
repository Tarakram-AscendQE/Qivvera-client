import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeShell } from '../test-utils';
import type { Api } from '../shell-contract';
import { createRegistrationUI } from './registration-module';

const shell = fakeShell();
const KINDS = ['GITHUB_DEVELOPMENT', 'GITHUB_POLICIES', 'GITHUB_AUTOMATION', 'JIRA', 'XRAY', 'OPENROUTER'];
const SECRET = { dev: 'github_pat_DEVSECRET0000000000001', jira: 'ATATT3xFfGF0JIRASECRET0123456789', xray: 'xraysecretvalue0123456789abcdef', or: 'sk-or-v1-openroutersecret0123456789' };
const passed = KINDS.map(kind => ({ kind, label: kind, ok: true, code: 'OK', message: `${kind}: access confirmed.`, note: null }));
const failedJira = passed.map(r => r.kind === 'JIRA' ? { ...r, ok: false, code: 'JIRA_PROJECT_INACCESSIBLE', message: 'Jira Cloud project INC was not found, or this account cannot browse it.' } : r);

let api: ReturnType<typeof vi.fn<Api>>;
let refresh: ReturnType<typeof vi.fn<() => Promise<void>>>;
let answers: unknown[];

function fill() {
  const set = (label: string | RegExp, value: string) => fireEvent.input(screen.getByLabelText(label), { target: { value } });
  set(/^Name/, 'VendorPay');
  set(/^Development repository URL/, 'https://github.com/acme/app'); set(/^Development repository token/, SECRET.dev);
  set(/^Policies repository URL/, 'https://github.com/acme/policies'); set(/^Policies repository token/, 'github_pat_POLSECRET0000000000002');
  set(/^Automation repository URL/, 'https://github.com/acme/verifiers'); set(/^Automation repository token/, 'github_pat_AUTSECRET0000000000003');
  set(/^Jira site/, 'https://acme.atlassian.net'); set(/^Account email/, 'reader@acme.example'); set(/^API token/, SECRET.jira);
  set(/^Project keys/, 'vp, inc');
  set(/^Client ID/, 'XRAYCLIENTID0123456789AB'); set(/^Client secret/, SECRET.xray);
  set(/^API key/, SECRET.or); set(/^Default model/, 'anthropic/claude-sonnet-4.5');
}
const checkButton = () => screen.getByRole('button', { name: 'Check access' });
const registerButton = () => screen.getByRole('button', { name: 'Register application' });

beforeEach(async () => {
  answers = [];
  api = vi.fn<Api>(async () => answers.shift());
  refresh = vi.fn(async () => {});
  location.hash = '#/register-application';
  await createRegistrationUI({ S: { session: null }, api, shell, refresh, toast: vi.fn() }).show();
});
afterEach(() => shell.reset());

describe('registration page', () => {
  it('labels every control, keeps secrets in password inputs and starts with Register disabled', () => {
    for (const input of document.querySelectorAll<HTMLInputElement>('main input, main select, main textarea'))
      expect(input.labels?.length ?? 0, input.name).toBeGreaterThan(0);
    for (const label of [/^Development repository token/, /^API token/, /^Client secret/, /^API key/]) {
      const input = screen.getByLabelText(label) as HTMLInputElement;
      expect(input.type).toBe('password'); expect(input.autocomplete).toBe('new-password');
    }
    expect((registerButton() as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Available once Check access passes for the values above.')).toBeTruthy();
  });

  it('treats Xray as optional: left empty it is not sent, shows as not connected, and Register still opens', async () => {
    fill();
    fireEvent.input(screen.getByLabelText(/^Client ID/), { target: { value: '' } });
    fireEvent.input(screen.getByLabelText(/^Client secret/), { target: { value: '' } });
    expect((screen.getByLabelText(/^Client ID/) as HTMLInputElement).required).toBe(false);
    expect((screen.getByLabelText(/^Client secret/) as HTMLInputElement).required).toBe(false);
    answers.push({ ok: true, results: passed.filter(r => r.kind !== 'XRAY') });
    await act(async () => { fireEvent.click(checkButton()); });
    const sent = api.mock.calls[0]![1]!.data as Record<string, unknown>;
    expect(Object.keys(sent)).toEqual(['development', 'policies', 'automation', 'jira', 'openrouter']);
    const results = document.querySelector('.check-results') as HTMLElement;
    expect(within(results).getAllByText('Passed')).toHaveLength(5);
    expect(within(results).getByText('Not connected')).toBeTruthy();
    expect(within(results).getByText('Xray Cloud: optional, not connected. Xray tests are not indexed.')).toBeTruthy();
    expect((registerButton() as HTMLButtonElement).disabled).toBe(false);
    answers.push({ application: { id: 'app-1' } });
    await act(async () => { fireEvent.submit(registerButton().closest('form')!); });
    const saved = api.mock.calls[1]![1]!.data as { integrations: Record<string, unknown> };
    expect(api.mock.calls[1]![0]).toBe('/api/registrations');
    expect('xray' in saved.integrations).toBe(false);
  });

  it('sends Xray as soon as either of its fields is filled, so half a key is checked and refused, never dropped', async () => {
    fill();
    fireEvent.input(screen.getByLabelText(/^Client secret/), { target: { value: '' } });
    answers.push({ ok: true, results: passed });
    await act(async () => { fireEvent.click(checkButton()); });
    expect((api.mock.calls[0]![1]!.data as Record<string, any>).xray).toEqual({ region: 'global', clientId: 'XRAYCLIENTID0123456789AB', clientSecret: '' });
  });

  it('sends the six integrations to the check, shows each result in words and enables Register only for the checked values', async () => {
    fill();
    answers.push({ ok: true, results: passed });
    await act(async () => { fireEvent.click(checkButton()); });
    const [path, options] = api.mock.calls[0]!;
    expect(path).toBe('/api/registrations/check');
    const data = options!.data as Record<string, any>;
    expect(Object.keys(data)).toEqual(['development', 'policies', 'automation', 'jira', 'xray', 'openrouter']);
    expect(data.jira.projectKeys).toEqual(['VP', 'INC']);
    expect(data.jira.mapping).toEqual({ storyTypes: ['Story'], bugTypes: ['Bug'], incidentTypes: ['Incident'] });
    expect(data.xray.region).toBe('global');
    expect(data.development).toEqual({ repositoryUrl: 'https://github.com/acme/app', token: SECRET.dev }); // no API file: not sent
    const results = document.querySelector('.check-results')!;
    expect(results.getAttribute('aria-live')).toBe('polite');
    expect(within(results as HTMLElement).getAllByText('Passed')).toHaveLength(6);
    expect((registerButton() as HTMLButtonElement).disabled).toBe(false);
    // Editing a checked field invalidates the check; editing the name does not.
    fireEvent.input(screen.getByLabelText(/^Name/), { target: { value: 'VendorPay 2' } });
    expect((registerButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.input(screen.getByLabelText(/^API token/), { target: { value: 'ATATT3xFfGF0OTHERJIRASECRET000000' } });
    expect((registerButton() as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/You changed a field after the last check/)).toBeTruthy();
  });

  describe('where the form stands', () => {
    const chips = (text: string) => screen.queryAllByText(text, { selector: '.reg-chip' });
    const progress = () => document.getElementById('reg-progress-text')!.textContent;

    it('counts the required sections as they are filled in, and marks each one ready; Xray and the consent are optional', () => {
      expect(progress()).toBe('0 of 6 required sections filled in');
      expect(chips('To do')).toHaveLength(6);   // application, three repositories, Jira, OpenRouter
      expect(chips('Optional')).toHaveLength(2);
      expect(screen.getByRole('progressbar', { name: /required sections filled in/ }).getAttribute('value')).toBe('0');
      fireEvent.input(screen.getByLabelText(/^Name/), { target: { value: 'VendorPay' } });
      expect(progress()).toBe('1 of 6 required sections filled in');
      fill();
      expect(progress()).toBe('6 of 6 required sections filled in');
      expect(chips('Ready to check')).toHaveLength(6);
      expect(chips('To do')).toHaveLength(0);
      fireEvent.input(screen.getByLabelText(/^Jira site/), { target: { value: 'not a url' } });
      expect(progress()).toBe('5 of 6 required sections filled in');
    });

    it('a check marks each section; a failure marks only its own, and a later edit says to check again', async () => {
      fill();
      answers.push({ ok: false, results: failedJira });
      await act(async () => { fireEvent.click(checkButton()); });
      expect(chips('Needs attention')).toHaveLength(1);
      expect(chips('Checked')).toHaveLength(5);
      expect(document.getElementById('reg-jira-cloud')!.closest('section')!.getAttribute('data-state')).toBe('attention');
      expect(screen.getAllByText('Failed')).toHaveLength(1);   // the result's own word is stated once
      fireEvent.input(screen.getByLabelText(/^Policies repository token/), { target: { value: 'github_pat_OTHER000000000000004' } });
      expect(chips('Check again')).toHaveLength(6);
      expect(chips('Checked')).toHaveLength(0);
    });

    it('says Checking on every row while the check runs, and lets Register be pressed only after a current pass', async () => {
      fill();
      let release!: (value: unknown) => void;
      api.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      await act(async () => { fireEvent.click(checkButton()); });
      const results = document.querySelector('.check-results') as HTMLElement;
      expect(within(results).getAllByText('Checking')).toHaveLength(6);
      expect(results.getAttribute('aria-busy')).toBe('true');
      expect((screen.getByRole('button', { name: 'Checking…' }) as HTMLButtonElement).disabled).toBe(true);
      expect((registerButton() as HTMLButtonElement).disabled).toBe(true);
      await act(async () => { release({ ok: true, results: passed }); });
      expect((registerButton() as HTMLButtonElement).disabled).toBe(false);
      expect(within(results).queryByText('Checking')).toBeNull();
      expect(within(results).getAllByText('Passed')).toHaveLength(6);
    });

    it('each row of the check list jumps to its section: the block opens and its heading takes focus', () => {
      const results = document.querySelector('.check-results') as HTMLElement;
      const xray = document.querySelector('details[data-step="xray"]') as HTMLDetailsElement;
      expect(xray.open).toBe(false);
      fireEvent.click(within(results).getByRole('button', { name: /^Xray Cloud/ }));
      expect(xray.open).toBe(true);
      expect(document.activeElement).toBe(document.getElementById('reg-xray-cloud'));
      fireEvent.click(within(results).getByRole('button', { name: 'Jira Cloud' }));
      expect(document.activeElement).toBe(document.getElementById('reg-jira-cloud'));
      fireEvent.click(within(results).getByRole('button', { name: 'Policies repository' }));
      expect(document.activeElement).toBe(document.getElementById('reg-sub-policies'));
    });

    it('keeps Xray and the issue-type mapping collapsed but inside the form, and opens a block around a field the browser reports as invalid', () => {
      const xray = document.querySelector('details[data-step="xray"]') as HTMLDetailsElement;
      const mapping = document.querySelector('details.reg-more') as HTMLDetailsElement;
      expect([xray.open, mapping.open]).toEqual([false, false]);
      expect(xray.contains(screen.getByLabelText(/^Client secret/))).toBe(true);
      expect(mapping.contains(screen.getByLabelText(/^Story issue types/))).toBe(true);
      fireEvent.invalid(screen.getByLabelText(/^Story issue types/));
      expect(mapping.open).toBe(true);
    });

    it('holds no field value in the page itself: only the section names are tracked, and a secret is never in the markup', () => {
      fill();
      const html = document.body.innerHTML;
      for (const secret of Object.values(SECRET)) expect(html.includes(secret)).toBe(false);
      expect(screen.getByRole('heading', { name: 'Review and register' })).toBeTruthy();
    });
  });

  it('offers the API description as an upload or pasted text only, with upload chosen first', () => {
    expect(screen.getAllByRole('radio').filter(r => (r as HTMLInputElement).name === 'dev-api-spec-source').map(r => (r as HTMLInputElement).value)).toEqual(['UPLOAD', 'TEXT']);
    expect((screen.getByRole('radio', { name: 'Upload a file' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByRole('radio', { name: 'File in repository' })).toBeNull();
    expect(screen.queryByLabelText(/^Path on the default branch/)).toBeNull();
  });

  describe('API description: upload or paste', () => {
    const SPEC = 'openapi: 3.0.3\ninfo:\n  title: VendorPay API\n  version: 1.0.0\npaths:\n  /payments:\n    post:\n      summary: Create a payment\n';
    const fileInput = () => document.getElementById('dev-api-spec-file') as HTMLInputElement;
    const choose = async (file: File) => { await act(async () => { fireEvent.change(fileInput(), { target: { files: [file] } }); }); };
    const sentDevelopment = (call = 0) => (api.mock.calls[call]![1]!.data as Record<string, any>).development;

    it('uploads an OpenAPI file: shows its name, version and size, sends only the document, and Remove needs a new check', async () => {
      fill();
      expect(screen.getByRole('button', { name: /Choose an OpenAPI file/ })).toBeTruthy();
      await choose(new File([SPEC], 'openapi.yaml', { type: 'application/yaml' }));
      expect(screen.getByText('openapi.yaml')).toBeTruthy();
      expect(screen.getByText(`OpenAPI 3.0.3 · ${SPEC.length} bytes`)).toBeTruthy();
      // The drop zone that had focus is gone: focus moves to Replace, which reads out the file it replaces.
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Replace', description: /openapi\.yaml/ }));
      answers.push({ ok: true, results: passed });
      await act(async () => { fireEvent.click(checkButton()); });
      expect(sentDevelopment()).toEqual({ repositoryUrl: 'https://github.com/acme/app', token: SECRET.dev, apiSpec: { source: 'UPLOAD', name: 'openapi.yaml', text: SPEC } });
      expect((registerButton() as HTMLButtonElement).disabled).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Remove openapi.yaml' }));
      expect((registerButton() as HTMLButtonElement).disabled).toBe(true);
      expect(document.activeElement).toBe(screen.getByRole('button', { name: /Choose an OpenAPI file/ }));
    });

    it('refuses a file that is not an OpenAPI document, too large or of another type, and says why', async () => {
      await choose(new File(['name: not an api\n'], 'config.yaml'));
      expect(screen.getByText(/config\.yaml is not an OpenAPI document/)).toBeTruthy();
      await choose(new File(['openapi: 3.0.0\n'], 'notes.txt'));
      expect(screen.getByText('notes.txt is not a .yaml, .yml or .json file.')).toBeTruthy();
      await choose(new File(['openapi: 3.0.0\n' + 'x'.repeat(512 * 1024)], 'huge.yaml'));
      expect(screen.getByText(/^huge\.yaml is larger than 512 KB\./)).toBeTruthy();
      expect(document.querySelector('.field-error')!.getAttribute('role')).toBe('alert');
      expect(screen.queryByText('Replace')).toBeNull();
    });

    it('pastes the document as text, exactly as typed, with a live check of its size and format', async () => {
      fill();
      fireEvent.click(screen.getByRole('radio', { name: 'Paste text' }));
      const area = screen.getByLabelText(/^OpenAPI document/) as HTMLTextAreaElement;
      expect(screen.getByText('Paste the YAML or JSON of the OpenAPI document.')).toBeTruthy();
      fireEvent.change(area, { target: { value: 'title: nope' } });
      expect(screen.getByText(/Not recognised as OpenAPI yet/)).toBeTruthy();
      fireEvent.change(area, { target: { value: '  ' + SPEC } });
      expect(screen.getByText('OpenAPI 3.0.3 recognised.')).toBeTruthy();
      expect(screen.getByText(`${SPEC.length + 2} bytes of 512 KB`)).toBeTruthy();
      answers.push({ ok: true, results: passed });
      await act(async () => { fireEvent.click(checkButton()); });
      expect(sentDevelopment().apiSpec).toEqual({ source: 'TEXT', text: '  ' + SPEC });
      expect(sentDevelopment().apiSpecPath).toBeUndefined();
    });

    it('with Paste text chosen, an uploaded file is not sent', async () => {
      fill();
      await choose(new File([SPEC], 'openapi.yaml'));
      fireEvent.click(screen.getByRole('radio', { name: 'Paste text' }));
      answers.push({ ok: true, results: passed });
      await act(async () => { fireEvent.click(checkButton()); });
      expect(sentDevelopment()).toEqual({ repositoryUrl: 'https://github.com/acme/app', token: SECRET.dev });
    });

    it('switching the source needs a new check', async () => {
      fill();
      answers.push({ ok: true, results: passed });
      await act(async () => { fireEvent.click(checkButton()); });
      expect((registerButton() as HTMLButtonElement).disabled).toBe(false);
      fireEvent.click(screen.getByRole('radio', { name: 'Paste text' }));
      expect((registerButton() as HTMLButtonElement).disabled).toBe(true);
    });
  });

  it('links a failed integration to its fields and keeps Register disabled', async () => {
    fill();
    answers.push({ ok: false, results: failedJira });
    await act(async () => { fireEvent.click(checkButton()); });
    expect(screen.getByText('Failed')).toBeTruthy();
    const site = screen.getByLabelText(/^Jira site/);
    expect(site.getAttribute('aria-invalid')).toBe('true');
    expect(site.getAttribute('aria-describedby')).toContain('result-JIRA');
    expect(document.getElementById('result-JIRA')!.textContent).toContain('project INC');
    expect((registerButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('registers, clears every secret from the page and opens the new application', async () => {
    fill();
    answers.push({ ok: true, results: passed });
    await act(async () => { fireEvent.click(checkButton()); });
    fireEvent.click(screen.getByLabelText(/I confirm that Jira, Xray/));
    answers.push({ application: { id: '0b7c2f8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f' }, results: passed });
    await act(async () => { fireEvent.submit(registerButton().closest('form')!); });
    const [path, options] = api.mock.calls[1]!;
    expect(path).toBe('/api/registrations');
    const sent = options!.data as Record<string, any>;
    expect(sent.application).toEqual({ name: 'VendorPay', description: '' });
    expect(sent.embeddingConsent).toBe(true);
    expect(refresh).toHaveBeenCalled();
    expect(location.hash).toBe('#/applications/0b7c2f8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f');
    for (const input of document.querySelectorAll<HTMLInputElement>('main input[type=password]')) expect(input.value).toBe('');
    expect(document.body.innerHTML.includes(SECRET.or)).toBe(false);
  });

  it('a refused save says nothing was saved and needs a new check', async () => {
    fill();
    answers.push({ ok: true, results: passed });
    await act(async () => { fireEvent.click(checkButton()); });
    api.mockImplementationOnce(async () => { throw Object.assign(new Error('One or more integrations failed their check. Nothing was saved.'), { status: 400 }); });
    await act(async () => { fireEvent.submit(registerButton().closest('form')!); });
    expect(screen.getByRole('alert').textContent).toContain('Nothing was saved. Run Check access again.');
    expect((registerButton() as HTMLButtonElement).disabled).toBe(true);
    expect(location.hash).toBe('#/register-application');
  });
});
