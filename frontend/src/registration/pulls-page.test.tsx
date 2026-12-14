/**
 * The Open pull requests page. Opened for one change (right after it is captured, or from its page), it picks that change's
 * one pull request: free rows offer Select, rows another change is using stay listed but cannot be picked, and the
 * evaluation is bound to the change. Opened from the application, it keeps the change chooser.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '../shell-contract';
import { PullsPage } from './PullsPage';
import type { PullRow, PullsData } from './PullsPage';

const APP = '0b7c2f8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f', CHANGE = '11111111-2222-4333-8444-555555555555', OTHER = '44444444-4444-4444-8444-444444444444';
const row = (number: number, over: Partial<PullRow> = {}): PullRow => ({ number, title: `PR ${number}`, author: 'dev', headRef: `feature/${number}`,
  headSha: String(number).repeat(40).slice(0, 40), status: 'NEEDS_EVALUATION', evaluationId: null, ...over });
const data = (pulls: readonly PullRow[]): PullsData => ({ repository: 'acme/app', llmModel: 'anthropic/claude-sonnet-4.5', myRoles: ['AUTHOR'], pulls,
  changes: [{ id: CHANGE, title: '[VP-184] Supplier bank-account change' }, { id: OTHER, title: 'Payment holds' }] });
const taken = [
  row(6, { status: 'OBLIGATIONS_FROZEN', evaluationId: 'e6', changeId: OTHER }),
  row(8, { status: 'AWAITING_REVIEW', evaluationId: 'e8', changeId: OTHER }),
];

let api: ReturnType<typeof vi.fn<Api>>;
let onEvaluating: ReturnType<typeof vi.fn<(id: string) => void>>;
beforeEach(() => {
  api = vi.fn<Api>(async path => path.endsWith('/index-status') ? { agentsConfigured: true, myRoles: ['AUTHOR'], targets: [] } : { id: 'new-evaluation' });
  onEvaluating = vi.fn();
});
afterEach(cleanup);
const forChange = (pulls: readonly PullRow[]) => render(<PullsPage api={api} applicationId={APP} fromChangeId={CHANGE} data={data(pulls)} onEvaluating={onEvaluating} />);
const rowOf = (number: number) => screen.getByRole('link', { name: new RegExp(`^#${number} `) }).closest('tr')!;

describe('pull requests page, opened for one change', () => {
  it('says which change it picks for, offers Select on free pull requests and none on those another change uses', () => {
    forChange([...taken, row(7)]);
    expect(screen.getByText(/Choose the pull request that implements/).textContent).toContain('[VP-184] Supplier bank-account change');
    expect(within(rowOf(7)).getByRole('button', { name: 'Select pull request #7' })).toBeTruthy();
    for (const number of [6, 8]) {
      expect(within(rowOf(number)).queryByRole('button', { name: /Select/ })).toBeNull();
      expect(rowOf(number).textContent).toContain('Used by Payment holds');
      expect(within(rowOf(number)).getByRole('link', { name: 'View' })).toBeTruthy();
    }
  });

  it('binds the evaluation to the change: no change chooser, then starts it for the selected pull request', async () => {
    forChange([...taken, row(7)]);
    fireEvent.click(screen.getByRole('button', { name: 'Select pull request #7' }));
    expect(screen.getByRole('heading', { name: 'Evaluate pull request #7' })).toBeTruthy();
    expect(screen.queryByLabelText('Change this pull request implements')).toBeNull();
    expect(screen.queryByText(/A new change for this pull request/)).toBeNull();
    expect(rowOf(7).getAttribute('aria-current')).toBe('true');
    fireEvent.click(screen.getByRole('checkbox'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start evaluation' })); });
    const call = api.mock.calls.find(([path]) => path.endsWith('/evaluations'))!;
    expect(call[0]).toBe(`/api/changes/${CHANGE}/evaluations`);
    expect(call[1]).toMatchObject({ method: 'POST', data: { pullNumber: 7, expectedHeadSha: row(7).headSha, aiConfirmed: true } });
    expect(onEvaluating).toHaveBeenCalledWith('new-evaluation');
  });

  it('a pull request whose evaluation for another change was abandoned is free again', () => {
    forChange([row(9, { status: 'EVALUATION_FAILED', evaluationId: 'e9', changeId: OTHER })]);
    expect(within(rowOf(9)).getByRole('button', { name: 'Select pull request #9' })).toBeTruthy();
    expect(rowOf(9).textContent).not.toContain('Used by');
  });

  it('once the change has its pull request, no other one can be selected', () => {
    forChange([row(7, { status: 'AWAITING_REVIEW', evaluationId: 'e7', changeId: CHANGE }), row(10)]);
    expect(screen.getByText(/This change already uses pull request #7/)).toBeTruthy();
    expect(within(rowOf(7)).getByRole('link', { name: 'View' })).toBeTruthy();
    expect(within(rowOf(7)).queryByText(/Used by/)).toBeNull();
    expect(within(rowOf(10)).queryByRole('button', { name: /Select/ })).toBeNull();
  });

  it('its own pull request can be evaluated again after new commits', () => {
    forChange([row(7, { status: 'NEW_COMMITS', evaluationId: 'e7', evaluatedSha: 'a'.repeat(40), changeId: CHANGE })]);
    expect(within(rowOf(7)).getByRole('button', { name: 'Evaluate again pull request #7' })).toBeTruthy();
  });
});

describe('pull requests page, opened from the application', () => {
  it('keeps Evaluate and the change chooser', () => {
    render(<PullsPage api={api} applicationId={APP} data={data([row(7)])} onEvaluating={onEvaluating} />);
    fireEvent.click(screen.getByRole('button', { name: 'Evaluate pull request #7' }));
    expect(screen.getByLabelText('Change this pull request implements')).toBeTruthy();
  });
});
