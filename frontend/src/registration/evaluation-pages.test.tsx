import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeShell } from '../test-utils';
import type { Api } from '../shell-contract';
import { createRegistrationUI } from './registration-module';
import { POLL_MS } from './EvaluationPage';

const shell = fakeShell();
const APP = '0b7c2f8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f', CHANGE = '22222222-2222-4222-8222-222222222222', EVAL = '33333333-3333-4333-8333-333333333333';
const H1 = '1'.repeat(40);
const pulls = (roles = ['AUTHOR']) => ({ repository: 'acme/app', llmModel: 'anthropic/claude-sonnet-4.5', myRoles: roles, changes: [{ id: CHANGE, title: 'Bank-account approval' }],
  pulls: [{ number: 6, title: 'Approval', author: 'dev', headRef: 'feature/x', headSha: H1, status: 'NEEDS_EVALUATION', evaluationId: null },
    { number: 7, title: 'Retry', author: 'dev', headRef: 'fix/y', headSha: '2'.repeat(40), status: 'IN_PROGRESS', evaluationId: EVAL }] });
const evaluation = (status = 'QUEUED', final = false) => ({ id: EVAL, applicationId: APP, changeTitle: 'Bank-account approval', repository: 'acme/app', pullNumber: 6,
  prTitle: 'Approval', prUrl: 'https://github.com/acme/app/pull/6', headSha: H1, status, final, llmModel: 'anthropic/claude-sonnet-4.5', requestedBy: 'author@example.test',
  createdAt: '2026-12-06T10:00:00Z', supersededBy: null, myRoles: ['AUTHOR'] });

let api: ReturnType<typeof vi.fn<Api>>;
let routes: Record<string, unknown[]>;
const ui = () => createRegistrationUI({ S: { session: null, workspace: { applications: [{ id: APP, name: 'VendorPay' }] } as never }, api, shell, refresh: vi.fn(async () => {}), toast: vi.fn() });

beforeEach(() => {
  routes = {};
  api = vi.fn<Api>(async (path, options) => {
    const queue = routes[`${options?.method ?? 'GET'} ${path}`];
    if (!queue?.length) throw new Error('unexpected ' + path);
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next instanceof Error) throw next;
    return next;
  });
});
afterEach(() => { shell.reset(); vi.useRealTimers(); });

