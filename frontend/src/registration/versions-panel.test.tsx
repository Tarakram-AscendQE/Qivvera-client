import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeShell } from '../test-utils';
import type { Api } from '../shell-contract';
import { createRegistrationUI } from './registration-module';

const shell = fakeShell();
const EVAL = '33333333-3333-4333-8333-333333333333', SECOND = '44444444-4444-4444-8444-444444444444';
const cite = (label: string, evidenceKind: string, quote: string, over: Record<string, unknown> = {}) => ({ label, evidenceKind, title: `${label} title`, quote, externalRef: 'REF-1', url: null, sourceVersion: 'abcdef1234567890', ...over });
const ob = (n: number, state: string, over: Record<string, unknown> = {}) => ({ id: `ob-${n}`, version: 1, statement: `Statement ${n}`, criticality: 'MEDIUM', reviewState: state, proposedBy: 'a@x.test',
  title: `Obligation ${n}`, category: 'SECURITY', suggestedSeverity: 'HIGH', verificationIntent: 'Verify it.', acceptanceCriteria: ['First', 'Second'], affectedComponents: ['payments-service'], affectedApis: ['POST /refunds'],
  origin: 'GENERATED', lastAction: null, facts: [{ id: `f${n}`, statement: `Fact ${n}`, kind: 'REQUIREMENT', step: 'agent.risk_historian', citations: [
    cite('E1', 'JIRA_ISSUE', 'Refunds above 500 need a second approver.', { url: 'https://example.test/VP-1' }), cite('E2', 'PR_DIFF', '+ if (amount > 500) require(second)\n- if (amount > 500) skip()')] }], ...over });
const review = (roles: string[], obligations: unknown[] = [], isActive?: boolean) => ({ evaluation: { id: EVAL, applicationId: 'app', changeId: 'c', changeTitle: 'Refund approval', pullNumber: 6, headSha: '1'.repeat(40),
  status: 'AWAITING_REVIEW', prUrl: 'https://github.com/acme/app/pull/6', ...(isActive === undefined ? {} : { isActive }) }, myRoles: roles, obligations, flags: [], dropped: [], counts: {}, canFreeze: false });
const gen = (id: string, number: number, status: string, over: Record<string, unknown> = {}) => ({ id, number, status, isActive: false, requestedBy: 'a@x.test',
  createdAt: '2026-12-22T10:00:00.000Z', obligations: 3, sent: 0, ...over });
const listing = (versions: unknown[], locked = false) => ({ changeId: 'c', headSha: '1'.repeat(40), llmModel: 'anthropic/claude-sonnet-4.5', versions, locked });

let api: ReturnType<typeof vi.fn<Api>>;
let routes: Record<string, unknown[]>;
const ui = () => createRegistrationUI({ S: { session: null }, api, shell, refresh: vi.fn(async () => {}), toast: vi.fn() });
const open = async () => { location.hash = `#/evaluations/${EVAL}/review`; await act(async () => { await ui().showReview(EVAL); }); };
beforeEach(() => {
  routes = {};
  api = vi.fn<Api>(async (path, options) => {
    const queue = routes[`${options?.method ?? 'GET'} ${path}`];
    if (!queue?.length) throw new Error('unexpected ' + path);
    return queue.length > 1 ? queue.shift() : queue[0];
  });
});
afterEach(() => shell.reset());

const both = [gen(EVAL, 1, 'AWAITING_REVIEW', { isActive: true }), gen(SECOND, 2, 'AWAITING_REVIEW')];

