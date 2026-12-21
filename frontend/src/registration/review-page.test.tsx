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
    fireEvent.click(within(card).getByRole('radio', { name: 'High' }));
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
    for (const name of ['Accept', 'Ask for clarification', 'Reject', 'Submit for review', 'Withdraw']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

describe('freeze and the frozen set', () => {
  it('a Policy Authority freezes exactly the versions shown, with a reason', async () => {
    const decided = { ...review(['POLICY_AUTHORITY'], 'ACCEPTED', 3), canFreeze: true, counts: { ACCEPTED: 1 } };
    routes[`GET /api/evaluations/${EVAL}/review`] = [decided];
    routes[`POST /api/evaluations/${EVAL}/freeze`] = [{ id: '66666666-6666-4666-8666-666666666666' }];
    location.hash = `#/evaluations/${EVAL}/review`;
    await ui().showReview(EVAL);
    const button = screen.getByRole('button', { name: 'Freeze set' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: 'All decided for 1111111.' } });
    await act(async () => { fireEvent.click(button); });
    const [, options] = api.mock.calls.find(([path]) => path.endsWith('/freeze'))!;
    expect(options!.data).toEqual({ rationale: 'All decided for 1111111.', expected: [{ id: OB, version: 3 }] });
    expect(location.hash).toBe('#/frozen-sets/66666666-6666-4666-8666-666666666666');
  });

  it('shows the digest check, the decisions and the download only for a verified set', async () => {
    const SET = '66666666-6666-4666-8666-666666666666';
    const set = (verified: boolean) => ({ id: SET, evaluationId: EVAL, version: 1, headSha: '1'.repeat(40), digest: 'sha256:' + 'a'.repeat(64), digestVerified: verified,
      approvedBy: 'authority@example.test', rationale: 'All decided.', approvedAt: '2026-12-06T12:00:00Z', indexVersions: { JIRA: { status: 'SKIPPED', version: null, failureCode: 'EXTERNAL_EMBEDDINGS_DISABLED' } },
      body: { pullRequest: { repository: 'acme/app', number: 6, url: 'https://github.com/acme/app/pull/6' }, obligations: [{ id: OB, version: 3, title: 'Self-approval refused',
        statement: 'S', criticality: 'HIGH', decision: 'ACCEPTED', decidedBy: 'authority@example.test', origin: 'GENERATED' }] } });
    routes[`GET /api/frozen-sets/${SET}`] = [set(true)];
    location.hash = `#/frozen-sets/${SET}`;
    await ui().showFrozenSet(SET);
    expect(screen.getByText('Digest verified')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Download JSON' }).getAttribute('href')).toBe(`/api/frozen-sets/${SET}/export`);
    expect(screen.getByRole('table', { name: 'Frozen obligations' }).textContent).toContain('Accepted');
    expect(screen.getByRole('table', { name: 'Index versions' }).textContent).toContain('EXTERNAL_EMBEDDINGS_DISABLED');
    shell.reset();
    routes[`GET /api/frozen-sets/${SET}`] = [set(false)];
    await ui().showFrozenSet(SET);
    expect(screen.getByText('Digest does not match')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Download JSON' })).toBeNull();
  });
});

describe('the frozen set carries the speculation', () => {
  const SET = '66666666-6666-4666-8666-666666666666';
  const frozen = (obligations: unknown[], extra: Record<string, unknown> = {}, bodyExtra: Record<string, unknown> = {}, verified = true) => ({ id: SET, evaluationId: EVAL, version: 1, headSha: '1'.repeat(40),
    digest: 'sha256:' + 'a'.repeat(64), digestVerified: verified, approvedBy: 'authority@example.test', rationale: 'All decided.', approvedAt: '2026-12-06T12:00:00Z', indexVersions: {}, ...extra,
    body: { pullRequest: { repository: 'acme/app', number: 6, url: 'https://github.com/acme/app/pull/6' }, obligations, ...bodyExtra } });
  const plain = { id: OB, version: 3, title: 'Self-approval refused', statement: 'The requester cannot approve.', criticality: 'HIGH', decision: 'ACCEPTED', decidedBy: 'authority@example.test', origin: 'GENERATED', speculation: null };
  const guess = { id: 'ob-s', version: 2, title: 'Approval links expire', statement: 'An approval link stops working after 24 hours.', criticality: 'HIGH', decision: 'ACCEPTED', decidedBy: 'authority@example.test', origin: 'SPECULATED',
    speculation: { ideaId: 'sp-1', criticReason: 'Kept: the stories are silent on link lifetime.', criticConcern: 'The 24 hours is a guess.', criticChecked: 'Searched the stories; found nothing.',
      reasoning: 'The change adds emailed links.', toConfirm: 'A policy setting a lifetime.', note: 'Auditors ask about it every quarter.', submittedBy: 'author@example.test', submittedAt: '2026-12-05T10:00:00.000Z' } };
  const show = async (set: unknown) => { routes[`GET /api/frozen-sets/${SET}`] = [set]; location.hash = `#/frozen-sets/${SET}`; await ui().showFrozenSet(SET); };
  const table = () => screen.getByRole('table', { name: 'Frozen obligations' });

  it('marks a speculated obligation, and folds what it rested on: the Critic\'s words, the reasoning and the Author\'s note with name and date', async () => {
    await show(frozen([plain, guess], {}, { kind: 'qivvera.frozen-obligation-set/v2', speculation: { untriaged: 0 } }));
    const rows = within(table()).getAllByRole('row').slice(1);
    expect(rows[0]!.textContent).not.toMatch(/speculated/i);
    expect(rows[1]!.textContent).toContain('Speculated');
    expect(rows[1]!.textContent).toContain('No evidence');
    const fold = rows[1]!.querySelector('details') as HTMLDetailsElement;
    expect(fold.open).toBe(false);
    expect(within(fold).getByText(/What it rested on/)).toBeTruthy();
    for (const text of ['AI opinion. Not evidence. Not checked against any source.', 'Kept: the stories are silent on link lifetime.', 'The 24 hours is a guess.', 'Searched the stories; found nothing.',
      'The change adds emailed links.', 'A policy setting a lifetime.', 'Auditors ask about it every quarter.', 'author@example.test']) expect(fold.textContent).toContain(text);
    expect(fold.querySelector('time')!.getAttribute('datetime')).toBe('2026-12-05T10:00:00.000Z');
    expect(rows[1]!.querySelector('.rv-spec.tone-ready, .rv-spec.tone-accepted')).toBeNull();
  });

  it('says how many kept ideas were never triaged, only when there were some, and only for a set that records it', async () => {
    await show(frozen([plain], {}, { kind: 'qivvera.frozen-obligation-set/v2', speculation: { untriaged: 2 } }));
    expect(screen.getByRole('region', { name: /Obligations/ }).textContent).toContain('2 kept ideas were never submitted or dismissed before this set was frozen. They are not in it.');
    shell.reset();
    await show(frozen([plain], {}, { kind: 'qivvera.frozen-obligation-set/v2', speculation: { untriaged: 1 } }));
    expect(screen.getByRole('region', { name: /Obligations/ }).textContent).toContain('1 kept idea was never submitted or dismissed before this set was frozen. It is not in it.');
    shell.reset();
    await show(frozen([plain], {}, { kind: 'qivvera.frozen-obligation-set/v2', speculation: { untriaged: 0 } }));
    expect(screen.getByRole('region', { name: /Obligations/ }).textContent).not.toContain('never submitted or dismissed');
  });

  it('shows a set frozen before this existed (no speculation anywhere) exactly as before', async () => {
    const { speculation: _s, ...old } = plain;
    await show(frozen([old], {}, { kind: 'qivvera.frozen-obligation-set/v1' }));
    expect(screen.getByText('Digest verified')).toBeTruthy();
    expect(table().textContent).toContain('Self-approval refused');
    expect(table().textContent).not.toMatch(/speculated|no evidence/i);
    expect(screen.getByRole('region', { name: /Obligations/ }).textContent).not.toContain('never submitted or dismissed');
  });

  it('still says the digest does not match, and offers no download, for a v2 set whose stored body was changed', async () => {
    await show(frozen([guess], {}, { kind: 'qivvera.frozen-obligation-set/v2', speculation: { untriaged: 0 } }, false));
    expect(screen.getByText('Digest does not match')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Download JSON' })).toBeNull();
  });

  it('tells the Policy Authority, before freezing, that kept ideas nobody handled will be recorded as untriaged, and does not stop the freeze', async () => {
    const idea = (n: number, status: string) => ({ id: `sp-${n}`, status, title: `Idea ${n}`, statement: 's', category: 'SECURITY', suggestedSeverity: 'LOW', verificationIntent: 'v', acceptanceCriteria: ['a'], affectedComponents: [], affectedApis: [],
      proposerReasoning: 'r', toConfirm: 'c', basisFacts: [], criticReason: 'k', criticConcern: null, criticChecked: 'l', droppedBy: null, dropReason: null, decidedBy: null, decidedAt: null, note: null, obligationId: null, createdAt: '2026-12-06T10:00:00.000Z' });
    const decided = { ...review(['POLICY_AUTHORITY'], 'ACCEPTED', 3), canFreeze: true, counts: { ACCEPTED: 1 }, speculation: { state: 'DONE', reason: null }, speculations: [idea(1, 'PROPOSED'), idea(2, 'DISMISSED'), idea(3, 'PROPOSED')] };
    routes[`GET /api/evaluations/${EVAL}/review`] = [decided];
    location.hash = `#/evaluations/${EVAL}/review`;
    await ui().showReview(EVAL);
    const panel = screen.getByRole('region', { name: 'Freeze this set' });
    expect(panel.textContent).toContain('2 kept ideas have not been submitted or dismissed. Freezing does not wait for them; the set records that 2 were never triaged.');
    fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: 'All decided for 1111111.' } });
    expect((screen.getByRole('button', { name: 'Freeze set' }) as HTMLButtonElement).disabled).toBe(false);
    shell.reset();
    routes[`GET /api/evaluations/${EVAL}/review`] = [{ ...decided, speculations: [idea(2, 'DISMISSED')] }];
    await ui().showReview(EVAL);
    expect(screen.getByRole('region', { name: 'Freeze this set' }).textContent).not.toContain('never triaged');
  });
});