describe('pull requests page', () => {
  it('shows each status in words and starts an evaluation only after the AI confirmation, for the exact commit', async () => {
    routes[`GET /api/applications/${APP}/pulls`] = [pulls()];
    routes[`POST /api/changes/${CHANGE}/evaluations`] = [{ id: EVAL }];
    location.hash = `#/applications/${APP}/pulls`;
    await ui().showPulls(APP);
    expect(screen.getByText('Needs evaluation')).toBeTruthy();
    expect(screen.getByText('Evaluation in progress')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open' }).getAttribute('href')).toBe(`#/evaluations/${EVAL}`);
    fireEvent.click(screen.getByRole('button', { name: 'Evaluate pull request #6' }));
    expect(screen.getAllByTitle(H1).find(el => el.closest('p')?.textContent?.startsWith('Qivvera evaluates exactly commit'))?.textContent).toBe(H1.slice(0, 7)); // short in the sentence, the full commit on hover
    const start = screen.getByRole('button', { name: 'Start evaluation' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/anthropic\/claude-sonnet-4\.5/));
    expect(start.disabled).toBe(false);
    await act(async () => { fireEvent.click(start); });
    const [, options] = api.mock.calls.find(([path]) => path.endsWith('/evaluations'))!;
    const data = options!.data as Record<string, unknown>;
    expect([data.pullNumber, data.expectedHeadSha, data.aiConfirmed]).toEqual([6, H1, true]);
    expect(String(data.requestKey)).toMatch(/^[A-Za-z0-9]{8,40}$/);
    expect(location.hash).toBe(`#/evaluations/${EVAL}`);
  });

  it('a Viewer sees the list but cannot evaluate', async () => {
    routes[`GET /api/applications/${APP}/pulls`] = [pulls(['VIEWER'])];
    location.hash = `#/applications/${APP}/pulls`;
    await ui().showPulls(APP);
    expect((screen.getByRole('button', { name: 'Evaluate pull request #6' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('evaluation page', () => {
  it('polls every 2 s while open, adds new events, and stops when the evaluation is final', async () => {
    vi.useFakeTimers();
    routes[`GET /api/evaluations/${EVAL}`] = [evaluation(), evaluation('CANCELLED', true)];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'QUEUED', final: false, events: [{ seq: 1, kind: 'QUEUED', message: 'Evaluation queued for pull request #6 at 1111111.', at: '2026-12-06T10:00:00Z' }] }];
    routes[`GET /api/evaluations/${EVAL}/events?after=1`] = [{ status: 'CANCELLED', final: true, events: [{ seq: 2, kind: 'CANCELLED', message: 'Cancelled by author@example.test.', at: '2026-12-06T10:00:05Z' }] }];
    location.hash = `#/evaluations/${EVAL}`;
    await ui().showEvaluation(EVAL);
    const head = screen.getByRole('region', { name: 'Evaluation' });
    expect(within(head).getByText('Queued')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Evaluating pull request #6' })).toBeTruthy();
    // The pinned commit: its short form on the button, the full hash in its name, and copied in full.
    expect(screen.getByRole('button', { name: `Copy the full commit ${H1}` }).textContent).toBe(H1.slice(0, 7));
    expect(screen.getByText('Waiting for the agents service to start this evaluation.')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    expect(screen.getByText('Cancelled by author@example.test.')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Evaluation' })).getByText('Cancelled')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Evaluation of pull request #6' })).toBeTruthy();
    const calls = api.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
    expect(api.mock.calls.length).toBe(calls); // final: no more polling
    expect(screen.queryByRole('button', { name: 'Cancel evaluation' })).toBeNull();
  });

  it('leads back to the change it was started for, or to the pull requests list for an older evaluation', async () => {
    routes[`GET /api/evaluations/${EVAL}`] = [{ ...evaluation('COMPLETED', true), changeId: CHANGE }];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'COMPLETED', final: true, events: [] }];
    location.hash = `#/evaluations/${EVAL}`;
    await ui().showEvaluation(EVAL);
    expect(screen.getByRole('link', { name: 'Back to Bank-account approval' }).getAttribute('href')).toBe(`#/changes/${CHANGE}`);
    shell.reset();
    routes[`GET /api/evaluations/${EVAL}`] = [evaluation('COMPLETED', true)];
    await ui().showEvaluation(EVAL);
    expect(screen.getByRole('link', { name: 'Back to Pull requests' }).getAttribute('href')).toBe(`#/applications/${APP}/pulls`);
  });

  it('an Author can cancel; the live activity feed is a polite live region', async () => {
    routes[`GET /api/evaluations/${EVAL}`] = [evaluation()];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'QUEUED', final: false, events: [] }];
    routes[`POST /api/evaluations/${EVAL}/cancel`] = [evaluation('CANCELLED', true)];
    location.hash = `#/evaluations/${EVAL}`;
    await ui().showEvaluation(EVAL);
    expect(screen.getByRole('list', { name: 'Activity log' }).getAttribute('aria-live')).toBe('polite');
    // Cancel is in the header card, beside the status it changes.
    const head = screen.getByRole('region', { name: 'Evaluation' });
    await act(async () => { fireEvent.click(within(head).getByRole('button', { name: 'Cancel evaluation' })); });
    expect(within(head).getByText('Cancelled')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel evaluation' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Evaluation progress' }).textContent).toContain('Evaluation cancelled. Finished steps are kept in the log.');
  });

  it('a refused cancel is told in the header card, beside the button', async () => {
    routes[`GET /api/evaluations/${EVAL}`] = [evaluation()];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'QUEUED', final: false, events: [] }];
    routes[`POST /api/evaluations/${EVAL}/cancel`] = [Object.assign(new Error('This evaluation is already frozen.'), { status: 409, code: 'EVALUATION_FINAL' })];
    location.hash = `#/evaluations/${EVAL}`;
    await ui().showEvaluation(EVAL);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel evaluation' })); });
    expect(within(screen.getByRole('region', { name: 'Evaluation' })).getByRole('alert').textContent).toBe('This evaluation is already frozen.');
  });
});