describe('versions panel', () => {
  it('lists the versions, marks the active one, and an Author can make another active (naming the active one the page showed)', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review(['AUTHOR'])];
    routes['GET /api/changes/c/versions'] = [listing(both)];
    routes[`POST /api/evaluations/${SECOND}/activate`] = [{}];
    await open();
    const panel = await screen.findByRole('region', { name: /Versions \(2\)/ });
    expect(panel.textContent).toContain('Version 1');
    expect(panel.textContent).toContain('Active');
    fireEvent.click(screen.getByRole('button', { name: /Make active/ }));
    await waitFor(() => expect(location.hash).toBe(`#/evaluations/${SECOND}/review`));
    expect(api).toHaveBeenCalledWith(`/api/evaluations/${SECOND}/activate`, { method: 'POST', data: { expectedActiveId: EVAL } });
  });

  it('generating again needs the confirmation that names the model, sends the commit shown, and opens the new version', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review(['AUTHOR'])];
    routes['GET /api/changes/c/versions'] = [listing([both[0]])];
    routes['POST /api/changes/c/evaluations'] = [{ id: SECOND }];
    await open();
    const button = await screen.findByRole('button', { name: 'Generate again' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /anthropic\/claude-sonnet-4\.5/ }));
    fireEvent.click(button);
    await waitFor(() => expect(location.hash).toBe(`#/evaluations/${SECOND}`));
    const [, options] = api.mock.calls.find(([path]) => path === '/api/changes/c/evaluations')!;
    expect(options).toMatchObject({ method: 'POST', data: { pullNumber: 6, expectedHeadSha: '1'.repeat(40), aiConfirmed: true } });
  });

  it('once the active version was sent for review there is nothing to switch or generate, and the page says why', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review(['AUTHOR'])];
    routes['GET /api/changes/c/versions'] = [listing([gen(EVAL, 1, 'IN_REVIEW', { isActive: true, sent: 3 }), gen(SECOND, 2, 'AWAITING_REVIEW')], true)];
    await open();
    const panel = await screen.findByRole('region', { name: /Versions/ });
    expect(panel.textContent).toContain('was sent for review');
    expect(screen.queryByRole('button', { name: /Make active/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Generate again' })).toBeNull();
  });

  it('a Policy Authority can read the versions but has no buttons; with one version they see no panel', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review(['POLICY_AUTHORITY'])];
    routes['GET /api/changes/c/versions'] = [listing(both)];
    await open();
    await screen.findByRole('region', { name: /Versions \(2\)/ });
    expect(screen.queryByRole('button', { name: /Make active|Generate again/ })).toBeNull();
    shell.reset();
    routes['GET /api/changes/c/versions'] = [listing([both[0]])];
    await open();
    await act(async () => {});
    expect(screen.queryByRole('region', { name: /Versions/ })).toBeNull();
  });

  it('shows nothing when the list cannot be read (an older server), and the review still works', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review(['AUTHOR'])];
    await open();
    await act(async () => {});
    expect(screen.queryByRole('region', { name: /Versions/ })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Review obligations' })).toBeTruthy();
  });

  it('a refusal is shown and the list is read again', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review(['AUTHOR'])];
    let refused = false;
    api.mockImplementation(async (path, options) => {
      if (path === `/api/evaluations/${EVAL}/review`) return review(['AUTHOR']);
      if (path === '/api/changes/c/versions') return refused ? listing([gen(EVAL, 1, 'IN_REVIEW', { isActive: true, sent: 3 }), both[1]!], true) : listing(both);
      if (path === `/api/evaluations/${SECOND}/activate` && options?.method === 'POST') { refused = true; throw Object.assign(new Error('The active version changed.'), { status: 409 }); }
      throw new Error('unexpected ' + path);
    });
    await open();
    fireEvent.click(await screen.findByRole('button', { name: /Make active/ }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Make active/ })).toBeNull());
    expect(screen.getByText('The active version changed.')).toBeTruthy();
    expect(screen.getByRole('region', { name: /Versions/ }).textContent).toContain('was sent for review');
  });

  it('a version that is set aside shows no way to send, add or decide, and says how to work on it', async () => {
    const draft = ob(1, 'DRAFT');
    routes[`GET /api/evaluations/${EVAL}/review`] = [review(['AUTHOR'], [draft], false)];
    routes['GET /api/changes/c/versions'] = [listing([gen(SECOND, 1, 'AWAITING_REVIEW', { isActive: true }), gen(EVAL, 2, 'AWAITING_REVIEW')])];
    await open();
    await screen.findByRole('region', { name: /Versions/ });
    expect(screen.getByText('This is not the active version. Make it active to work on it.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Send all/ })).toBeNull();
    expect(screen.queryByText('Add an obligation by hand')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Submit/ })).toBeNull();
  });

  it('the same page for the active version does offer to send and add', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review(['AUTHOR'], [ob(1, 'DRAFT')], true)];
    routes['GET /api/changes/c/versions'] = [listing([gen(EVAL, 1, 'AWAITING_REVIEW', { isActive: true })])];
    await open();
    expect(await screen.findByRole('button', { name: /Send all 1 for review/ })).toBeTruthy();
    expect(screen.getByText('Add an obligation by hand')).toBeTruthy();
  });
});
