/**
 * The Result section of the frozen set page (spec/verification-workflow/SPEC-disposition.md): what the test runs add up to for the pull
 * request's commit, what decided it, and what to do about it. Everyone on the application reads the same.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '../shell-contract';
import { POLL_MS, ResultSection } from './ResultSection';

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
const view = (over: Record<string, unknown> = {}) => ({ frozenSetId: SET, latest: null, none: null, history: [], conflicts: [], checks: [], canAnswer: false, ask: null, ...over });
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

/** D30: an Author has the failed test compared with its obligation; if they disagree, one question beside the failure. */
describe('after a test failed at its check', () => {
  const ASK = '/api/verification-results/result-2/conflict-checks', AUTHOR = 'author@example.test', MODEL = 'anthropic/claude-sonnet-4.5', FAILED = 'a requester cannot approve';
  const question = (over: Record<string, unknown> = {}) => ({ id: 'q-1', obligationId: 'bad', automationCommit: COMMIT, path: PATH, startLine: 6, title: FAILED, testQuote: 'expect(status).toBe(403)', obligationQuote: 'Refuse it with 409.',
    policy: 'FIN-001-2', reason: 'It expects another refusal.', afterFailure: true, answers: [], ...over });
  const said = (answer: string, number = 1) => ({ number, answer, checks: null, reason: '', by: AUTHOR, at: '2026-12-28T11:00:00Z' });
  const check = (over: Record<string, unknown> = {}) => ({ id: 'check-1', obligationId: 'bad', automationCommit: COMMIT, path: PATH, line: 6, status: 'DONE', timedOut: false, found: false, failureMessage: null, askedBy: AUTHOR,
    askedAt: '2026-12-28T11:00:00Z', finishedAt: '2026-12-28T11:00:20Z', ...over });
  const author = (over: Record<string, unknown> = {}, record: Record<string, unknown> = broken) => view({ latest: result({}, record), canAnswer: true, ask: { model: MODEL, blocked: null }, ...over });
  const bad = () => card('Obligation bad');
  const asking = () => within(bad()).queryByRole('button', { name: 'Compare them' }) as HTMLButtonElement | null;
  const posts = () => api.mock.calls.filter(([, options]) => options?.method === 'POST').map(([path, options]) => [path, options!.data as Record<string, unknown>] as const);
  const press = (name: string) => act(async () => { fireEvent.click(within(bad()).getByRole('button', { name })); });
  const tick = () => act(async () => { fireEvent.click(within(bad()).getByRole('checkbox')); });
  afterEach(() => { vi.useRealTimers(); });

  it('an Author can have the test compared, after confirming what is sent and to which model', async () => {
    await open(author());
    const offer = within(bad()).getByText(/Is it the test that is wrong/).closest('details')!;
    expect(offer.open).toBe(false);
    for (const words of [MODEL, 'this obligation', 'policies', 'code of this test', 'not told that the test failed', 'final']) expect(offer.textContent).toContain(words);
    expect((within(bad()).getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    expect(asking()!.disabled).toBe(true);
    await tick();
    answers[ASK] = { replayed: false, check: check({ status: 'RUNNING', found: null, finishedAt: null }) };
    answers[RESULTS] = author({ checks: [check({ status: 'RUNNING', found: null, finishedAt: null })] });
    await press('Compare them');
    await flush();
    const [[path, sent]] = posts() as [readonly [string, Record<string, unknown>]];
    expect([path, sent.requestKey]).toEqual([ASK, expect.stringMatching(/^[A-Za-z0-9]{8,40}$/)]);
    expect(sent).toEqual({ requestKey: sent.requestKey, obligationId: 'bad', runId: 'run-3', path: PATH, line: 6, aiConfirmed: true });
    expect(bad().textContent).toContain('is being compared with this obligation');
    expect(asking()).toBeNull();
    expect(document.activeElement?.textContent).toBe('Obligation bad');
  });

  it('nothing is offered to anyone else, for a failure that no longer counts, or when it cannot be asked', async () => {
    let shown = await open(view({ latest: result({}, broken) }));
    expect(within(bad()).queryByText(/Is it the test that is wrong/)).toBeNull();
    shown.unmount();
    shown = await open(author({ ask: { model: MODEL, blocked: 'This application has no AI model to compare the test with.' } }));
    expect(bad().textContent).toContain('This application has no AI model to compare the test with.');
    expect(asking()).toBeNull();
    shown.unmount();
    answers['/api/verification-results/result-1'] = result({ id: 'result-1', number: 1 }, broken);
    await open(author({ latest: result(), history: [{ id: 'result-1', number: 1, createdAt: '2026-12-28T09:00:00Z', damaged: false, disposition: 'NOT_READY', headline: 'Broken.', runNumber: 1 }] }));
    const earlier = within(section()).getByText(/^Result 1, from run 1/).closest('details')!;
    earlier.open = true;
    await act(async () => { fireEvent(earlier, new Event('toggle')); });
    await flush();
    expect(within(earlier).getByRole('heading', { name: 'Obligation bad' })).toBeTruthy();
    expect(within(earlier).queryByText(/Is it the test that is wrong/)).toBeNull();
  });

  it('follows a comparison while it goes, and stops asking when it has ended', async () => {
    vi.useFakeTimers();
    await open(author({ checks: [check({ status: 'RUNNING', found: null, finishedAt: null })] }));
    answers[RESULTS] = author({ checks: [check()] });
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
    await flush();
    const state = within(bad()).getByRole('status');
    expect(state.textContent).toMatch(/do not disagree/);
    expect(state.textContent).toMatch(/failure counts.*final/s);
    expect(asking()).toBeNull();
    const reads = api.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
    expect(api.mock.calls).toHaveLength(reads);
  });

  it('a comparison that failed or got no answer says so and can be asked again', async () => {
    const shown = await open(author({ checks: [check({ id: 'old', status: 'FAILED', found: null, failureMessage: 'The model gave no answer (Timeout).' })] }));
    expect(bad().textContent).toContain('The model gave no answer (Timeout).');
    expect(asking()).not.toBeNull();
    shown.unmount();
    vi.useFakeTimers();
    await open(author({ checks: [check({ status: 'RUNNING', timedOut: true, found: null, finishedAt: null })] }));
    expect(bad().textContent).toContain('no answer for 15 minutes');
    expect(asking()).not.toBeNull();
    const reads = api.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 2); });
    expect(api.mock.calls).toHaveLength(reads);
  });

  it('keeps the tick when asking fails; the same request again after a lost answer keeps its key', async () => {
    answers[ASK] = new Error('The connection was lost.');
    await open(author());
    await tick();
    for (let i = 0; i < 2; i++) { await press('Compare them'); await flush(); }
    expect(within(section()).getByRole('alert').textContent).toContain('The connection was lost.');
    expect((within(bad()).getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
    const keys = posts().map(([, sent]) => sent.requestKey);
    expect([keys.length, new Set(keys).size]).toEqual([2, 1]);
    answers[ASK] = Object.assign(new Error('Reload the page.'), { status: 409 });
    for (let i = 0; i < 2; i++) { await press('Compare them'); await flush(); }
    expect(new Set(posts().map(([, sent]) => sent.requestKey)).size).toBe(2);
  });

  it('a disagreement is one question beside the failure; the answer gives the next result, tells the plan and says when GitHub was not told', async () => {
    const onStage = vi.fn();
    answers[RESULTS] = author({ conflicts: [question()], checks: [check({ found: true })] });
    api = vi.fn<Api>(async path => answers[path]);
    render(<ResultSection api={api} setId={SET} stage="s" onStage={onStage} />);
    await flush();
    const before = onStage.mock.calls.at(-1)![0] as string;
    const ask = within(bad()).getByRole('group', { name: /disagrees/ });
    for (const words of ['expect(status).toBe(403)', 'Refuse it with 409.', 'FIN-001-2', 'never makes the change READY']) expect(ask.textContent).toContain(words);
    expect([within(section()).getAllByRole('group', { name: /disagrees/ }).length, asking()]).toEqual([1, null]);
    expect(bad().querySelector('.rs-next')!.textContent).toBe('What to do: Answer the question above first. It decides whether the application or the test has to change.');
    await act(async () => { fireEvent.click(within(ask).getByRole('radio', { name: /The test is wrong/ })); });
    answers['/api/test-conflicts/q-1/answer'] = { replayed: false, conflict: {}, notice: 'Qivvera could not update the pull request on GitHub.' };
    const answered = question({ answers: [said('TEST_WRONG')] }), { answers: _, ...stored } = answered;
    answers[RESULTS] = author({ conflicts: [answered], checks: [check({ found: true })], latest: result({ id: 'result-3', number: 3 }, { disposition: 'NOT_READY', code: 'INSUFFICIENT', headline: '1 of 2 obligations is not fully tested.',
      conflicts: [{ ...stored, answer: said('TEST_WRONG') }], items: [item('bad', 'INSUFFICIENT', 'TEST_WRONG', { tests: [test(FAILED, 'FAILED_AT_CHECK', { conflictId: 'q-1' })], failures: [failure(3, { conflictId: 'q-1' })] })] }) });
    await press('Save the answer');
    await flush();
    expect(posts()).toEqual([['/api/test-conflicts/q-1/answer', { answer: 'TEST_WRONG', checks: null, reason: '', after: 0 }]]);
    expect(section().textContent).toContain('Qivvera could not update the pull request on GitHub.');
    expect(document.activeElement?.textContent).toBe('Obligation bad');
    expect(within(section()).getAllByRole('group', { name: /disagrees/ })).toHaveLength(1);      // the live one, which can be changed
    expect(within(bad()).getByText('Change the answer')).toBeTruthy();
    expect(onStage.mock.calls.at(-1)![0]).not.toBe(before);
  });

  it('a question that the coverage check found is answered in the plan: here is only where to find it', async () => {
    await open(author({ conflicts: [question({ afterFailure: false })] }));
    expect(within(bad()).queryByRole('group', { name: /disagrees/ })).toBeNull();
    expect(bad().textContent).toMatch(/verification plan above/);
    expect(asking()).toBeNull();
  });

  it('a failure at another commit of the tests is another failure, and only its own is asked about', async () => {
    const OLD = 'b'.repeat(40);
    const twice = { ...broken, items: [item('bad', 'VIOLATED', 'FAILED', { tests: [test(FAILED, 'FAILED_AT_CHECK')], failures: [failure(3), failure(2, { automationCommit: OLD, conflictId: 'q-1' })] })] };
    await open(author({ conflicts: [question({ automationCommit: OLD, answers: [said('TEST_WRONG')] })] }, twice));
    expect(bad().querySelectorAll('.pl-tests > li')).toHaveLength(2);
    expect(within(bad()).getAllByText(/Is it the test that is wrong/)).toHaveLength(1);
    expect(bad().textContent).not.toContain('A later pass does not erase');        // it failed in this run too
  });

  it('a question whose failure the result can no longer show is still there to answer', async () => {
    const shown = await open(author({ conflicts: [question()] }, { disposition: 'INDETERMINATE', code: 'EVIDENCE_DAMAGED', headline: 'Damaged.', items: [item('bad', 'SUPPORTED', 'PASSED')], damagedRuns: [1] }));
    expect(within(section()).getAllByRole('group', { name: /disagrees/ })).toHaveLength(1);
    shown.unmount();
    await open(author({ conflicts: [question()], latest: result({ damaged: true, body: null }) }));
    expect(within(section()).getByRole('group', { name: /disagrees/ }).textContent).toContain(PATH);
  });
});