describe('evaluation page: the flow, the log and the result', () => {
  const steps = [
    { stepKey: 'start', attempt: 1, status: 'DONE', toolCalls: 2, startedAt: '2026-12-06T10:00:00Z', finishedAt: '2026-12-06T10:00:03Z' },
    { stepKey: 'index', attempt: 1, status: 'RUNNING', toolCalls: 0, startedAt: '2026-12-06T10:00:03Z', finishedAt: null }];
  const events = [
    { seq: 1, stepKey: null, kind: 'QUEUED', message: 'Evaluation queued for pull request #6 at 1111111.', at: '2026-12-06T10:00:00Z' },
    { seq: 2, stepKey: 'start', kind: 'STEP', message: 'Reading pull request #6.', at: '2026-12-06T10:00:01Z' },
    { seq: 3, stepKey: 'index', kind: 'STEP', message: 'Refreshing the code graph.', at: '2026-12-06T10:00:04Z' }];
  const open = async (data: Record<string, unknown>, feed = events) => {
    routes[`GET /api/evaluations/${EVAL}`] = [data];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: data['status'], final: false, events: feed }];
    location.hash = `#/evaluations/${EVAL}`;
    await act(async () => { await ui().showEvaluation(EVAL); });
  };

  it('shows each step with its recorded state and how long it took, and nothing estimated', async () => {
    await open({ ...evaluation('INDEXING'), changeId: CHANGE, steps });
    const read = screen.getByRole('button', { name: /^Read the change/ });
    expect(read.textContent).toContain('Done · 3.0s');
    expect(read.textContent).toContain('2 lookups');
    expect(screen.getByRole('button', { name: /^Learn the project/ }).textContent).toContain('Working');
    expect(screen.getByRole('button', { name: /^Write obligations/ }).textContent).toContain('Waiting');
    const stage = screen.getByRole('region', { name: 'Evaluation progress' });
    expect(stage.textContent).toContain('Usually 2–3 minutes');
    expect(stage.textContent).not.toMatch(/left|%/);
    expect(within(stage).getByText('Obligations found').nextElementSibling!.textContent).toContain('not known yet');
  });

  describe('the speculation step', () => {
    const base = ['start', 'index', 'agent.change_analyst', 'agent.business_analyst', 'agent.policy_analyst', 'agent.risk_historian', 'agent.api_contract_analyst',
      'agent.obligation_writer', 'validate'].map(stepKey => ({ stepKey, attempt: 1, status: 'DONE', toolCalls: 0, startedAt: '2026-12-06T10:00:00Z', finishedAt: '2026-12-06T10:00:02Z' }));
    const publish = { stepKey: 'publish', attempt: 1, status: 'DONE', toolCalls: 0, startedAt: '2026-12-06T10:00:30Z', finishedAt: '2026-12-06T10:00:31Z' };

    it('says plainly that it was switched off, there is no earlier Raise ideas box, and the evaluation is still finished', async () => {
      const off = (stepKey: string) => ({ stepKey, attempt: 1, status: 'SKIPPED', failureCode: 'SWITCHED_OFF', toolCalls: 0 });
      await open({ ...evaluation('AWAITING_REVIEW'), changeId: CHANGE, steps: [...base, off('agent.speculation_critic'), publish] });
      expect(screen.getByRole('button', { name: /^Raise and check ideas/ }).textContent).toContain('Switched off');
      expect(screen.queryByRole('button', { name: /^Raise ideas/ })).toBeNull();
      const stage = screen.getByRole('region', { name: 'Evaluation progress' });
      expect(stage.textContent).toContain('Finished in');
      expect(within(stage).getByText('Steps').nextElementSibling!.textContent).toMatch(/^(\d+) \/ \1$/);
    });

    it('shows it as failed without making the evaluation look failed', async () => {
      const failed = { stepKey: 'agent.speculation_critic', attempt: 3, status: 'FAILED', failureCode: 'OUTPUT_INVALID', toolCalls: 0 };
      await open({ ...evaluation('AWAITING_REVIEW'), changeId: CHANGE, steps: [...base, failed, publish] });
      expect(screen.getByRole('button', { name: /^Raise and check ideas/ }).textContent).toContain('Failed · attempt 3 · run continued');
      const stage = screen.getByRole('region', { name: 'Evaluation progress' });
      expect(stage.textContent).toContain('Finished in');
      expect(within(stage).getByText('Steps').nextElementSibling!.textContent).toMatch(/^(\d+) \/ \1$/);
    });

    it('still draws both boxes for an evaluation made while two agents did this work, a failed Raise ideas included', async () => {
      const failed = { stepKey: 'agent.speculator', attempt: 3, status: 'FAILED', failureCode: 'OUTPUT_INVALID', toolCalls: 0 };
      await open({ ...evaluation('AWAITING_REVIEW'), changeId: CHANGE, steps: [...base, failed, publish] });
      expect(screen.getByRole('button', { name: /^Raise ideas/ }).textContent).toContain('Failed · attempt 3 · run continued');
      expect(screen.getByRole('button', { name: /^Raise and check ideas/ }).textContent).toContain('Not run');
    });

    it('lays the graph out in as many columns as it draws: eight with one idea box, nine with an older evaluation\'s two', async () => {
      const done = (stepKey: string) => ({ stepKey, attempt: 1, status: 'DONE', toolCalls: 0 });
      await open({ ...evaluation('AWAITING_REVIEW'), changeId: CHANGE, steps: [...base, done('agent.speculation_critic'), publish] });
      let graph = screen.getByRole('group', { name: /Evaluation steps/ });
      expect(graph.classList.contains('has-extra')).toBe(true);
      expect(graph.classList.contains('has-two')).toBe(false);
      // The stylesheet sizes the columns and decides when to stack from this count, so it must match what is drawn.
      expect(graph.classList.contains('cols-8')).toBe(true);
      shell.reset();
      await open({ ...evaluation('AWAITING_REVIEW'), changeId: CHANGE, steps: [...base, done('agent.speculator'), done('agent.speculation_critic'), publish] });
      graph = screen.getByRole('group', { name: /Evaluation steps/ });
      expect(graph.classList.contains('has-two')).toBe(true);
      expect(graph.classList.contains('cols-9')).toBe(true);
    });

    it('lays out seven columns when no idea box is drawn', async () => {
      await open({ ...evaluation('AWAITING_REVIEW'), changeId: CHANGE, steps: [...base, publish] });
      const graph = screen.getByRole('group', { name: /Evaluation steps/ });
      expect(graph.classList.contains('cols-7')).toBe(true);
      expect(graph.classList.contains('has-extra')).toBe(false);
    });

    it('is not drawn for an evaluation that finished before it existed', async () => {
      await open({ ...evaluation('AWAITING_REVIEW'), changeId: CHANGE, steps: [...base, publish] });
      expect(screen.queryByRole('button', { name: /^Raise ideas/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /^Raise and check ideas/ })).toBeNull();
    });
  });

  it('choosing a step shows only its log lines, and the filter can be cleared', async () => {
    await open({ ...evaluation('INDEXING'), changeId: CHANGE, steps });
    const log = screen.getByRole('list', { name: 'Activity log' });
    expect(within(log).getAllByRole('listitem')).toHaveLength(3);
    const read = screen.getByRole('button', { name: /^Read the change/ });
    fireEvent.click(read);
    expect(read.getAttribute('aria-pressed')).toBe('true');
    expect(within(log).getAllByRole('listitem').map(li => li.textContent)).toEqual([expect.stringContaining('Reading pull request #6.')]);
    expect(screen.getByText('Showing Read the change')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show all steps' }));
    expect(within(log).getAllByRole('listitem')).toHaveLength(3);
  });

  it('once the obligations exist: how many, the statements behind them by source, and the way to review them', async () => {
    routes[`GET /api/evaluations/${EVAL}/review`] = [{ flags: [], obligations: [
      { facts: [{ id: 'f1', step: 'agent.business_analyst' }, { id: 'f2', step: 'agent.policy_analyst' }] },
      { facts: [{ id: 'f1', step: 'agent.business_analyst' }, { id: 'f3', step: 'agent.business_analyst' }] }] }];
    await open({ ...evaluation('AWAITING_REVIEW'), changeId: CHANGE, steps: [...steps, { stepKey: 'validate', attempt: 1, status: 'DONE' }] });
    const result = screen.getByRole('region', { name: 'Ready for review' });
    expect(result.textContent).toContain('The agents proposed 2 obligations for this change.');
    expect(within(result).getByRole('link', { name: 'Review 2 obligations' }).getAttribute('href')).toBe(`#/evaluations/${EVAL}/review`);
    expect(within(result).getAllByRole('listitem').map(li => li.textContent)).toEqual(['Business rules2 statements', 'Company policies1 statement']);
    // The breakdown sits under the text, in the heading's column; the way on stands apart, after it (on the right).
    const heading = within(result).getByRole('heading', { name: 'Ready for review' }), legend = within(result).getByRole('list');
    const way = within(result).getByRole('link', { name: 'Review 2 obligations' });
    expect([heading.parentElement!.contains(legend), heading.parentElement!.contains(way), legend.compareDocumentPosition(way) & Node.DOCUMENT_POSITION_FOLLOWING])
      .toEqual([true, false, Node.DOCUMENT_POSITION_FOLLOWING]);
    const stage = screen.getByRole('region', { name: 'Evaluation progress' });
    expect(within(stage).getByText('Obligations found').nextElementSibling!.textContent).toBe('2');
    expect(screen.queryByRole('button', { name: 'Open full log' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel evaluation' })).not.toBeNull();   // not final yet: still cancellable, as before
  });

  it('a cancelled evaluation offers Run again, which opens the change where Restart evaluation is', async () => {
    await open({ ...evaluation('CANCELLED', true), changeId: CHANGE, steps });
    expect(screen.getByRole('link', { name: 'Run again' }).getAttribute('href')).toBe(`#/changes/${CHANGE}`);
    expect(screen.queryByRole('button', { name: 'Cancel evaluation' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Write obligations/ }).textContent).toContain('Cancelled');
  });

  it('copies the full commit and says so', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await open({ ...evaluation('INDEXING'), changeId: CHANGE, steps });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: `Copy the full commit ${H1}` })); });
    expect(writeText).toHaveBeenCalledWith(H1);
    expect(screen.getByText('Commit hash copied')).toBeTruthy();
  });
});

