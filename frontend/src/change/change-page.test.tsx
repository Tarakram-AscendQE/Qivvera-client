import { screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeShell, fakeWorkspaceServices } from '../test-utils';
import { createWorkspaceUI, type WorkspaceUI } from '../workspace/workspace-module';

const shell = fakeShell();
const me = 'me@example.test';
const obligation = (id: string, reviewStatus: string, over: Record<string, unknown> = {}) => ({ id: id.padEnd(36, '0'), version: 1, statement: 'Statement ' + id, reviewStatus, authority: 'CANDIDATE', state: 'NOT_ASSESSED', criticality: 'HIGH', proposedBy: 'other@example.test', ...over });
const change = (over: Record<string, unknown> = {}) => ({
  id: 'chg-1', title: 'Approvals', applicationId: 'a1', isCurrentRevision: true, currentRevisionId: 'r1', sourceRevision: 'abc',
  revision: { id: 'r1', number: 1 }, revisions: [{ id: 'r1', number: 1, createdAt: '2026-11-01T10:00:00Z' }], obligations: [], ...over
});
const plan = { current: true, version: 1, snapshot: { profile: { title: 'p' }, target: { name: 't', sourceRevision: 's' }, mappings: [] } };

let ui: WorkspaceUI;
function show(state: Record<string, unknown>, roles: string[], resolutionEnabled = false) {
  const S = {
    session: { email: me, roles, reviewMode: 'independent' }, tab: 'obligations', runs: [], assuranceContext: null, assuranceError: null, sources: [], sourceError: null,
    workspace: { applications: [{ id: 'a1', name: 'VendorPay' }], changes: [], activity: [], capabilities: {} }, change: change(), ...state
  };
  ui = createWorkspaceUI({ ...fakeWorkspaceServices(), S: S as never, shell, can: role => roles.includes(role) });
  ui.showChange(resolutionEnabled);
}

beforeEach(() => { shell.mockClear(); });
afterEach(() => shell.reset());

