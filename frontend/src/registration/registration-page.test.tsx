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

  it('sends the optional API description file with the development repository, and changing it needs a new check', async () => {
    fill();
    fireEvent.input(screen.getByLabelText(/^API description file/), { target: { value: ' docs/openapi.yaml ' } });
    answers.push({ ok: true, results: passed });
    await act(async () => { fireEvent.click(checkButton()); });
    expect((api.mock.calls[0]![1]!.data as Record<string, any>).development.apiSpecPath).toBe('docs/openapi.yaml');
    expect((registerButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.input(screen.getByLabelText(/^API description file/), { target: { value: 'openapi.json' } });
    expect((registerButton() as HTMLButtonElement).disabled).toBe(true);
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