describe('index panel', () => {
  const status = (over: Record<string, unknown> = {}) => ({ agentsConfigured: true, myRoles: ['AUTHOR'], targets: [
    { target: 'CODE_GRAPH', status: 'DONE', startedAt: '2026-12-06T10:00:00Z', finishedAt: '2026-12-06T10:01:00Z', note: 'Base graph at abc1234: 3 files.' },
    { target: 'POLICY_GRAPH', status: 'RUNNING', startedAt: '2026-12-06T10:00:00Z', finishedAt: null },
    { target: 'API_DOCS', status: 'SKIPPED', failureCode: 'API_SPEC_PATH_NOT_SET', note: 'No API description file is configured.' },
    { target: 'JIRA', status: 'FAILED', failureCode: 'UPSTREAM_HTTP_401', note: 'Jira answered 401.' },
    { target: 'XRAY', status: 'NEVER' }, { target: 'AUTOMATION_GRAPH', status: 'DONE', note: 'Automation code at abc1234: 2 files, 1 tests.' }], ...over });

  it('shows each source in words and lets an Author ask for a pass', async () => {
    routes[`GET /api/applications/${APP}/pulls`] = [pulls()];
    routes[`GET /api/applications/${APP}/index-status`] = [status()];
    routes[`POST /api/applications/${APP}/index`] = [{ requested: true }];
    location.hash = `#/applications/${APP}/pulls`;
    await act(async () => { await ui().showPulls(APP); });
    const table = screen.getByRole('table', { name: 'Index status by source' });
    for (const words of ['Automation code and tests', 'Code graph', 'Indexed', 'Indexing…', 'Skipped', 'Failed', 'Not indexed yet', '(API_SPEC_PATH_NOT_SET)'])
      expect(table.textContent).toContain(words);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Index now' })); });
    expect(api.mock.calls.some(([path, options]) => path.endsWith('/index') && options?.method === 'POST')).toBe(true);
    expect(screen.getByRole('status').textContent).toMatch(/Index requested/);
  });

  it('a Viewer, or a deployment without agents, gets no Index now', async () => {
    routes[`GET /api/applications/${APP}/pulls`] = [pulls(['VIEWER'])];
    routes[`GET /api/applications/${APP}/index-status`] = [status({ myRoles: ['VIEWER'] })];
    location.hash = `#/applications/${APP}/pulls`;
    await act(async () => { await ui().showPulls(APP); });
    expect(screen.queryByRole('button', { name: 'Index now' })).toBeNull();
    shell.reset();
    routes[`GET /api/applications/${APP}/pulls`] = [pulls()];
    routes[`GET /api/applications/${APP}/index-status`] = [status({ agentsConfigured: false })];
    await act(async () => { await ui().showPulls(APP); });
    expect(screen.queryByRole('button', { name: 'Index now' })).toBeNull();
    expect(screen.getByText(/no agents service/)).toBeTruthy();
  });
});

