import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeShell } from '../test-utils';
import type { Api } from '../shell-contract';
import { createRegistrationUI } from './registration-module';

const shell = fakeShell();
const APP = '0b7c2f8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f', EVAL = '33333333-3333-4333-8333-333333333333', OB = '55555555-5555-4555-8555-555555555555';
const obligation = (state = 'IN_REVIEW', version = 2) => ({ id: OB, version, statement: 'The requester of a bank-account change cannot approve it.', criticality: 'MEDIUM',
  reviewState: state, proposedBy: 'author@example.test', title: 'Self-approval refused', category: 'SECURITY', suggestedSeverity: 'CRITICAL',
  verificationIntent: 'Approve as the requester.', acceptanceCriteria: ['Refused with 403'], affectedComponents: [], affectedApis: [], origin: 'GENERATED',
  facts: [{ id: 'f1', statement: 'Approval needs another person.', kind: 'REQUIREMENT', step: 'agent.business_analyst',
    citations: [{ label: 'E1', evidenceKind: 'JIRA_ISSUE', title: 'VP-1', quote: 'The requester cannot approve.', externalRef: 'VP-1', url: null }] }], lastAction: null });
const review = (roles: string[], state = 'IN_REVIEW', version = 2) => ({ evaluation: { id: EVAL, applicationId: APP, changeId: 'c', changeTitle: 'Bank-account approval', pullNumber: 6,
  headSha: '1'.repeat(40), status: 'IN_REVIEW', prUrl: 'https://github.com/acme/app/pull/6' }, myRoles: roles, obligations: [obligation(state, version)],
  flags: [{ kind: 'QUESTION', detail: 'Does this cover admins?', raisedBy: 'CRITIC', candidate: 'Self-approval refused' }], dropped: [{ title: 'Duplicate', reason: 'Duplicate of C1.' }],
  counts: { IN_REVIEW: 1 }, canFreeze: false });

let api: ReturnType<typeof vi.fn<Api>>;
let routes: Record<string, unknown[]>;
const ui = () => createRegistrationUI({ S: { session: null }, api, shell, refresh: vi.fn(async () => {}), toast: vi.fn() });
beforeEach(() => {
  routes = {};
  api = vi.fn<Api>(async (path, options) => {
    const queue = routes[`${options?.method ?? 'GET'} ${path}`];
    if (!queue?.length) throw new Error('unexpected ' + path);
    return queue.length > 1 ? queue.shift() : queue[0];
  });
});
afterEach(() => shell.reset());

describe('review page', () => {
  it('shows the evidence trail; an authority decides with a reason and a criticality, bound to the version shown', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review(['POLICY_AUTHORITY']), review(['POLICY_AUTHORITY'], 'ACCEPTED', 3)];
    routes[`POST /api/evaluations/${EVAL}/obligations/${OB}/review`] = [{ ok: true }];
    location.hash = `#/evaluations/${EVAL}/review`;
    await ui().showReview(EVAL);
    const card = screen.getByRole('region', { name: /Self-approval refused/ });
    expect(within(card).getByText('The requester cannot approve.')).toBeTruthy();
    expect(card.textContent).toContain('agents suggested CRITICAL');
    expect(screen.getByText(/Does this cover admins/)).toBeTruthy();
    const accept = within(card).getByRole('button', { name: 'Accept' }) as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    fireEvent.change(within(card).getByLabelText(/Reason/), { target: { value: 'Short' } });
    expect(accept.disabled).toBe(true);
    fireEvent.change(within(card).getByLabelText(/Reason/), { target: { value: 'Checked against VP-1 and CMP-001.' } });
    fireEvent.change(within(card).getByLabelText('Criticality if accepted'), { target: { value: 'HIGH' } });
    await act(async () => { fireEvent.click(accept); });
    const [, options] = api.mock.calls.find(([, o]) => o?.method === 'POST')!;
    expect(options!.data).toEqual({ action: 'ACCEPT', version: 2, rationale: 'Checked against VP-1 and CMP-001.', criticality: 'HIGH' });
    expect(screen.getByRole('status').textContent).toMatch(/accepted/);
    expect(screen.getByRole('region', { name: /Self-approval refused/ }).textContent).toContain('Accepted');
  });

  it('an Author submits drafts and can add one by hand; a Viewer only reads', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [review(['AUTHOR'], 'DRAFT', 1)];
    location.hash = `#/evaluations/${EVAL}/review`;
    await ui().showReview(EVAL);
    expect(screen.getByRole('button', { name: 'Submit for review' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Add an obligation by hand' })).toBeTruthy();
    shell.reset();
    routes[`GET /api/evaluations/${EVAL}/review`] = [review(['VIEWER'])];
    await ui().showReview(EVAL);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });
});
