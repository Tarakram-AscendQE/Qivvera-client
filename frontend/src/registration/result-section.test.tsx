/**
 * The Result section of the frozen set page (spec/verification-workflow/SPEC-disposition.md): what the test runs add up to for the pull
 * request's commit, what decided it, and what to do about it. Everyone on the application reads the same.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '../shell-contract';
import { ResultSection } from './ResultSection';

const SET = 'set-1', RESULTS = `/api/frozen-sets/${SET}/results`, PATH = 'tests/bank approval.spec.ts', COMMIT = 'c'.repeat(40);
const test = (title: string, outcome: string | null, over: Record<string, unknown> = {}) => ({ path: PATH, line: 6, title, checks: 'ALL', by: 'coverage', outcome, reason: '', conflictId: null, ...over });
const failure = (runNumber: number, over: Record<string, unknown> = {}) => ({ runId: `run-${runNumber}`, runNumber, automationCommit: COMMIT, path: PATH, line: 6, title: 'a requester cannot approve',
  message: `Expected: 403\nReceived: 200 <b>${runNumber}</b>`, cut: false, at: { path: PATH, line: 9 }, conflictId: null, ...over });
const item = (id: string, state: string, why: string, over: Record<string, unknown> = {}) => ({ obligationId: id, obligationVersion: 1, title: `Obligation ${id}`, statement: `Statement ${id}.`, state, why,
  severity: 'critical', severityStated: true, policies: [{ policyId: 'FIN-001', policyObligationId: 'FIN-001-2' }], plan: { action: 'RUN', mode: null, reason: '' }, tests: [test('it holds', 'PASSED')], failures: [], ...over });
const body = (over: Record<string, unknown> = {}) => ({ disposition: 'READY', code: 'ALL_SUPPORTED', headline: 'The accepted obligation holds: its approved tests passed.', pull: 6,
  pins: { headSha: 'a'.repeat(40), automationCommit: COMMIT }, plan: { id: 'plan-1', version: 2, digest: 'sha256:p', approvedBy: 'author@example.test', approvedAt: '2026-12-28T09:00:00Z' },
  run: { id: 'run-3', number: 3, githubUrl: 'https://github.com/acme/verifiers/actions/runs/9', automationRepository: 'acme/verifiers', startedBy: 'author@example.test', startedAt: '2026-12-28T10:00:00Z',
    finishedAt: '2026-12-28T10:05:00Z', evidenceSha256: 'e'.repeat(64) }, runsRead: [3], items: [item('one', 'SUPPORTED', 'PASSED')], warnings: [], damagedRuns: [], conflicts: [], ...over });
const result = (over: Record<string, unknown> = {}, record: Record<string, unknown> = {}) => ({ id: 'result-2', number: 2, digest: `sha256:${'d'.repeat(64)}`, createdAt: '2026-12-28T10:05:00Z', damaged: false, staleReason: null, body: body(record), ...over });
const view = (over: Record<string, unknown> = {}) => ({ frozenSetId: SET, latest: null, none: null, history: [], ...over });
const broken = { disposition: 'NOT_READY', code: 'VIOLATED', headline: '1 of 2 obligations is broken.',
  items: [item('good', 'SUPPORTED', 'PASSED'), item('bad', 'VIOLATED', 'FAILED', { tests: [test('a requester cannot approve', 'FAILED_AT_CHECK')], failures: [failure(3)] })] };

let api: ReturnType<typeof vi.fn<Api>>;
let answers: Record<string, unknown>;
beforeEach(() => { answers = {}; });
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
async function open(data: unknown) {
  answers[RESULTS] = data;
  api = vi.fn<Api>(async path => { const answer = answers[path]; if (answer instanceof Error) throw answer; return answer; });
  const shown = render(<ResultSection api={api} setId={SET} stage="run-3:COMPLETED" />);
  await flush();
  return shown;
}
const section = () => screen.getByRole('region', { name: 'Result' });
const banner = () => within(section()).getAllByRole('status')[0]!;
const tone = () => section().querySelector('.vf-banner')!.className;
const card = (title: string) => within(section()).getByRole('heading', { name: title }).closest('li')!;

describe('the result', () => {
  it('is not shown before a run gave one, and never invented', async () => {
    await open(view({ none: { code: 'NO_RUN', message: 'There is no result yet.' } }));
    expect(screen.queryByRole('region', { name: 'Result' })).toBeNull();
  });

  it('a trial and a run without a result say why there is none', async () => {
    const shown = await open(view({ none: { code: 'TRIAL', message: 'Run 1 was a trial. 1 of 3 obligations has no policy, so the change stays INDETERMINATE.' } }));
    expect(banner().textContent).toBe('No result: the last run was a trial.');
    expect(section().textContent).toContain('1 of 3 obligations has no policy, so the change stays INDETERMINATE.');
    expect(tone()).toContain('tone-waiting');
    shown.unmount();
    await open(view({ none: { code: 'NOT_MADE', message: 'Run 1 ended, but no result was made from it. Run the tests again to get a result.' } }));
    expect(banner().textContent).toBe('There is no result for the last run.');
    expect(section().textContent).toContain('Run the tests again to get a result.');
  });

  it('an answered question is shown with both texts and who answered; the wrong test is said not to count, also when it passed', async () => {
    const answer = { number: 1, answer: 'TEST_WRONG', checks: null, reason: 'It expects the old status.', by: 'author@example.test', at: '2026-12-28T10:00:00Z' };
    const question = { id: 'q-1', obligationId: 'bad', automationCommit: COMMIT, path: PATH, startLine: 6, title: 'a requester cannot approve', testQuote: 'expect(status).toBe(200)', obligationQuote: 'Refuse it.',
      policy: null, reason: 'It expects the approval to go through.', afterFailure: true, model: 'm', foundAt: '2026-12-28T10:00:00Z', answer };
    const wrong = (why: string, over: Record<string, unknown> = {}) => view({ latest: result({}, { disposition: 'NOT_READY', code: 'INSUFFICIENT', headline: '1 of 2 obligations is not fully tested.', conflicts: [question],
      items: [item('good', 'SUPPORTED', 'PASSED'), item('bad', 'INSUFFICIENT', why, over)] }) });
    const shown = await open(wrong('TEST_WRONG', { tests: [test('a requester cannot approve', 'FAILED_AT_CHECK', { conflictId: 'q-1' }), test('another', 'PASSED', { line: 20 })], failures: [failure(2, { conflictId: 'q-1' })] }));
    const bad = card('Obligation bad');
    for (const text of ['expect(status).toBe(200)', 'Refuse it.', 'It expects the old status.', 'author@example.test answered', 'Does not count: the test is wrong.', 'Change the test in the automation repository']) expect(bad.textContent).toContain(text);
    expect(bad.textContent).not.toContain('A later pass does not erase');
    expect(within(card('Obligation good')).queryByRole('group', { name: /disagrees/ })).toBeNull();
    for (const role of ['button', 'radio', 'textbox']) expect(within(section()).queryByRole(role)).toBeNull();
    shown.unmount();
    await open(wrong('OBLIGATION_WRONG'));
    expect(card('Obligation bad').textContent).toContain('the obligation itself is wrong');
  });

  it('READY is green, says for which commit, and that it is not a release approval', async () => {
    await open(view({ latest: result() }));
    expect(banner().textContent).toBe('READY. The accepted obligation holds: its approved tests passed.');
    expect(tone()).toContain('tone-ready');
    for (const words of ['commit aaaaaaa', 'not a release approval', 'version 2 of the plan, approved by author@example.test']) expect(section().textContent).toContain(words);
    expect(within(section()).getByRole('link', { name: 'Download the record' }).getAttribute('href')).toBe('/api/verification-results/result-2/export');
    expect(within(section()).getByRole('link', { name: 'Open run 3 on GitHub' }).getAttribute('href')).toBe('https://github.com/acme/verifiers/actions/runs/9');
  });

  it('NOT READY shows what is broken first, with the message as plain text and what to do; what holds is folded', async () => {
    await open(view({ latest: result({}, broken) }));
    expect(banner().textContent).toBe('NOT READY. 1 of 2 obligations is broken.');
    expect(tone()).toContain('tone-not-ready');
    const bad = card('Obligation bad');
    expect(bad.querySelector('.pill')!.textContent).toBe('Broken');
    expect(bad.querySelector('pre')!.textContent).toBe('Expected: 403\nReceived: 200 <b>3</b>');
    expect(bad.querySelector('b')).toBeNull();
    expect(bad.textContent).toContain('Fix the application');
    expect(bad.textContent).toContain('FIN-001-2');
    expect(within(bad).getAllByRole('link')[0]!.getAttribute('href')).toBe(`https://github.com/acme/verifiers/blob/${COMMIT}/tests/bank%20approval.spec.ts#L6`);
    const holds = within(section()).getByText('1 obligation holds').closest('details')!;
    expect([holds.open, holds.textContent!.includes('Obligation good')]).toEqual([false, true]);
  });

  it('a failure of an earlier run is named with its run, once for each test, although the test passes now', async () => {
    const kept = item('bad', 'VIOLATED', 'FAILED', { tests: [test('a requester cannot approve', 'PASSED')], failures: [failure(2), failure(1)] });
    await open(view({ latest: result({}, { ...broken, items: [kept] }) }));
    const bad = card('Obligation bad');
    expect(bad.querySelectorAll('pre')).toHaveLength(1);
    expect(bad.textContent).toContain('failed at its check in runs 1 and 2');
    expect(bad.textContent).toContain('A later pass does not erase a failure at the same commit.');
  });

  it('INDETERMINATE is neither green nor red, and lists first what could not be checked', async () => {
    await open(view({ latest: result({}, { disposition: 'INDETERMINATE', code: 'CRITICAL_NOT_ASSESSED', headline: '1 critical obligation could not be checked.', items: [
      item('thin', 'INSUFFICIENT', 'PART_ONLY', { tests: [test('part', 'PASSED', { checks: 'PART' })] }), item('lost', 'NOT_ASSESSED', 'COULD_NOT_RUN', { tests: [test('late', 'DID_NOT_REACH', { reason: 'It ran out of time.' })] })] }) }));
    expect(banner().textContent).toBe('INDETERMINATE. 1 critical obligation could not be checked.');
    expect(tone()).toContain('tone-waiting');
    expect(within(section()).getAllByRole('heading', { level: 4 }).map(h => h.textContent)).toEqual(['Obligation lost', 'Obligation thin']);
    expect(card('Obligation lost').textContent).toContain('It ran out of time.');
    expect(card('Obligation thin').textContent).toContain('only part of it');
  });

  it('says what is missing for each reason an obligation is not fully tested', async () => {
    const cases: [string, string, Record<string, unknown>][] = [['NO_TEST', 'No test checks it.', { tests: [] }], ['NO_TEST_RAN', 'marked so that they do not run', { tests: [test('off', null)] }],
      ['TEST_OUTDATED', 'outdated', { tests: [test('old', null)] }], ['PART_ONLY', 'only part of it', {}]];
    await open(view({ latest: result({}, { disposition: 'NOT_READY', code: 'INSUFFICIENT', headline: '4 of 4 obligations are not fully tested.', items: cases.map(([why, , over]) => item(why, 'INSUFFICIENT', why, over)) }) }));
    for (const [why, words] of cases) {
      expect(card(`Obligation ${why}`).textContent).toContain(words);
      expect(card(`Obligation ${why}`).querySelector('.pill')!.textContent).toBe('Not fully tested');
    }
    expect(card('Obligation NO_TEST_RAN').textContent).toContain('Did not run');
  });

  it('says when an obligation counts as critical only because its policy states no severity', async () => {
    await open(view({ latest: result({}, { ...broken, items: [item('bad', 'VIOLATED', 'FAILED', { severityStated: false, failures: [failure(3)] }), item('low', 'VIOLATED', 'FAILED', { severity: 'low', failures: [failure(3)] })] }) }));
    expect(card('Obligation bad').textContent).toContain('Counts as critical, because a policy states no severity.');
    expect(card('Obligation low').textContent).toContain('Severity: low.');
  });

  it('an out-of-date result says why, and what it was: never green, and a failed one stays red', async () => {
    const failed = await open(view({ latest: result({ staleReason: 'The plan has changed since.' }, broken) }));
    expect(banner().textContent).toBe('Out of date. This result was NOT READY.');
    expect(tone()).toContain('tone-not-ready');
    failed.unmount();
    await open(view({ latest: result({ staleReason: 'The plan has changed since.' }) }));
    expect(banner().textContent).toBe('Out of date. This result was READY.');
    expect(tone()).toContain('tone-draft');
    expect(section().textContent).toContain('The plan has changed since.');
    expect(section().textContent).toContain('The accepted obligation holds: its approved tests passed.');
  });

  it('a damaged record is not shown as a result and cannot be downloaded', async () => {
    await open(view({ latest: result({ damaged: true, body: null }) }));
    expect(banner().textContent).toBe('The stored result is damaged, so it is not shown.');
    expect(tone()).toContain('tone-not-ready');
    expect(section().textContent).not.toContain('READY');
    expect(within(section()).queryByRole('link')).toBeNull();
  });

  it('suggested tests that did not pass, and runs that could not be read, are warnings', async () => {
    await open(view({ latest: result({}, { ...broken, damagedRuns: [1], warnings: [{ path: PATH, line: 40, title: 'nearby', outcome: 'SKIPPED' }] }) }));
    expect(section().textContent).toContain('1 suggested test did not pass');
    expect(section().textContent).toContain('never decides the result');
    expect(section().textContent).toContain('The stored evidence of run 1 is damaged or missing.');
  });

  it('reads an earlier result only when it is opened, once, and shows it as it was stored', async () => {
    answers['/api/verification-results/result-1'] = result({ id: 'result-1', number: 1, staleReason: 'There is a newer result.' }, broken);
    const entry = (number: number, disposition: string, headline: string) => ({ id: `result-${number}`, number, createdAt: '2026-12-28T09:00:00Z', damaged: false, disposition, headline, runNumber: number });
    await open(view({ latest: result(), history: [entry(2, 'READY', 'All.'), entry(1, 'NOT_READY', '1 of 2 obligations is broken.')] }));
    const details = within(section()).getByText('Result 1, from run 1: NOT READY. 1 of 2 obligations is broken.').closest('details')!;
    expect(api.mock.calls).toHaveLength(1);
    for (let i = 0; i < 2; i++) { details.open = true; await act(async () => { fireEvent(details, new Event('toggle')); }); await flush(); }
    expect(api.mock.calls.slice(1).map(([path]) => path)).toEqual(['/api/verification-results/result-1']);
    expect(within(details).getByRole('heading', { name: 'Obligation bad' })).toBeTruthy();
  });

  it('reads again when the runs or the plan change; an answer that comes late never replaces a newer one', async () => {
    const shown = await open(view({ latest: result() }));
    let late!: (value: unknown) => void;
    api.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
    shown.rerender(<ResultSection api={api} setId={SET} stage="run-4:RUNNING" />);
    await flush();
    answers[RESULTS] = view({ latest: result({ number: 3 }, broken) });
    shown.rerender(<ResultSection api={api} setId={SET} stage="run-4:COMPLETED" />);
    await flush();
    await act(async () => { late(view({ latest: result() })); });
    expect(banner().textContent).toContain('NOT READY.');
  });

  it('a result that could not be read can be read again', async () => {
    await open(new Error('Failed to fetch'));
    expect(within(section()).getByRole('alert').textContent).toBe('Failed to fetch');
    answers[RESULTS] = view({ latest: result() });
    await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: 'Reload the result' })); });
    await flush();
    expect(banner().textContent).toContain('READY.');
    expect(within(section()).getByRole('alert').textContent).toBe('');
  });
});