describe('evaluation steps and outcomes', () => {
  it('shows each step in words, explains a failure, and stops polling once nothing changes by itself', async () => {
    vi.useFakeTimers();
    const failed = { ...evaluation('FAILED'), failureCode: 'EXTERNAL_AI_DISABLED', changeId: CHANGE,
      steps: [{ stepKey: 'agent.change_analyst', attempt: 1, status: 'FAILED', failureCode: 'OUTPUT_INVALID', toolCalls: 3 },
        { stepKey: 'agent.change_analyst', attempt: 2, status: 'DONE', toolCalls: 7 }] };
    routes[`GET /api/evaluations/${EVAL}`] = [failed];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'FAILED', final: false, events: [] }];
    location.hash = `#/evaluations/${EVAL}`;
    await ui().showEvaluation(EVAL);
    expect(screen.getByText(/External AI is switched off/)).toBeTruthy();
    const steps = screen.getByRole('table', { name: 'Workflow steps' });
    expect(steps.textContent).toContain('Understand change');
    expect(steps.textContent).not.toContain('Analyst');
    expect(steps.textContent).toContain('(OUTPUT_INVALID)');
    const calls = api.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
    expect(api.mock.calls.length).toBe(calls);
  });

  it('after the double-check, shows one collapsed line for statements rejected for missing evidence, in plain words', async () => {
    routes[`GET /api/evaluations/${EVAL}`] = [{ ...evaluation('AWAITING_REVIEW'), changeId: CHANGE, steps: [{ stepKey: 'validate', attempt: 1, status: 'DONE' }] }];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'AWAITING_REVIEW', final: false, events: [] }];
    routes[`GET /api/evaluations/${EVAL}/review`] = [{ flags: [
      { kind: 'DROPPED_CITATION', detail: 'agent.risk_historian: fact "Refunds are capped" quote is not in the evidence.' },
      { kind: 'UNCOVERED_FACT', detail: 'No candidate covers: x' }], dropped: [{ title: 'Cap refunds', reason: 'Critic: duplicate: Same as C1.' }] }];
    location.hash = `#/evaluations/${EVAL}`;
    await act(async () => { await ui().showEvaluation(EVAL); });
    const details = document.querySelector('details.pl-rejected') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')!.textContent).toBe('1 claim the agents could not prove (not used)');
    expect(details.textContent).toContain('Past incidents: statement "Refunds are capped" quote is not in the evidence.');
    expect(details.textContent).not.toMatch(/agent\.|No candidate covers|Cap refunds/);     // other flags and left-out obligations are not shown here
    expect(document.querySelector('.ev-stage h3, .ev-stage h4')).toBeNull();                 // one label, no extra headings
  });

  it('asks for nothing before the double-check has run, and shows nothing when the read fails or nothing was rejected', async () => {
    routes[`GET /api/evaluations/${EVAL}`] = [{ ...evaluation('ANALYSING'), changeId: CHANGE, steps: [{ stepKey: 'validate', attempt: 1, status: 'RUNNING' }] }];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'ANALYSING', final: false, events: [] }];
    location.hash = `#/evaluations/${EVAL}`;
    await act(async () => { await ui().showEvaluation(EVAL); });
    expect(api.mock.calls.some(([path]) => path.endsWith('/review'))).toBe(false);
    shell.reset();
    routes[`GET /api/evaluations/${EVAL}`] = [{ ...evaluation('AWAITING_REVIEW'), changeId: CHANGE }];   // no review route: the read fails
    await act(async () => { await ui().showEvaluation(EVAL); });
    expect(document.querySelector('details.pl-rejected')).toBeNull();
    expect(screen.getByRole('link', { name: 'Review the proposed obligations' })).toBeTruthy();         // the page still works
  });

  it('links to the change when obligations await review', async () => {
    routes[`GET /api/evaluations/${EVAL}`] = [{ ...evaluation('AWAITING_REVIEW'), changeId: CHANGE }];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'AWAITING_REVIEW', final: false, events: [] }];
    location.hash = `#/evaluations/${EVAL}`;
    await ui().showEvaluation(EVAL);
    expect(screen.getByRole('link', { name: 'Review the proposed obligations' }).getAttribute('href')).toBe(`#/evaluations/${EVAL}/review`);
  });
});