describe('spec gaps', () => {
  const PATH = '.kiro/specs/approval/requirements.md';
  const gaps = [{ path: PATH, quote: 'Approval links expire in one hour.', status: 'NOT_SEEN', note: 'No expiry is checked.' },
    { path: PATH, quote: 'A second person approves every payment.', status: 'DIFFERS', note: 'Only over 1000.' }];
  // The server still sends each gap as a code-raised question too; other findings stay where they were.
  const flags = [{ kind: 'QUESTION', raisedBy: 'CODE', candidate: null, detail: `Developer's spec (a claim, not proof), ${PATH}: "Approval links expire in one hour.": the spec says it, the Change Analyst did not see it in the code.` },
    { kind: 'QUESTION', raisedBy: 'CRITIC', candidate: null, detail: 'Does this cover admins?' },
    { kind: 'UNCOVERED_FACT', raisedBy: 'CODE', candidate: null, detail: 'No candidate covers: Emails are sent.' }];
  const open = async (roles: string[], extra: object = {}) => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [{ ...review(roles, 'DRAFT', 1), flags, specGaps: gaps, ...extra }];
    location.hash = `#/evaluations/${EVAL}/review`;
    await ui().showReview(EVAL);
  };

  it('lists each gap in its own section, once, and keeps the other findings under the checks', async () => {
    await open(['VIEWER']);
    const section = screen.getByRole('region', { name: 'Spec gaps (2)' });
    expect(section.textContent).toContain('not proof');
    for (const words of ['Not seen in the code', 'Does it differently', 'Approval links expire in one hour.', 'Only over 1000.', PATH]) expect(section.textContent).toContain(words);
    const checks = screen.getByRole('region', { name: 'Checks on the agents\' work' });
    expect(checks.textContent).toContain('Does this cover admins?');
    expect(checks.textContent).toContain('Emails are sent.');
    expect(checks.textContent).not.toContain('Developer\'s spec (a claim');
    expect(screen.queryByRole('button', { name: /Add as obligation/ })).toBeNull();
  });

  it('shows nothing for a change without gaps, or a server that sends none', async () => {
    await open(['AUTHOR'], { specGaps: [], flags: [] });
    expect(screen.queryByRole('region', { name: /Spec gaps/ })).toBeNull();
    shell.reset();
    await open(['AUTHOR'], { specGaps: undefined });
    expect(screen.queryByRole('region', { name: /Spec gaps/ })).toBeNull();
    expect(screen.getByRole('region', { name: 'Checks on the agents\' work' }).textContent).toContain('Developer\'s spec (a claim');
  });

  it('an Author turns a gap into an obligation: the quote fills the statement, the rest is theirs to write', async () => {
    await open(['AUTHOR']);
    routes[`POST /api/evaluations/${EVAL}/obligations`] = [{ ok: true }];
    const statement = () => screen.getByLabelText('Statement *') as HTMLTextAreaElement;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add as obligation: Approval links expire in one hour.' })); });
    expect(statement().value).toBe('Approval links expire in one hour.');
    expect(statement().closest('details')!.open).toBe(true);
    expect(document.activeElement).toBe(screen.getByLabelText('Title *'));
    for (const label of ['Title *', 'Category *', 'How it could be verified *', /Acceptance criteria/]) expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe('');
    // Picking another gap replaces the statement.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add as obligation: A second person approves every payment.' })); });
    expect(statement().value).toBe('A second person approves every payment.');
    fireEvent.change(screen.getByLabelText('Title *'), { target: { value: 'Two people' } });
    fireEvent.change(screen.getByLabelText('Category *'), { target: { value: 'SECURITY' } });
    fireEvent.change(screen.getByLabelText('How it could be verified *'), { target: { value: 'Approve alone.' } });
    fireEvent.change(screen.getByLabelText(/Acceptance criteria/), { target: { value: 'Refused' } });
    await act(async () => { fireEvent.submit(statement().closest('form')!); });
    const [, options] = api.mock.calls.find(([path, o]) => o?.method === 'POST' && path.endsWith('/obligations'))!;
    expect(options!.data).toEqual({ title: 'Two people', statement: 'A second person approves every payment.', category: 'SECURITY', verificationIntent: 'Approve alone.', acceptanceCriteria: ['Refused'] });
    expect(statement().value).toBe('');
  });
});
