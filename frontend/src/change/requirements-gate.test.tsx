/**
 * The requirements section in the dynamic flow: "What needs to be established?" is drawn only once this change's
 * evaluation has generated its requirements (its pull request awaits review or is frozen), or when the revision already
 * holds obligations, which are never hidden. Before that the page is the pull request hero alone.
 */
import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '../shell-contract';
import { fakeShell, fakeWorkspaceServices } from '../test-utils';
import { createWorkspaceUI } from '../workspace/workspace-module';

const shell = fakeShell();
const SHA7 = 'ae50debcd01bcc47fc137855cbc21b0e72107f1e';
const obligation = { id: 'o1', version: 1, statement: 'A requester cannot approve their own bank change.', reviewStatus: 'DRAFT', authority: 'CANDIDATE', state: 'NOT_ASSESSED',
  criticality: 'HIGH', proposedBy: 'Qivvera agents', sourceReference: 'VP-184', sourceVersion: '1' };
const heading = () => screen.queryByRole('heading', { name: /What needs to be established\?/ });
afterEach(() => { cleanup(); shell.reset(); });

function show({ status = 'NEEDS_EVALUATION', linked = true, obligations = [] as unknown[], workflow = true, pulls = true } = {}) {
  const roles = ['AUTHOR'];
  const change = { id: 'chg-1', title: '[VP-184] Supplier bank-account change', applicationId: 'a1', isCurrentRevision: true, currentRevisionId: 'r2', sourceRevision: null,
    revision: { id: 'r2', number: 2, ...(linked ? { sourceRevision: SHA7 } : {}) }, revisions: [{ id: 'r2', number: 2 }], obligations };
  const row = { number: 7, title: 'VP-184 fix', author: 'dev', headRef: 'feature/7', headSha: SHA7, status, evaluationId: status === 'NEEDS_EVALUATION' ? null : 'ev-1',
    ...(linked ? { changeId: 'chg-1' } : {}) };
  const dynamic = pulls ? { repository: 'prcheck-live/vendorpay-app', llmModel: 'openai/gpt-6-luna', myRoles: roles, changes: [], pulls: [row] } : null;
  const S = { session: { email: 'author@example.test', roles, reviewMode: 'independent' }, tab: 'obligations', runs: [], assuranceContext: null, assuranceError: null, sources: [],
    sourceError: null, workspace: { applications: [{ id: 'a1', name: 'VendorPay' }], changes: [], activity: [], capabilities: { prAssurance: true, obligationWorkflow: workflow } }, change,
    pulls: { scenario: null, dynamic, loading: false, error: null, importing: null, errors: {}, reviews: {} } };
  createWorkspaceUI({ ...fakeWorkspaceServices(), api: vi.fn<Api>(), S: S as never, shell, can: role => roles.includes(role) }).showChange(false);
}

describe('requirements section in the dynamic flow', () => {
  it('is not drawn before the evaluation has generated requirements', () => {
    for (const options of [{ status: 'NEEDS_EVALUATION' }, { status: 'IN_PROGRESS' }, { status: 'EVALUATION_FAILED' }, { linked: false }, { pulls: false }]) {
      show(options);
      expect(heading()).toBeNull();
      expect(screen.queryByRole('button', { name: '+ Add obligation' })).toBeNull();
      expect(screen.getByRole('heading', { name: 'Pull request for this change' })).toBeTruthy();
      cleanup(); shell.reset();
    }
  });

  it('is drawn once the evaluation has generated them: awaiting review or frozen', () => {
    for (const status of ['AWAITING_REVIEW', 'OBLIGATIONS_FROZEN']) {
      show({ status });
      expect(heading()).toBeTruthy();
      cleanup(); shell.reset();
    }
  });

  it('lists the generated obligations without an Add obligation button: they come from the evaluation', () => {
    show({ status: 'AWAITING_REVIEW', obligations: [obligation] });
    expect(heading()).toBeTruthy();
    expect(screen.queryByRole('button', { name: '+ Add obligation' })).toBeNull();
    expect(document.querySelector('[data-action="new-obligation"]')).toBeNull();
  });

  it('never hides obligations the revision already holds', () => {
    show({ status: 'IN_PROGRESS', obligations: [obligation] });
    expect(heading()).toBeTruthy();
    expect(screen.getByText('0 accepted · 0 awaiting review · 1 total')).toBeTruthy();
  });

  it('is unchanged without the obligation workflow, Add obligation included', () => {
    show({ workflow: false, pulls: false });
    expect(heading()).toBeTruthy();
    expect(screen.getByRole('button', { name: '+ Add obligation' })).toBeTruthy();
  });
});