describe('after the run: one way into the review', () => {
  const open = async (data: Record<string, unknown>) => {
    routes[`GET /api/evaluations/${EVAL}`] = [{ ...data, changeId: CHANGE }];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: data.status, final: data.final, events: [] }];
    location.hash = `#/evaluations/${EVAL}`;
    await act(async () => { await ui().showEvaluation(EVAL); });
  };

  it('has no "What happens next" card; while the agents work there is no review link or button yet', async () => {
    await open(evaluation('ANALYSING'));
    expect(screen.queryByRole('region', { name: 'What happens next' })).toBeNull();
    expect(screen.queryByRole('link', { name: /Review/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Review/ })).toBeNull();
  });

  it('once obligations exist, the result card is the only way into the review, last on the page, without Open full log', async () => {
    await open(evaluation('AWAITING_REVIEW'));
    const result = screen.getByRole('region', { name: 'Ready for review' });
    expect(within(result).getByRole('link', { name: 'Review the proposed obligations' }).getAttribute('href')).toBe(`#/evaluations/${EVAL}/review`);
    expect(screen.getAllByRole('link', { name: /Review/ })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Open full log' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'What happens next' })).toBeNull();
    const regions = [...document.querySelectorAll('.registration section')];
    expect(regions.at(-1)).toBe(result);
  });

  it('opened from a change, Back returns to that change and it is the change preselected; otherwise Back goes to the application', async () => {
    const data = pulls();
    const other = '44444444-4444-4444-8444-444444444444';
    routes[`GET /api/applications/${APP}/pulls`] = [{ ...data, changes: [{ id: other, title: 'Earlier change' }, ...data.changes] }, { ...data, changes: [{ id: other, title: 'Earlier change' }, ...data.changes] }];
    await act(async () => { await ui().showPulls(APP, CHANGE); });
    expect(screen.getByRole('link', { name: 'Back to Bank-account approval' }).getAttribute('href')).toBe(`#/changes/${CHANGE}`);
    shell.reset();
    await act(async () => { await ui().showPulls(APP); });
    expect(screen.getByRole('link', { name: 'Back to Application' }).getAttribute('href')).toBe(`#/applications/${APP}`);
  });

  it('lets each pull request get a change of its own, from the choice or after a refusal', async () => {
    const NEW = '66666666-6666-4666-8666-666666666666';
    routes[`GET /api/applications/${APP}/pulls`] = [pulls()];
    routes[`POST /api/changes/${CHANGE}/evaluations`] = [Object.assign(new Error('This change already belongs to pull request #5.'), { status: 409, code: 'CHANGE_HAS_OTHER_PULL' })];
    routes[`POST /api/applications/${APP}/changes`] = [{ change: { id: NEW } }];
    await act(async () => { await ui().showPulls(APP); });
    fireEvent.click(screen.getByRole('button', { name: 'Evaluate pull request #6' }));
    expect(within(screen.getByLabelText('Change this pull request implements')).getByRole('option', { name: /A new change for this pull request/ })).toBeTruthy();
    // A refusal explains itself and offers the way forward.
    fireEvent.click(screen.getByLabelText(/anthropic\/claude-sonnet-4\.5/));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start evaluation' })); });
    expect(screen.getByText('This pull request cannot go on that change.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create a new change for #6' }));
    expect(screen.queryByRole('button', { name: 'Start evaluation' })).toBeNull();
    expect((screen.getByLabelText('Title *') as HTMLInputElement).value).toBe('Approval');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create change and continue' })); });
    expect(location.hash).toBe(`#/changes/${NEW}/pulls/6`);
  });

  it('a frozen evaluation links to the reviewed obligations and the frozen set; one that ended offers no review; a replaced one links to the newer', async () => {
    await open({ ...evaluation('FROZEN', true), frozenSetId: 'set-1' });
    const result = screen.getByRole('region', { name: 'Reviewed and frozen' });
    expect(within(result).getByRole('link', { name: 'See the reviewed obligations' })).toBeTruthy();
    expect(within(result).getByRole('link', { name: 'Open the frozen obligation set' }).getAttribute('href')).toBe('#/frozen-sets/set-1');
    shell.reset();
    await open({ ...evaluation('FAILED'), failureCode: 'TOOL_LIMIT' });
    expect(screen.queryByRole('link', { name: /Review/ })).toBeNull();
    expect(screen.getByText(/used up its 50 tool calls/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to Bank-account approval' }).getAttribute('href')).toBe(`#/changes/${CHANGE}`);
    shell.reset();
    await open({ ...evaluation('SUPERSEDED', true), supersededBy: 'newer-1' });
    expect(within(screen.getByRole('region', { name: 'Evaluation' })).getByRole('link', { name: 'Open the newer evaluation' }).getAttribute('href')).toBe('#/evaluations/newer-1');
  });

  it('explains a revision conflict in words instead of showing only its code', async () => {
    await open({ ...evaluation('FAILED'), failureCode: 'REVISION_CONFLICT' });
    expect(screen.getByText(/moved on to a newer revision while the agents were working/)).toBeTruthy();
    expect(screen.queryByText(/REVISION_CONFLICT/)).toBeNull();
  });
});