describe('change page', () => {
  it("puts Pull requests in the change's header, pointing at its application's pull requests", () => {
    show({ workspace: { applications: [{ id: 'a1', name: 'VendorPay' }], changes: [], activity: [], capabilities: { obligationWorkflow: true } } }, ['AUTHOR']);
    const link = screen.getByRole('link', { name: 'Pull requests' });
    expect([link.getAttribute('href'), link.classList.contains('primary')]).toEqual(['#/applications/a1/pulls/for/chg-1', true]);
    expect(screen.queryByRole('button', { name: 'Run assurance' })).toBeNull();
    show({}, ['AUTHOR']);
    expect(screen.queryByRole('link', { name: 'Pull requests' })).toBeNull();
  });

  it('does not let a contributor decide on their own requirement in independent review', () => {
    show({ obligationsOpen: true, change: change({ obligations: [obligation('mine', 'IN_REVIEW', { proposedBy: me }), obligation('theirs', 'IN_REVIEW')] }) }, ['AUTHOR', 'POLICY_AUTHORITY']);
    const mine = document.querySelector<HTMLElement>(`[data-obligation-id="${'mine'.padEnd(36, '0')}"]`)!;
    const theirs = document.querySelector<HTMLElement>(`[data-obligation-id="${'theirs'.padEnd(36, '0')}"]`)!;
    expect(within(mine).queryByRole('button', { name: 'Record decision' })).toBeNull();
    expect(within(mine).getByText('Needs a different authorized reviewer.')).toBeTruthy();
    expect(within(mine).getByRole('button', { name: 'Withdraw request' })).toBeTruthy();
    expect(within(theirs).getByRole('button', { name: 'Record decision' }).dataset['action']).toBe('review-decision');
  });

  it('labels same-person decisions in founder-review mode instead of hiding them', () => {
    show({ obligationsOpen: true, session: { email: me, roles: ['POLICY_AUTHORITY'], reviewMode: 'founder-review' }, change: change({ obligations: [obligation('mine', 'IN_REVIEW', { proposedBy: me })] }) }, ['POLICY_AUTHORITY']);
    expect(screen.getByText('Same-person decisions are permitted and labelled. They do not establish independent approval.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Record decision' })).toBeTruthy();
  });

  it('does not offer a review request for an imported draft and tells the author how to claim it', () => {
    show({ obligationsOpen: true, change: change({ obligations: [obligation('old', 'DRAFT', { imported: true, proposedBy: 'legacy-import' }), obligation('new', 'DRAFT', { proposedBy: me })] }) }, ['AUTHOR']);
    const imported = document.querySelector<HTMLElement>(`[data-obligation-id="${'old'.padEnd(36, '0')}"]`)!;
    const normal = document.querySelector<HTMLElement>(`[data-obligation-id="${'new'.padEnd(36, '0')}"]`)!;
    expect(within(imported).queryByRole('button', { name: 'Request review' })).toBeNull();
    expect(within(imported).getByRole('button', { name: 'Edit draft' }).dataset['action']).toBe('edit-obligation');
    expect(within(imported).getByText('No author yet')).toBeTruthy();
    expect(within(imported).getByText(/Click Edit draft, check the wording, fill in Source reference and Source version, then click Save new draft\. After that you can request review\./)).toBeTruthy();
    expect(within(normal).getByRole('button', { name: 'Request review' }).dataset['action']).toBe('review-submit');
  });

  it('explains an imported draft to someone who cannot edit it without giving edit steps', () => {
    show({ obligationsOpen: true, change: change({ obligations: [obligation('old', 'DRAFT', { imported: true, proposedBy: 'legacy-import' })] }) }, ['VIEWER']);
    expect(screen.getByText('No author yet')).toBeTruthy();
    expect(screen.getByText(/An author must check and save it before it can be reviewed\./)).toBeTruthy();
    expect(screen.queryByText(/Click Edit draft/)).toBeNull();
  });

  it('keeps an earlier revision read-only and points to the current one', () => {
    show({ obligationsOpen: true, change: change({ isCurrentRevision: false, obligations: [obligation('a', 'DRAFT')] }) }, ['AUTHOR']);
    expect(screen.getByText('Historical revision · read-only')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open current revision →' }).getAttribute('href')).toBe('#/changes/chg-1');
    expect((screen.getByRole('button', { name: '+ Add obligation' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('heading', { name: 'Statement a' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit draft' })).toBeNull();
  });

  it('never claims readiness while an assessment is unfinished, and blocks a second run', () => {
    show({ tab: 'assurance', change: change({ obligations: [obligation('a', 'ACCEPTED')] }), assuranceContext: { isCurrent: true, targets: [{}], scope: { obligations: [] }, profile: { exclusions: [] }, plan }, runs: [{ id: 'run-1', status: 'RUNNING', applicability: 'CURRENT', queuedAt: '2026-11-01T10:00:00Z' }] }, ['AUTHOR']);
    // The step bar says the check is running and claims no result.
    const steps = [...document.querySelectorAll('.flow-step')].map(step => step.querySelector('.flow-sub')!.textContent);
    expect(steps.slice(2, 4)).toEqual(['Check running', 'No result yet']);
    const run = screen.getByRole('button', { name: 'Assessment in progress' }) as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Cancel acceptance' }).dataset['action']).toBe('cancel-assessment');
  });

  it('explains a missing assurance setup rather than showing an empty plan', () => {
    show({ tab: 'assurance', assuranceError: 'Assurance could not be read.' }, ['VIEWER']);
    expect(screen.getByRole('heading', { name: 'Assurance setup is not available' })).toBeTruthy();
    expect(screen.getByText('Assurance could not be read.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reload assessment details' }).dataset['action']).toBe('refresh-assurance');
  });

  it('shows requirement text only as text and renders the resolution tab when the workflow is on', () => {
    show({ obligationsOpen: true, change: change({ obligations: [obligation('a', 'DRAFT', { statement: '<img src=x onerror=alert(1)>' })] }) }, ['VIEWER']);
    expect(screen.getByRole('heading', { name: '<img src=x onerror=alert(1)>' })).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
    shell.reset();
    show({ tab: 'resolutions', resolutions: { items: [], total: 0, offset: 0, limit: 50, hasMore: false } }, ['VIEWER'], true);
    expect(screen.getByRole('heading', { name: 'Findings to resolve' })).toBeTruthy();
  });
});

describe('change steps', () => {
  const states = () => [...document.querySelectorAll('.flow-step')].map(step => [step.querySelector('button')!.textContent, step.className.split(' ')[1], step.querySelector('.flow-sub')!.textContent]);

  it('shows the workflow as steps named for their section, with the first unfinished one current', () => {
    show({ change: change({ obligations: [obligation('a', 'ACCEPTED'), obligation('b', 'IN_REVIEW')] }) }, ['POLICY_AUTHORITY']);
    expect(states()).toEqual([['Describe', 'flow-done', 'Done'], ['2Requirements', 'flow-now', '1 in review'], ['3Plan & check', 'flow-todo', 'Plan needed'], ['4Result', 'flow-todo', 'No result yet']]);
    const requirements = screen.getByRole('button', { name: 'Requirements' });
    expect([requirements.dataset['action'], requirements.dataset['tab'], requirements.getAttribute('aria-current')]).toEqual(['tab', 'obligations', 'step']);
    expect(screen.getByRole('button', { name: 'Plan & check' }).dataset['tab']).toBe('assurance');
    expect(within(screen.getByRole('navigation', { name: 'Records' })).getAllByRole('button').map(b => b.dataset['tab'])).toEqual(['revisions', 'history']);
  });

  it('keeps a failed result red, never marks it done, and shows the route to Ready', () => {
    const failed = { id: 'run-1', status: 'COMPLETED', applicability: 'CURRENT', disposition: 'NOT_READY', evidenceIntegrity: 'DIGEST_MATCH', queuedAt: '2026-11-01T10:00:00Z' };
    show({ tab: 'evidence', change: change({ obligations: [obligation('a', 'ACCEPTED')] }), runs: [failed], workspace: { applications: [{ id: 'a1', name: 'VendorPay' }], changes: [], activity: [], capabilities: { resolutionWorkflow: true } } }, ['AUTHOR'], true);
    expect(states().find(([name]) => String(name).endsWith('Result'))).toEqual(['Result', 'flow-bad', 'Not ready']);
    expect(states().find(([name]) => String(name).endsWith('Resolutions'))).toEqual(['5Resolutions', 'flow-todo', 'Track the fix here']);
    const path = screen.getByRole('heading', { name: 'How to get to Ready' }).closest('aside')!;
    expect(within(path).getByText('Track the fix')).toBeTruthy();
    expect(within(path).getByText(/A later pass on the same commit does not hide it/)).toBeTruthy();
  });

  it('marks Ready only from a current completed READY assessment', () => {
    const stale = { id: 'run-1', status: 'COMPLETED', applicability: 'STALE_INPUTS', disposition: 'READY', queuedAt: '2026-11-01T10:00:00Z' };
    show({ change: change({ obligations: [obligation('a', 'ACCEPTED')] }), runs: [stale] }, ['VIEWER']);
    expect(states()[3]).toEqual(['4Result', 'flow-todo', 'No result yet']);
    expect(screen.queryByRole('heading', { name: 'How to get to Ready' })).toBeNull();
  });
});

describe('Run assurance for an application connected to GitHub (PR assurance)', () => {
  const connected = { applications: [{ id: 'a1', name: 'VendorPay', github: { app: { repository: 'prcheck-live/vendorpay-app' } } }], changes: [], activity: [], capabilities: { prAssurance: true } };
  const run = () => screen.getByRole('button', { name: 'Run assurance' }) as HTMLButtonElement;

  it('stays off while any requirement is a draft, sent back or awaiting review, and says why', () => {
    for (const status of ['DRAFT', 'IN_REVIEW', 'CLARIFICATION_REQUIRED']) {
      show({ workspace: connected, change: change({ obligations: [obligation('a', 'ACCEPTED'), obligation('b', status)] }) }, ['AUTHOR']);
      expect(run().disabled).toBe(true);
      expect(run().title).toMatch(/1 requirement is not reviewed yet/);
    }
    show({ workspace: connected, change: change({ obligations: [obligation('r', 'REJECTED')] }) }, ['AUTHOR']);
    expect([run().disabled, run().title]).toEqual([true, 'Accept at least one requirement first.']);
  });

  it('turns on once requirements are accepted (rejected ones do not block) and points at PR assurance for this application', () => {
    show({ workspace: connected, change: change({ sourceRevision: 'af51c26b0b9f', revision: { id: 'r1', number: 1, sourceRevision: 'af51c26b0b9f' }, obligations: [obligation('a', 'ACCEPTED'), obligation('r', 'REJECTED')] }) }, ['AUTHOR']);
    expect(run().disabled).toBe(false);
    expect([run().dataset['action'], run().dataset['app'], run().dataset['revision']]).toEqual(['run-pr-assurance', 'a1', 'af51c26b0b9f']);
  });

  it('a Viewer, or an earlier revision, cannot run it', () => {
    show({ workspace: connected, change: change({ obligations: [obligation('a', 'ACCEPTED')] }) }, ['VIEWER']);
    expect(run().disabled).toBe(true);
    show({ workspace: connected, change: change({ isCurrentRevision: false, obligations: [obligation('a', 'ACCEPTED')] }) }, ['AUTHOR']);
    expect(run().disabled).toBe(true);
  });

  it('an application that is not connected keeps the plan-based assessment', () => {
    show({ workspace: { ...connected, applications: [{ id: 'a1', name: 'VendorPay', github: null }] }, change: change({ obligations: [obligation('a', 'ACCEPTED')] }) }, ['AUTHOR']);
    expect(run().dataset['action']).toBe('run-assurance');
  });
});

describe('Pull requests inline on the change page (PR assurance)', () => {
  const prWorkspace = { applications: [{ id: 'a1', name: 'VendorPay', github: { app: { repository: 'prcheck-live/vendorpay-app' } } }], changes: [], activity: [], capabilities: { prAssurance: true, obligationWorkflow: true } };
  const entry = (number: number, headSha: string, title: string) => ({ number, latestRun: null, result: null,
    pull: { title, headRef: `feature/VP-184-${number}`, headSha, importedAt: '2026-12-11T10:28:00Z', importedBy: 'author@example.test', url: `https://github.com/prcheck-live/vendorpay-app/pull/${number}` } });
  const scenario = { repository: 'prcheck-live/vendorpay-app', connection: { app: {} }, credentialsReady: true, canEvaluate: true,
    pulls: [entry(6, 'af51c26b0b9f'.padEnd(40, '0'), 'bank-change request'), entry(7, 'ae50debcd01b'.padEnd(40, '1'), 'no self-approval')] };
  const pulls = (over: Record<string, unknown> = {}) => ({ scenario, loading: false, error: null, importing: null, errors: {}, ...over });

  it('in the dynamic flow, offers neither Run assurance nor a Pull requests button: the list opens by itself and the hero holds the pull request', () => {
    for (const tab of ['pulls', 'obligations']) {
      show({ workspace: prWorkspace, tab, pulls: pulls(), change: change({ obligations: [obligation('a', 'ACCEPTED')] }) }, ['AUTHOR']);
      expect(screen.queryByRole('button', { name: 'Pull requests' })).toBeNull();
      expect(screen.queryByRole('link', { name: 'Pull requests' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Run assurance' })).toBeNull();
    }
  });

  it('keeps Run assurance and the secondary Pull requests button when the obligation workflow is off', () => {
    show({ workspace: { ...prWorkspace, capabilities: { prAssurance: true } }, tab: 'pulls', pulls: pulls(), change: change({ obligations: [obligation('a', 'ACCEPTED')] }) }, ['AUTHOR']);
    expect(screen.getByRole('button', { name: 'Run assurance' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Pull requests' }).classList.contains('primary')).toBe(false);
  });

  it('makes Pull requests a button that opens the section on this page in the older flow, not a link to another page', () => {
    show({ workspace: { ...prWorkspace, capabilities: { prAssurance: true } }, tab: 'pulls', pulls: pulls() }, ['AUTHOR']);
    const button = screen.getByRole('button', { name: 'Pull requests' });
    expect([button.dataset['action'], button.getAttribute('aria-pressed'), button.getAttribute('href')]).toEqual(['show-pulls', 'true', null]);
    expect(screen.queryByRole('link', { name: 'Pull requests' })).toBeNull();
  });

  it("without the registration flow, shows each imported pull request as a card and marks the revision's own commit", () => {
    show({ workspace: { ...prWorkspace, capabilities: { prAssurance: true } }, tab: 'pulls', pulls: pulls(), change: change({ sourceRevision: 'ae50debcd01b', revision: { id: 'r1', number: 4, sourceRevision: 'ae50debcd01b' } }) }, ['AUTHOR']);
    const cards = [...document.querySelectorAll<HTMLElement>('.change-pulls .pr-card')];
    expect(cards.map(card => card.dataset['pull'])).toEqual(['6', '7']);
    const seven = cards[1]!;
    expect(within(seven).getByText('no self-approval')).toBeTruthy();
    expect(within(seven).getByText('feature/VP-184-7')).toBeTruthy();
    expect(within(seven).getByText('ae50deb')).toBeTruthy();
    expect(within(seven).getByText("This revision's commit")).toBeTruthy();
    expect(within(cards[0]!).queryByText("This revision's commit")).toBeNull();
    expect(within(seven).getByRole('link', { name: 'Open on GitHub' }).getAttribute('href')).toBe('https://github.com/prcheck-live/vendorpay-app/pull/7');
    const reimport = within(seven).getByRole('button', { name: 'Re-import from GitHub' });
    expect([reimport.dataset['action'], reimport.dataset['number']]).toEqual(['change-import-pull', '7']);
    // The obligations list is not drawn while the pull requests are shown.
    expect(screen.queryByRole('heading', { name: 'Obligations' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Evaluate a pull request' })).toBeNull();
  });

  it("with the registration flow, lists the registered repository's open pull requests and marks the revision's own commit", () => {
    const registered = { repository: 'prcheck-live/vendorpay-app', llmModel: 'model-x', myRoles: ['AUTHOR'], changes: [],
      pulls: [{ number: 6, title: 'bank-change request', author: 'dev-a', headRef: 'feature/VP-184-6', headSha: 'af51c26b0b9f'.padEnd(40, '0'), status: 'NEEDS_EVALUATION', evaluationId: null },
        { number: 7, title: 'no self-approval', author: 'dev-b', headRef: 'feature/VP-184-7', headSha: 'ae50debcd01b'.padEnd(40, '1'), status: 'NEEDS_EVALUATION', evaluationId: null }] };
    show({ workspace: prWorkspace, tab: 'pulls', pulls: pulls({ scenario: null, dynamic: registered }), change: change({ sourceRevision: 'ae50debcd01b', revision: { id: 'r1', number: 4, sourceRevision: 'ae50debcd01b' } }) }, ['AUTHOR']);
    // The change's own pull request (its head is this revision's commit) comes first; no other one can be selected.
    const cards = [...document.querySelectorAll<HTMLElement>('.pick-list [data-pull]')];
    expect(cards.map(card => card.dataset['pull'])).toEqual(['7', '6']);
    expect(within(cards[0]!).getByText('no self-approval')).toBeTruthy();
    expect(within(cards[0]!).getByText('feature/VP-184-7')).toBeTruthy();
    expect(within(cards[0]!).getByText('ae50deb')).toBeTruthy();
    expect(within(cards[0]!).getByText("This revision's commit")).toBeTruthy();
    expect(within(cards[1]!).queryByText("This revision's commit")).toBeNull();
    expect(within(cards[0]!).getByRole('link', { name: 'Open pull request #7' }).getAttribute('href')).toBe('#/changes/chg-1/pulls/7');
    expect(within(cards[1]!).queryByRole('button', { name: /Select/ })).toBeNull();
    expect(screen.getByText(/This change already uses pull request #7/)).toBeTruthy();
    // Nothing from the old import flow: no connect prompt, no import or re-import buttons.
    expect(screen.queryByText('This application is not connected to GitHub.')).toBeNull();
    expect(screen.queryByRole('button', { name: /import/i })).toBeNull();
    // Choosing happens here, not on a separate page with a change chooser.
    expect(screen.queryByRole('link', { name: 'Evaluate a pull request' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Obligations' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show requirements' })).toBeNull();
  });

  it('keeps Open on the PR assurance page when the obligation workflow is off', () => {
    show({ workspace: { ...prWorkspace, capabilities: { prAssurance: true } }, tab: 'pulls', pulls: pulls() }, ['AUTHOR']);
    const seven = document.querySelector<HTMLElement>('.change-pulls [data-pull="7"]')!;
    expect(within(seven).getByRole('link', { name: 'Open' }).getAttribute('href')).toBe('#/pr-assurance/apps/a1/pulls/7');
    expect(within(seven).getByText('Not evaluated')).toBeTruthy();
  });

  it("shows each card's dynamic-flow status for this change", () => {
    const dynamic = { repository: 'prcheck-live/vendorpay-app', llmModel: 'model-x', myRoles: ['AUTHOR'], changes: [],
      pulls: [{ number: 6, title: 't', author: 'a', headRef: 'r', headSha: 'a'.repeat(40), status: 'AWAITING_REVIEW', evaluationId: 'e1', changeId: 'chg-1' },
        { number: 7, title: 't', author: 'a', headRef: 'r', headSha: 'b'.repeat(40), status: 'OBLIGATIONS_FROZEN', evaluationId: 'e2', changeId: 'other' }] };
    show({ workspace: prWorkspace, tab: 'pulls', pulls: pulls({ dynamic }) }, ['AUTHOR']);
    const card = (n: number) => document.querySelector<HTMLElement>(`.pick-list [data-pull="${n}"]`)!;
    expect(within(card(6)).getByText('Awaiting review')).toBeTruthy();
    // Frozen for another change is not progress for this one: it is in use, not selectable, and its record is a View away.
    expect(within(card(7)).getByText('Used by another change')).toBeTruthy();
    expect(within(card(7)).queryByText('Obligations frozen')).toBeNull();
    expect(within(card(7)).queryByRole('link', { name: /Select|Open pull request/ })).toBeNull();
    expect(within(card(7)).getByRole('link', { name: 'View the evaluation of pull request #7' }).getAttribute('href')).toBe('#/evaluations/e2');
    // An evaluation for this change opens directly; a pull request that still needs one opens its PR page to start it.
    expect(within(card(6)).getByRole('link', { name: 'Open evaluation of pull request #6' }).getAttribute('href')).toBe('#/evaluations/e1');
    for (const status of ['NEEDS_EVALUATION', 'EVALUATION_FAILED', 'NEW_COMMITS']) {
      show({ workspace: prWorkspace, tab: 'pulls', pulls: pulls({ dynamic: { ...dynamic, pulls: [{ ...dynamic.pulls[0]!, status }] } }) }, ['AUTHOR']);
      expect(within(card(6)).getByRole('link', { name: 'Open pull request #6' }).getAttribute('href')).toBe('#/changes/chg-1/pulls/6');
    }
    show({ workspace: prWorkspace, tab: 'pulls', pulls: pulls({ dynamic: { ...dynamic, pulls: [] } }) }, ['AUTHOR']);
    expect(screen.getByRole('heading', { name: 'No open pull requests' })).toBeTruthy();
    show({ workspace: prWorkspace, tab: 'pulls', pulls: pulls({ dynamicError: 'GitHub is not reachable.' }) }, ['AUTHOR']);
    expect(screen.getByText('GitHub is not reachable.')).toBeTruthy();
  });

  it('opens as a chooser when the change has no pull request: free ones first with Select, ones in use after, not selectable', () => {
    const OTHER = 'chg-2';
    const dynamic = { repository: 'prcheck-live/vendorpay-app', llmModel: 'model-x', myRoles: ['AUTHOR'], changes: [{ id: OTHER, title: 'Payment holds' }],
      pulls: [{ number: 6, title: 'bank-change request', author: 'a', headRef: 'feature/6', headSha: '6'.repeat(40), status: 'AWAITING_REVIEW', evaluationId: 'e6', changeId: OTHER },
        { number: 7, title: 'no self-approval', author: 'a', headRef: 'feature/7', headSha: '7'.repeat(40), status: 'NEEDS_EVALUATION', evaluationId: null },
        { number: 8, title: 'holds', author: 'a', headRef: 'feature/8', headSha: '8'.repeat(40), status: 'EVALUATION_FAILED', evaluationId: 'e8', changeId: OTHER }] };
    const unbound = change({ sourceRevision: null, revision: { id: 'r1', number: 1 } });
    show({ workspace: prWorkspace, tab: 'pulls', change: unbound, pulls: pulls({ scenario: null, dynamic }) }, ['AUTHOR']);
    expect(screen.getByRole('heading', { name: 'Choose the pull request for this change' })).toBeTruthy();
    const rows = [...document.querySelectorAll<HTMLElement>('.pick-list [data-pull]')];
    // An evaluation that failed for another change leaves its pull request free.
    expect(rows.map(row => row.dataset['pull'])).toEqual(['7', '8', '6']);
    // Select keeps this page (select-pull.test.tsx covers what the hero then shows).
    for (const number of [7, 8]) {
      const select = screen.getByRole('button', { name: `Select pull request #${number}` });
      expect([select.dataset['action'], select.dataset['number'], select.getAttribute('aria-pressed')]).toEqual(['select-pull', String(number), 'false']);
    }
    const six = rows[2]!;
    expect(within(six).queryByRole('button', { name: /Select/ })).toBeNull();
    expect(six.textContent).toContain('Payment holds');
    expect(within(six).getByRole('link', { name: 'View the evaluation of pull request #6' }).getAttribute('href')).toBe('#/evaluations/e6');
    expect(screen.getByText('2 available · 1 used by another change')).toBeTruthy();
    // The hero above points down to the list instead of to another page.
    const hero = document.querySelector<HTMLElement>('.cp-hero')!;
    expect(within(hero).queryByRole('link', { name: 'Choose a pull request' })).toBeNull();
    expect(within(hero).queryByRole('button', { name: 'Choose a pull request' })).toBeNull();
    expect(hero.textContent).toContain('Choose it from the open pull requests below.');
  });

  it("a Viewer sees the list but no Select; elsewhere on the page the hero's Choose opens the Pull requests view", () => {
    const dynamic = { repository: 'o/r', llmModel: null, myRoles: ['VIEWER'], changes: [],
      pulls: [{ number: 7, title: 't', author: 'a', headRef: 'r', headSha: '7'.repeat(40), status: 'NEEDS_EVALUATION', evaluationId: null }] };
    const unbound = change({ sourceRevision: null, revision: { id: 'r1', number: 1 } });
    show({ workspace: prWorkspace, tab: 'pulls', change: unbound, pulls: pulls({ scenario: null, dynamic }) }, []);
    expect(screen.queryByRole('button', { name: 'Select pull request #7' })).toBeNull();
    expect(screen.getByText(/Only an Author of this application can choose/)).toBeTruthy();
    show({ workspace: prWorkspace, tab: 'obligations', change: unbound, pulls: pulls({ scenario: null, dynamic: { ...dynamic, myRoles: ['AUTHOR'] } }) }, ['AUTHOR']);
    const choose = within(document.querySelector<HTMLElement>('.cp-hero')!).getByRole('button', { name: 'Choose a pull request' });
    expect(choose.dataset['action']).toBe('show-pulls');
  });

  it('says when the list is loading or failed, and never asks for the old GitHub connection in the registration flow', () => {
    show({ workspace: prWorkspace, tab: 'pulls', pulls: pulls({ scenario: null, loading: true }) }, ['AUTHOR']);
    expect(screen.getByText('Loading pull requests…')).toBeTruthy();
    show({ workspace: prWorkspace, tab: 'pulls', pulls: pulls({ scenario: null, dynamicError: 'GitHub refused the token.' }) }, ['AUTHOR']);
    expect(screen.getByText('GitHub refused the token.')).toBeTruthy();
    show({ workspace: prWorkspace, tab: 'pulls', pulls: pulls({ scenario: { ...scenario, connection: null } }) }, ['AUTHOR']);
    expect(screen.queryByText('This application is not connected to GitHub.')).toBeNull();
  });

  it('without the registration flow, an application with no PR-assurance connection is asked to connect', () => {
    const legacy = { ...prWorkspace, capabilities: { prAssurance: true } };
    show({ workspace: legacy, tab: 'pulls', pulls: pulls({ error: 'GitHub refused the token.' }) }, ['AUTHOR']);
    expect(screen.getByText('GitHub refused the token.')).toBeTruthy();
    show({ workspace: legacy, tab: 'pulls', pulls: pulls({ scenario: { ...scenario, connection: null } }) }, ['AUTHOR']);
    expect(screen.getByText('This application is not connected to GitHub.')).toBeTruthy();
    show({ workspace: legacy, tab: 'pulls', pulls: pulls({ scenario: { ...scenario, pulls: [] } }) }, ['AUTHOR']);
    expect(screen.getByRole('heading', { name: 'No pull requests imported yet' })).toBeTruthy();
  });

  it('waits for generated requirements, and puts Acceptance and Review boundary at the foot of every section', () => {
    show({ workspace: prWorkspace, tab: 'obligations', pulls: pulls() }, ['AUTHOR']);
    // Not evaluated yet: the requirements section is not drawn (change/requirements-gate.test.tsx).
    expect(screen.queryByRole('heading', { name: 'Obligations' })).toBeNull();
    expect(document.querySelector('.change-pulls')).toBeNull();
    for (const tab of ['pulls', 'obligations', 'history']) {
      show({ workspace: prWorkspace, tab, pulls: pulls() }, ['AUTHOR']);
      const notes = document.querySelector('.change-notes')!;
      expect(within(notes as HTMLElement).getByRole('heading', { name: 'Acceptance is not verification.' })).toBeTruthy();
      expect(notes.textContent).toContain('Review boundary');
      expect(notes.parentElement!.lastElementChild).toBe(notes);
    }
  });
});

describe('change page: pull request first, no New revision', () => {
  const workspace = { applications: [{ id: 'a1', name: 'VendorPay' }], changes: [], activity: [], capabilities: { prAssurance: true, obligationWorkflow: true } };
  const row = (number: number, over: Record<string, unknown> = {}) => ({ number, title: `PR ${number}`, author: 'dev-a', headRef: `feature/${number}`, headSha: String(number).repeat(40).slice(0, 40), status: 'NEEDS_EVALUATION', evaluationId: null, ...over });
  const pulls = (rows: unknown[]) => ({ scenario: null, dynamic: { repository: 'o/r', llmModel: null, myRoles: ['AUTHOR'], changes: [], pulls: rows }, loading: false, error: null, importing: null, errors: {} });

  it('offers no New revision button, in the header or on the Revisions tab', () => {
    show({ workspace, tab: 'revisions', pulls: pulls([]) }, ['AUTHOR']);
    expect(screen.queryByRole('button', { name: /new revision/i })).toBeNull();
    expect(document.querySelector('[data-action="new-revision"]')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Change revisions' })).toBeTruthy();
  });

  it('puts the change’s own pull request first, with where it stands and a way in', () => {
    show({ workspace, tab: 'obligations', pulls: pulls([row(6, { status: 'AWAITING_REVIEW', evaluationId: 'ev1', changeId: 'chg-1' }), row(7)]) }, ['AUTHOR']);
    const hero = document.querySelector<HTMLElement>('.cp-hero')!;
    const cards = [...hero.querySelectorAll<HTMLElement>('.cp-pr')];
    expect(cards.map(card => card.dataset['pull'])).toEqual(['6']);
    expect(within(cards[0]!).getByText('Awaiting review')).toBeTruthy();
    expect(within(cards[0]!).getByRole('link', { name: 'Open evaluation' }).getAttribute('href')).toBe('#/evaluations/ev1');
    expect([...cards[0]!.querySelectorAll('.cp-stop')].map(stop => stop.className)).toEqual(['cp-stop cp-done', 'cp-stop cp-now', 'cp-stop cp-todo']);
    expect(hero.compareDocumentPosition(screen.getByRole('heading', { name: /^Obligations$/ })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Open evaluation sits on the title's own row, at its end.
    const title = within(cards[0]!).getByRole('heading', { name: 'PR 6' }), open = within(cards[0]!).getByRole('link', { name: 'Open evaluation' });
    expect([title.parentElement === cards[0], title.parentElement!.contains(open)]).toEqual([false, true]);
    expect(title.compareDocumentPosition(open) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('links each step it has reached: the evaluation, its review and the frozen set', () => {
    const steps = (number: number) => within(within(document.querySelector<HTMLElement>(`.cp-pr[data-pull="${number}"]`)!).getByRole('list', { name: 'Pull request progress' }));
    const hrefs = (number: number) => ['Evaluate', 'Review obligations', 'Frozen'].map(name => steps(number).queryByRole('link', { name: new RegExp(`^${name}\\b`) })?.getAttribute('href') ?? null);
    show({ workspace, tab: 'obligations', pulls: pulls([row(6, { status: 'AWAITING_REVIEW', evaluationId: 'ev1', changeId: 'chg-1' })]) }, ['AUTHOR']);
    expect(hrefs(6)).toEqual(['#/evaluations/ev1', '#/evaluations/ev1/review', null]);
    show({ workspace, tab: 'obligations', pulls: pulls([row(6, { status: 'OBLIGATIONS_FROZEN', evaluationId: 'ev1', changeId: 'chg-1', frozenSetId: 'fs1' })]) }, ['AUTHOR']);
    expect(hrefs(6)).toEqual(['#/evaluations/ev1', '#/evaluations/ev1/review', '#/frozen-sets/fs1']);
    // Frozen, but the set's id was not given: nothing to link to, so no link.
    show({ workspace, tab: 'obligations', pulls: pulls([row(6, { status: 'OBLIGATIONS_FROZEN', evaluationId: 'ev1', changeId: 'chg-1' })]) }, ['AUTHOR']);
    expect(hrefs(6)).toEqual(['#/evaluations/ev1', '#/evaluations/ev1/review', null]);
    show({ workspace, tab: 'obligations', pulls: pulls([row(6, { status: 'IN_PROGRESS', evaluationId: 'ev1', changeId: 'chg-1' })]) }, ['AUTHOR']);
    expect(hrefs(6)).toEqual(['#/evaluations/ev1', null, null]);
    expect(steps(6).getByText(/^Review obligations/).closest('a')).toBeNull();
  });

  it('shows how many generated requirements are reviewed, and leaves the tally out when it could not be read', () => {
    const rows = [row(6, { status: 'AWAITING_REVIEW', evaluationId: 'ev1', changeId: 'chg-1' })];
    const withReviews = { ...pulls(rows), reviews: { ev1: { ACCEPTED: 1, REJECTED: 1, IN_REVIEW: 2, CLARIFICATION_REQUIRED: 0, DRAFT: 0 } } };
    show({ workspace, tab: 'obligations', pulls: withReviews }, ['AUTHOR']);
    const tally = document.querySelector<HTMLElement>('.cp-tally')!;
    expect(tally.textContent).toContain('2 of 4 generated requirements reviewed · 2 still to decide');
    expect(within(tally).getByText('2 awaiting a decision')).toBeTruthy();
    expect(tally.querySelectorAll('.cp-seg')).toHaveLength(4);
    // The tally is counts only; the review is reached from the progress steps and from Open evaluation.
    expect(within(tally).queryByRole('link')).toBeNull();
    expect(within(document.querySelector<HTMLElement>('.cp-pr')!).getByRole('link', { name: 'Open evaluation' }).getAttribute('href')).toBe('#/evaluations/ev1');
    show({ workspace, tab: 'obligations', pulls: pulls(rows) }, ['AUTHOR']);
    expect(document.querySelector('.cp-tally')).toBeNull();
  });

  it('asks for a pull request to be chosen when none belongs to this change, and says when there are none', () => {
    show({ workspace, tab: 'obligations', pulls: pulls([row(7)]) }, ['AUTHOR']);
    expect(screen.getByText('No pull request is tied to this change yet.')).toBeTruthy();
    // It opens the change page's own Pull requests view, where the choice is made.
    expect(screen.getByRole('button', { name: 'Choose a pull request' }).dataset['action']).toBe('show-pulls');
    show({ workspace, tab: 'obligations', pulls: pulls([]) }, ['AUTHOR']);
    expect(screen.getByText('No open pull requests.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Choose a pull request' })).toBeNull();
  });

  it('keeps the founder-review disclosure as a note and leaves the hero off when the workflow is off', () => {
    show({ session: { email: me, roles: ['AUTHOR'], reviewMode: 'founder-review' }, workspace: { ...workspace, capabilities: { prAssurance: true } } }, ['AUTHOR']);
    expect(screen.getByRole('note').textContent).toContain('Founder-review mode');
    expect(document.querySelector('.cp-hero')).toBeNull();
  });
});

describe('change page: Back returns to where the change was opened from', () => {
  const back = (to: string) => screen.getByRole('link', { name: `Back to ${to}` });
  it('reads "Back" whatever it returns to, and names the destination for screen readers and on hover', () => {
    show({ changeOrigin: '#/applications/a1' }, ['AUTHOR']);
    expect([back('VendorPay').textContent, back('VendorPay').getAttribute('href'), back('VendorPay').getAttribute('title')])
      .toEqual(['← Back', '#/applications/a1', 'Back to VendorPay']);
    show({ changeOrigin: '#/overview' }, ['AUTHOR']);
    expect([back('Workspace').textContent, back('Workspace').getAttribute('href')]).toEqual(['← Back', '#/overview']);
    show({ changeOrigin: '#/activity' }, ['AUTHOR']);
    expect(back('Activity').getAttribute('href')).toBe('#/activity');
    show({ changeOrigin: '#/changes' }, ['AUTHOR']);
    expect([back('Changes').textContent, back('Changes').getAttribute('href')]).toEqual(['← Back', '#/changes']);
    show({}, ['AUTHOR']);
    expect(back('Changes').getAttribute('href')).toBe('#/changes');
  });

  it("ignores an application page that is not this change's own application", () => {
    show({ changeOrigin: '#/applications/other-app' }, ['AUTHOR']);
    expect([back('Changes').textContent, back('Changes').getAttribute('href')]).toEqual(['← Back', '#/changes']);
  });
});

describe('change page: no summary cards, requirements as an accordion', () => {
  const two = () => change({ obligations: [obligation('a', 'DRAFT'), obligation('b', 'IN_REVIEW')] });

  it('shows neither the assessment card nor What to do next under the steps', () => {
    show({ change: two() }, ['AUTHOR']);
    expect(screen.queryByRole('heading', { name: 'What to do next' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Not assessed' })).toBeNull();
    expect(screen.queryByRole('region', { name: /assessment/i })).toBeNull();
    // The step bar still carries where the change stands.
    expect(screen.getByRole('navigation', { name: 'Change steps' })).toBeTruthy();
  });

  it('still says so when the assessment details could not be read, with a way to reload them', () => {
    show({ assuranceError: 'Assurance could not be read.' }, ['VIEWER']);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Assessment information unavailable');
    expect(within(alert).getByRole('button', { name: 'Reload assessment details' }).dataset['action']).toBe('refresh-assurance');
  });

  it('keeps the requirements closed by default, with their counts and actions still in view', () => {
    show({ change: two() }, ['AUTHOR']);
    const toggle = screen.getByRole('button', { name: 'Obligations' });
    expect([toggle.getAttribute('aria-expanded'), toggle.dataset['action']]).toEqual(['false', 'toggle-obligations']);
    expect(screen.getByRole('heading', { name: 'Obligations' })).toBeTruthy();
    expect(screen.getByText('0 accepted · 1 awaiting review · 2 total')).toBeTruthy();
    expect(screen.getByRole('button', { name: '+ Add obligation' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Statement a' })).toBeNull();
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)!.hidden).toBe(true);
  });

  it('shows every requirement once opened, and stays open across redraws until closed', () => {
    show({ change: two(), obligationsOpen: true }, ['AUTHOR']);
    const toggle = screen.getByRole('button', { name: 'Obligations' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Statement a' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Statement b' })).toBeTruthy();
    ui.showChange(false);
    expect(screen.getByRole('heading', { name: 'Statement a' })).toBeTruthy();
  });

  it('has nothing to open when there are no requirements yet', () => {
    show({}, ['AUTHOR']);
    expect(screen.queryByRole('button', { name: 'Obligations' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'No obligations for this revision' })).toBeTruthy();
  });
});

describe('change page: no step card in the dynamic flow', () => {
  const dynamic = { applications: [{ id: 'a1', name: 'VendorPay' }], changes: [], activity: [], capabilities: { obligationWorkflow: true } };

  it('draws no step card in the dynamic flow and opens on the requirements', () => {
    show({ workspace: dynamic, tab: 'obligations', change: change({ obligations: [obligation('a', 'DRAFT')] }) }, ['AUTHOR']);
    expect(screen.queryByRole('navigation', { name: 'Change steps' })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Records' })).toBeNull();
    expect(document.querySelector('[data-action="tab"]')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Obligations' })).toBeTruthy();
  });

  it('keeps the step card in the older flow, where it is how the sections are reached', () => {
    show({ change: change({ obligations: [obligation('a', 'DRAFT')] }) }, ['AUTHOR']);
    expect(screen.getByRole('navigation', { name: 'Change steps' })).toBeTruthy();
  });
});