describe('pull request outcomes', () => {
  it('a failed evaluation can be viewed and evaluated again; one awaiting review is opened, not re-run', async () => {
    const data = pulls();
    routes[`GET /api/applications/${APP}/pulls`] = [{ ...data, changes: [...data.changes, { id: '44444444-4444-4444-8444-444444444444', title: 'Earlier change' }],
      pulls: [{ ...data.pulls[0], status: 'EVALUATION_FAILED', evaluationId: EVAL, changeId: '44444444-4444-4444-8444-444444444444' },
      { ...data.pulls[1], number: 8, status: 'AWAITING_REVIEW', evaluationId: EVAL }] }];
    routes[`GET /api/applications/${APP}/index-status`] = [{ agentsConfigured: true, myRoles: ['AUTHOR'], targets: [] }];
    location.hash = `#/applications/${APP}/pulls`;
    await act(async () => { await ui().showPulls(APP); });
    expect(screen.getByText('Evaluation failed')).toBeTruthy();
    expect(screen.getByText('Awaiting review')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Evaluate again pull request #6' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Evaluate again pull request #6' }));
    expect((screen.getByLabelText('Change this pull request implements') as HTMLSelectElement).value).toBe('44444444-4444-4444-8444-444444444444');
    expect(screen.queryByRole('button', { name: /pull request #8/ })).toBeNull();
    expect(screen.getAllByRole('link', { name: 'View' }).map(a => a.getAttribute('href'))).toEqual([`#/evaluations/${EVAL}`, `#/evaluations/${EVAL}`]);
  });
});

describe('evaluation page: the boxes follow the run, not only the overall status', () => {
  const at = (s: number) => `2026-12-06T10:00:${String(s).padStart(2, '0')}Z`;
  const step = (stepKey: string, status: string, over: Record<string, unknown> = {}) => ({ stepKey, attempt: 1, status, toolCalls: 0, startedAt: at(1), finishedAt: status === 'RUNNING' ? null : at(9), ...over });
  const ev = (seq: number, kind: string, stepKey: string | null, message: string) => ({ seq, kind, stepKey, message, at: at(seq) });
  const flow = { ...evaluation('ANALYSING'), changeId: CHANGE };
  const box = (name: RegExp) => screen.getByRole('button', { name });

  it('shows a step as finished and the next ones as working as soon as their events arrive, although the status is still "analysing"', async () => {
    vi.useFakeTimers();
    routes[`GET /api/evaluations/${EVAL}`] = [
      { ...flow, steps: [step('start', 'DONE'), step('index', 'DONE'), step('agent.change_analyst', 'RUNNING')] },
      { ...flow, steps: [step('start', 'DONE'), step('index', 'DONE'), step('agent.change_analyst', 'DONE', { toolCalls: 11 }), step('agent.business_analyst', 'RUNNING'), step('agent.policy_analyst', 'RUNNING')] }];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'ANALYSING', final: false, events: [ev(1, 'STEP_STARTED', 'agent.change_analyst', 'agent.change_analyst started.')] }];
    routes[`GET /api/evaluations/${EVAL}/events?after=1`] = [{ status: 'ANALYSING', final: false, events: [ev(2, 'STEP_DONE', 'agent.change_analyst', 'agent.change_analyst done.'),
      ev(3, 'STEP_STARTED', 'agent.business_analyst', 'agent.business_analyst started.'), ev(4, 'STEP_STARTED', 'agent.policy_analyst', 'agent.policy_analyst started.')] }];
    routes[`GET /api/evaluations/${EVAL}/events?after=4`] = [{ status: 'ANALYSING', final: false, events: [] }];
    location.hash = `#/evaluations/${EVAL}`;
    await act(async () => { await ui().showEvaluation(EVAL); });
    expect(box(/^Understand change/).textContent).toContain('Working');
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    expect(box(/^Understand change/).textContent).toContain('Done');
    expect(box(/^Understand change/).textContent).toContain('11 lookups');
    expect(box(/^Business rules/).textContent).toContain('Working');
    expect(box(/^Company policies/).textContent).toContain('Working');
    expect(box(/^API promises/).textContent).toContain('Waiting');
    expect(screen.queryByRole('button', { name: /^Past incidents/ })).toBeNull();     // the Business Analyst does that job now
    // The count under the flow is the same recorded steps: three of the drawn steps are finished.
    expect(screen.getByText('Steps').nextElementSibling!.textContent).toMatch(/^3\s*\/\s*\d+/);
    // A quiet tick (no new event) asks for the log only.
    const gets = () => api.mock.calls.filter(([p]) => p === `/api/evaluations/${EVAL}`).length, before = gets();
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    expect(gets()).toBe(before);
  });

  it('reads the log before the steps on opening, so the boxes are never older than the log beside them', async () => {
    const order: string[] = [];
    api.mockImplementation(async path => {
      order.push(path);
      if (path === `/api/evaluations/${EVAL}`) return { ...flow, steps: [step('start', 'DONE')] };
      return { status: 'ANALYSING', final: false, events: [] };
    });
    location.hash = `#/evaluations/${EVAL}`;
    await act(async () => { await ui().showEvaluation(EVAL); });
    expect(order).toEqual([`/api/evaluations/${EVAL}/events?after=0`, `/api/evaluations/${EVAL}`]);
  });

  it('does not ask for the same events again while the last answer is still on its way, so no log line is listed twice', async () => {
    vi.useFakeTimers();
    let release: (v: unknown) => void = () => {};
    const eventCalls = () => api.mock.calls.filter(([p]) => String(p).includes('/events')).length;
    api.mockImplementation(async path => {
      if (path === `/api/evaluations/${EVAL}`) return { ...flow, steps: [step('start', 'RUNNING')] };
      if (eventCalls() === 1) return { status: 'ANALYSING', final: false, events: [ev(1, 'STEP_STARTED', 'start', 'start started.')] };     // opening the page
      return new Promise(resolve => { release = resolve; });                                                                                    // the first poll hangs
    });
    location.hash = `#/evaluations/${EVAL}`;
    await act(async () => { await ui().showEvaluation(EVAL); });
    const opened = eventCalls();
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 4); });
    expect(eventCalls()).toBe(opened + 1);
    await act(async () => { release({ status: 'ANALYSING', final: false, events: [ev(2, 'STEP_DONE', 'start', 'start done.')] }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    expect(document.querySelectorAll('.ev-feed li')).toHaveLength(2);
  });
});

describe('evaluation page: the activity log reads in plain words', () => {
  it('shows a step\'s start and finish as "Started." and "Finished." beside the step\'s name, and keeps the sentences the agents wrote', async () => {
    const feed = [
      { seq: 1, stepKey: 'agent.change_analyst', kind: 'STEP_STARTED', message: 'agent.change_analyst started.', at: '2026-12-06T10:00:01Z' },
      { seq: 2, stepKey: 'agent.change_analyst', kind: 'STEP_DONE', message: 'agent.change_analyst done.', at: '2026-12-06T10:00:30Z' },
      { seq: 3, stepKey: null, kind: 'SPECULATION_SAVED', message: 'Speculated ideas saved: 1 kept, 2 dropped, 0 not kept.', at: '2026-12-06T10:00:40Z' }];
    routes[`GET /api/evaluations/${EVAL}`] = [{ ...evaluation('ANALYSING'), changeId: CHANGE, steps: [] }];
    routes[`GET /api/evaluations/${EVAL}/events?after=0`] = [{ status: 'ANALYSING', final: false, events: feed }];
    location.hash = `#/evaluations/${EVAL}`;
    await act(async () => { await ui().showEvaluation(EVAL); });
    const lines = [...document.querySelectorAll('.ev-feed li')].map(li => li.textContent!.replace(/^\S+\s?[AP]M/, '').trim());
    expect(lines).toEqual(['Understand changeStarted.', 'Understand changeFinished.', 'EvaluationSpeculated ideas saved: 1 kept, 2 dropped, 0 not kept.']);
    expect(document.querySelector('.ev-feed')!.textContent).not.toMatch(/agent\.[a-z_]+ (started|done)/);
  });
});
