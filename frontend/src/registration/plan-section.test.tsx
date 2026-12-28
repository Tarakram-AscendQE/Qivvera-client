/**
 * The Verification plan section of the frozen set page (spec/verification-workflow/SPEC-verification-plan.md): made by the
 * Author from a coverage check, one line per accepted obligation, each change a new version, and approval of the exact digest
 * shown. The server decides who may act; the page offers only what it said.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '../shell-contract';
import { PlanSection } from './PlanSection';

const SET = 'set-1', PLANS = `/api/frozen-sets/${SET}/plans`, DIGEST = `sha256:${'d'.repeat(64)}`, AUTHOR = 'author@example.test';
const test_ = (title: string, startLine: number, over: Record<string, unknown> = {}) => ({ path: 'tests/bank approval.spec.ts', startLine, title, fullTitle: `bank ${title}`,
  modifier: '', ambiguous: false, checks: 'ALL', by: 'coverage', ...over });
const listed = (title: string, startLine: number, over: Record<string, unknown> = {}) => ({ path: 'tests/other.spec.ts', title, fullTitle: title, startLine, endLine: startLine + 3, modifier: '', ...over });
const line = (id: string, action: string, over: Record<string, unknown> = {}) => ({ obligationId: id, obligationVersion: 1, title: `Obligation ${id}`, statement: `Statement ${id}`, action,
  mode: null, reason: '', endpoints: [], tests: [], together: null, case: { action: 'NOT_PLANNED', keys: [], reason: 'No Xray.' }, policies: [], named: [], conflicts: [], changes: [], ...over });
const LINES = [line('run', 'RUN', { tests: [test_('a requester cannot approve', 6)] }), line('gap', 'GAP', { reason: 'It names no endpoint.' }),
  line('update', 'UPDATE', { mode: 'EXTEND', reason: 'The tests listed check only part of it.', tests: [test_('part one', 20, { checks: 'PART' }), test_('part two', 30, { checks: 'PART', by: AUTHOR })] }),
  line('open', 'UNDECIDED', { reason: 'No test is planned for it.' })];
const plan = (over: Record<string, unknown> = {}, body: Record<string, unknown> = {}) => ({ id: 'plan-1', frozenSetId: SET, version: 1, digest: DIGEST, automationRepository: 'acme/verifiers',
  createdBy: AUTHOR, createdAt: '2026-12-27T10:00:00Z', approval: null, staleReason: null, blockers: [], body: { trial: false, pins: { headSha: 'a'.repeat(40), automationCommit: 'c'.repeat(40) },
    xray: { read: false, note: 'The application has no Xray connection.' }, environment: test_('V1/qe-runs-head-commit', 1), lines: LINES, excluded: [], suites: [], ...body }, ...over });
const view = (over: Record<string, unknown> = {}) => ({ frozenSetId: SET, coverageCheckId: 'check-1', makeBlocked: null, canMake: false, canChange: false, canApprove: false, canAnswer: false, conflicts: [], plan: null, history: [], tests: null, ...over });
const author = (over: Record<string, unknown> = {}) => view({ plan: plan(), canChange: true, canAnswer: true, tests: [listed('other test', 5), listed('skipped test', 9, { modifier: 'skip' }), listed('twice', 20), listed('twice', 30)], ...over });
const APPROVED = { approvedBy: AUTHOR, approvedAt: '2026-12-27T11:00:00Z', headSha: 'a'.repeat(40), automationCommit: 'c'.repeat(40) };

let api: ReturnType<typeof vi.fn<Api>>;
let post: (n: number) => unknown;
beforeEach(() => { post = () => ({ plan: plan(), replayed: false }); });
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
async function open(answers: unknown[], { stage = 'check-1:DONE', onStage }: { stage?: string; onStage?: (stage: string) => void } = {}) {
  let posts = 0;
  api = vi.fn<Api>(async (_path, options) => {
    if (options?.method === 'POST') { const answer = post(++posts); if (answer instanceof Error) throw answer; return answer; }
    return answers.length > 1 ? answers.shift() : answers[0];
  });
  const shown = render(<PlanSection api={api} setId={SET} stage={stage} {...(onStage ? { onStage } : {})} />);
  await flush();
  return shown;
}
const section = () => screen.getByRole('region', { name: 'Verification plan' });
const banner = () => within(section()).getAllByRole('status')[0]!;
const item = (id: string) => within(section()).getByRole('heading', { level: 4, name: `Obligation ${id}` }).closest('li')!;
const click = async (within_: HTMLElement, name: string | RegExp) => { await act(async () => { fireEvent.click(within(within_).getByRole('button', { name })); }); await flush(); };
const pick = (id: string, name: string | RegExp) => act(async () => { fireEvent.click(within(item(id)).getByRole('radio', { name })); });
const type = (id: string, name: string | RegExp, value: string) => act(async () => { fireEvent.change(within(item(id)).getByRole('textbox', { name }), { target: { value } }); });
const posted = () => api.mock.calls.filter(([, o]) => o?.method === 'POST').map(([path, o]) => [path, o!.data as Record<string, unknown>] as const);

describe('verification plan', () => {
  it('is not shown before coverage was checked', async () => {
    await open([view({ coverageCheckId: null, makeBlocked: { code: 'NO_COVERAGE_CHECK', message: 'Check test coverage with AI first.' } })], { stage: '' });
    expect(screen.queryByRole('region', { name: 'Verification plan' })).toBeNull();
  });

  it('says why no plan can be made', async () => {
    await open([view({ makeBlocked: { code: 'TEST_LIST_NOT_RECORDED', message: 'This coverage check kept no list of the tests.' } })]);
    expect(section().textContent).toContain('This coverage check kept no list of the tests.');
    expect(within(section()).queryByRole('button')).toBeNull();
  });

  it('an Author makes the plan from the coverage check shown', async () => {
    await open([view({ canMake: true }), author()]);
    await click(section(), 'Make the plan');
    expect(posted()).toEqual([[PLANS, { requestKey: expect.stringMatching(/^[A-Za-z0-9]{8,80}$/), coverageCheckId: 'check-1' }]]);
    expect(banner().textContent).toContain('Version 1');
  });

  it('shows each obligation once, what needs a person first, with its tests, who judged them and a link', async () => {
    await open([author()]);
    expect(within(section()).getAllByRole('heading', { level: 4 }).map(h => h.textContent)).toEqual(['Obligation open', 'Obligation update', 'Obligation gap', 'Obligation run']);
    expect(banner().textContent).toContain('1 undecided, 1 to update, 1 with a gap, 1 to run');
    expect(within(item('run')).getByRole('link').getAttribute('href')).toBe(`https://github.com/acme/verifiers/blob/${'c'.repeat(40)}/tests/bank%20approval.spec.ts#L6`);
    expect(item('update').textContent).toContain(`Checks part of it, said ${AUTHOR}`);
    expect(item('run').textContent).toContain('Checks all of it, judged by the coverage check');
    expect(section().textContent).toContain('The application has no Xray connection.');
  });

  it('says when the policy check did not record what the policies name, and not when they name nothing', async () => {
    const withCheck = (check: string | null) => view({ plan: plan({}, { lines: [line('run', 'RUN', { policies: [{ policyId: 'FIN-001', check }] })] }) });
    const shown = await open([withCheck(null)]);
    expect(section().textContent).toContain('were not recorded');
    shown.unmount();
    await open([withCheck('')]);
    expect(section().textContent).not.toContain('were not recorded');
  });

  it('says before approval that the plan names no test that can be run, and still lets it be approved', async () => {
    await open([author({ canApprove: true, plan: plan({ runProblem: { code: 'NO_TEST_TO_RUN', message: 'This plan names no existing test to run.' } }) })]);
    expect(section().textContent).toContain('This plan names no existing test to run.');
    expect(within(section()).getByRole('button', { name: 'Approve version 1' })).toBeTruthy();
  });

  it('someone who is not an Author reads the plan and is offered nothing', async () => {
    await open([view({ plan: plan() })]);
    for (const role of ['button', 'checkbox', 'radio', 'textbox']) expect(within(section()).queryByRole(role)).toBeNull();
  });

  it('dropping a test needs a reason, names the version it was made from, and returns the focus to the obligation', async () => {
    await open([author(), author({ plan: plan({ id: 'plan-2', version: 2 }) })]);
    await pick('run', 'Drop “a requester cannot approve”');
    const save = within(item('run')).getByRole('button', { name: 'Save change' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await type('run', /Reason/, ' It checks another rule. ');
    await click(item('run'), 'Save change');
    expect(posted()).toEqual([['/api/plans/plan-1/versions', { requestKey: expect.any(String), digest: DIGEST,
      changes: [{ op: 'DROP_TEST', obligationId: 'run', path: 'tests/bank approval.spec.ts', startLine: 6, reason: 'It checks another rule.' }] }]]);
    expect(banner().textContent).toContain('Version 2');
    expect(document.activeElement?.textContent).toBe('Obligation run');
  });

  it('adds a test by name from the tests that were read, leaving out those that cannot be used', async () => {
    await open([author()]);
    await pick('open', 'Add an existing test');
    expect(within(item('open')).queryByRole('radio', { name: /skipped test/ })).toBeNull();
    expect(within(item('open')).queryByRole('radio', { name: /twice/ })).toBeNull();
    await type('open', /Find a test/, 'OTHER');
    await pick('open', /other test/);
    await pick('open', 'Part of it');
    await click(item('open'), 'Save change');
    expect(posted()[0]![1].changes).toEqual([{ op: 'ADD_TEST', obligationId: 'open', path: 'tests/other.spec.ts', startLine: 5, checks: 'PART' }]);
  });

  it.each([
    ['open', 'Ask for a new test to be written', { op: 'SET_ACTION', action: 'WRITE' }],
    ['open', 'Mark it as a gap', { op: 'SET_ACTION', action: 'GAP' }],
    ['update', /outdated/, { op: 'SET_UPDATE_MODE', mode: 'REPLACE' }],
    ['update', /together check all of it/, { op: 'CONFIRM_TOGETHER' }],
  ] as const)('offers what fits the line: %s, %s', async (id, choice, operation) => {
    await open([author()]);
    await pick(id, choice);
    await type(id, /Reason/, 'Because.');
    await click(item(id), 'Save change');
    expect(posted()[0]![1].changes).toEqual([{ ...operation, obligationId: id, reason: 'Because.' }]);
  });

  it('a line with tests offers neither a new test nor a gap, and a gap is not offered twice', async () => {
    await open([author()]);
    expect(within(item('run')).queryByRole('radio', { name: /gap|written/ })).toBeNull();
    expect(within(item('gap')).queryByRole('radio', { name: 'Mark it as a gap' })).toBeNull();
  });

  it('after a lost answer the same change keeps its key, and a different change gets a new one', async () => {
    post = () => new Error('The connection was lost.');
    await open([author()]);
    await pick('run', /^Drop/);
    await type('run', /Reason/, 'First.');
    await click(item('run'), 'Save change');
    expect(within(section()).getByRole('alert').textContent).toContain('The connection was lost.');
    expect((within(item('run')).getByRole('textbox', { name: /Reason/ }) as HTMLTextAreaElement).value).toBe('First.');
    await click(item('run'), 'Save change');
    await type('run', /Reason/, 'Second.');
    await click(item('run'), 'Save change');
    const keys = posted().map(([, data]) => data.requestKey);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('suggested tests are ticked, and only the ones changed are saved', async () => {
    const suites = [{ ...test_('neighbour one', 50), included: true }, { ...test_('neighbour two', 60), included: false }];
    await open([author({ plan: plan({}, { suites }) })]);
    const box = (name: string) => within(section()).getByRole('checkbox', { name: new RegExp(name) }) as HTMLInputElement;
    expect([box('neighbour one').checked, box('neighbour two').checked]).toEqual([true, false]);
    await act(async () => { fireEvent.click(box('neighbour one')); });
    await click(section(), 'Save the suggested tests');
    expect(posted()[0]![1].changes).toEqual([{ op: 'SET_SUITE', path: 'tests/bank approval.spec.ts', startLine: 50, included: false }]);
  });

  it('what blocks approval is listed and no approve button is offered', async () => {
    await open([author({ plan: plan({ blockers: [{ code: 'UNDECIDED_LINES', message: '1 obligation is undecided.' }] }) })]);
    expect(section().textContent).toContain('1 obligation is undecided.');
    expect(within(section()).queryByRole('button', { name: /Approve/ })).toBeNull();
  });

  it('approves the exact digest shown, and says it is the Author\'s approval', async () => {
    await open([author({ canApprove: true }), author({ plan: plan({ approval: APPROVED }) })]);
    await click(section(), 'Approve version 1');
    expect(posted()).toEqual([['/api/plans/plan-1/approve', { digest: DIGEST }]]);
    expect(banner().textContent).toContain('approved by the Author');
    expect(document.activeElement).toBe(within(section()).getByRole('heading', { level: 2 }));
  });

  it('a refused approval says why and shows the plan as it now stands', async () => {
    const reason = 'The pull request has a newer commit on GitHub. Evaluate it again.';
    post = () => Object.assign(new Error(reason), { status: 409 });
    await open([author({ canApprove: true }), view({ plan: plan({ staleReason: reason }) })]);
    await click(section(), 'Approve version 1');
    expect(within(section()).getByRole('alert').textContent).toContain(reason);
    expect(banner().textContent).toContain('out of date');
    expect(within(section()).queryByRole('button', { name: /Approve/ })).toBeNull();
  });

  it('an out-of-date plan can be made again, and says that its changes are not carried over', async () => {
    await open([view({ canMake: true, plan: plan({ staleReason: 'Coverage was checked again.' }) })]);
    expect(section().textContent).toContain('Coverage was checked again.');
    expect(section().textContent).toContain('not carried over');
    expect(within(section()).getByRole('button', { name: 'Make a new plan' })).toBeTruthy();
  });

  const clean = { lines: [LINES[0]] };
  it.each([
    ['approved, everything runs', { approval: APPROVED }, clean, true],
    ['not approved', {}, clean, false],
    ['approved with a gap', { approval: APPROVED }, {}, false],
    ['approved, a trial', { approval: APPROVED }, { ...clean, trial: true }, false],
    ['approved, then out of date', { approval: APPROVED, staleReason: 'A newer policy check was started.' }, clean, false],
  ] as const)('is green only when nothing is open: %s', async (_name, over, body, green) => {
    await open([view({ plan: plan(over, body) })]);
    expect(banner().closest('.vf-banner')!.classList.contains('tone-ready')).toBe(green);
  });

  it('reads the plan again when coverage or the policy check changes', async () => {
    const shown = await open([author()]);
    shown.rerender(<PlanSection api={api} setId={SET} stage="check-2:DONE" />);
    await flush();
    expect(api).toHaveBeenCalledTimes(2);
  });

  describe('a test that disagrees with its obligation', () => {
    const QUOTE = 'expect(res.status()).toBe(200)', SAYS = 'A requester cannot approve their own change.';
    const question = (over: Record<string, unknown> = {}) => ({ id: 'q-1', obligationId: 'open', automationCommit: 'c'.repeat(40), path: 'tests/bank approval.spec.ts', startLine: 6, title: 'a requester can approve',
      testQuote: QUOTE, obligationQuote: SAYS, policy: null, reason: 'It expects the approval to go through.', afterFailure: false, answers: [], ...over });
    const said = (answer: string, number = 1, over: Record<string, unknown> = {}) => ({ number, answer, checks: null, reason: '', by: AUTHOR, at: '2026-12-28T10:00:00Z', ...over });
    const inPlan = (q: ReturnType<typeof question>) => ({ ...q, answer: (q.answers as unknown[]).at(-1) ?? null });
    const asked = (q = question(), over: Record<string, unknown> = {}) => author({ conflicts: [q], plan: plan({ blockers: [{ code: 'CONFLICT_OPEN', message: '1 test disagrees with its obligation. Answer the question first.' }] },
      { lines: [LINES[0], line('open', 'UNDECIDED', { reason: 'A test disagrees with it.', conflicts: [inPlan(q)] })] }), ...over });
    const card = () => within(section()).getByRole('group', { name: /a requester can approve/ });
    const choose = (name: RegExp) => act(async () => { fireEvent.click(within(card()).getByRole('radio', { name })); });

    it('shows both texts and asks, without choosing for the Author; the recommendation gives its reason', async () => {
      await open([asked()]);
      for (const text of [QUOTE, SAYS, 'It expects the approval to go through.']) expect(card().textContent).toContain(text);
      expect(within(card()).getByRole('link').getAttribute('href')).toBe(`https://github.com/acme/verifiers/blob/${'c'.repeat(40)}/tests/bank%20approval.spec.ts#L6`);
      expect(within(card()).getAllByRole('radio').map(r => (r as HTMLInputElement).checked)).toEqual([false, false, false]);
      expect(within(card()).getByRole('radio', { name: /The test is wrong/ }).closest('label')!.textContent).toMatch(/Recommended.*reviewed and frozen/);
      expect((within(card()).getByRole('button', { name: 'Save the answer' }) as HTMLButtonElement).disabled).toBe(true);
      expect(banner().textContent).toContain('1 question to answer');
      expect(within(section()).getAllByRole('heading', { level: 4 })[0]!.textContent).toBe('Obligation open');
      expect(within(item('open')).queryByRole('radio', { name: /gap|to be written/ })).toBeNull();
    });

    it('saves the answer with how many answers the page showed, and returns the focus to the obligation', async () => {
      const after = question({ answers: [said('TEST_WRONG')] });
      await open([asked(), asked(after, { plan: plan({ id: 'plan-2', version: 2 }, { lines: [line('open', 'UPDATE', { mode: 'REPLACE', conflicts: [inPlan(after)] })] }) })]);
      await choose(/The test is wrong/);
      await act(async () => { fireEvent.change(within(card()).getByRole('textbox', { name: /Reason/ }), { target: { value: ' It is outdated. ' } }); });
      await click(card(), 'Save the answer');
      expect(posted()).toEqual([['/api/test-conflicts/q-1/answer', { answer: 'TEST_WRONG', checks: null, reason: 'It is outdated.', after: 0 }]]);
      expect(document.activeElement?.textContent).toBe('Obligation open');
      expect(card().textContent).toContain(`${AUTHOR} answered`);
      expect(card().textContent).toContain('The test is wrong');
    });

    it('"they do not disagree" also needs how much the test checks, and "the obligation is wrong" says first what follows', async () => {
      await open([asked()]);
      await choose(/the obligation is wrong/);
      expect(card().textContent).toMatch(/cannot be approved/);
      await choose(/do not disagree/);
      const save = within(card()).getByRole('button', { name: 'Save the answer' }) as HTMLButtonElement;
      expect(save.disabled).toBe(true);
      await choose(/Part of it/);
      await click(card(), 'Save the answer');
      expect(posted()[0]![1]).toEqual({ answer: 'NO_CONFLICT', checks: 'PART', reason: '', after: 0 });
    });

    it('keeps what was chosen and typed when saving fails', async () => {
      post = () => new Error('The connection was lost.');
      await open([asked()]);
      await choose(/The test is wrong/);
      await act(async () => { fireEvent.change(within(card()).getByRole('textbox', { name: /Reason/ }), { target: { value: 'It is outdated.' } }); });
      await click(card(), 'Save the answer');
      expect(within(section()).getByRole('alert').textContent).toContain('The connection was lost.');
      expect((within(card()).getByRole('radio', { name: /The test is wrong/ }) as HTMLInputElement).checked).toBe(true);
      expect((within(card()).getByRole('textbox', { name: /Reason/ }) as HTMLTextAreaElement).value).toBe('It is outdated.');
    });

    it('an answer can be changed and says who gave it; everyone else only reads', async () => {
      const answered = question({ answers: [said('OBLIGATION_WRONG'), said('TEST_WRONG', 2, { reason: 'Read it again.' })], policy: 'FIN-001.2' });
      const shown = await open([asked(answered)]);
      expect(card().textContent).toContain('Read it again.');
      expect(card().textContent).toContain('FIN-001.2');
      await act(async () => { fireEvent.click(within(card()).getByText('Change the answer')); });
      await choose(/the obligation is wrong/);
      await click(card(), 'Save the answer');
      expect(posted()[0]![1]).toMatchObject({ answer: 'OBLIGATION_WRONG', after: 2 });
      shown.unmount();
      await open([view({ plan: plan({}, { lines: [line('open', 'UNDECIDED', { conflicts: [inPlan(question())] })] }), conflicts: [question()] })]);
      for (const role of ['button', 'radio', 'textbox']) expect(within(section()).queryByRole(role)).toBeNull();
      expect(card().textContent).toContain('An Author of this application answers this');
    });

    it('an approved plan with a question that came later is not green, and says that the plan stays as it is', async () => {
      const later = question({ obligationId: 'run' });
      await open([author({ conflicts: [later], plan: plan({ approval: APPROVED }, { lines: [LINES[0]] }) })]);
      expect(banner().closest('.vf-banner')!.classList.contains('tone-ready')).toBe(false);
      expect(within(item('run')).getByRole('group', { name: /a requester can approve/ }).textContent).toMatch(/already approved, so it stays as it is/);
    });

    it('a question about a failed test is answered beside the failure: the plan only says where', async () => {
      const failed = question({ obligationId: 'run', afterFailure: true });
      const shown = await open([author({ conflicts: [failed], plan: plan({}, { lines: [LINES[0]] }) })]);
      expect(within(section()).queryByRole('group', { name: /a requester can approve/ })).toBeNull();
      expect(item('run').textContent).toMatch(/“a requester can approve” failed and disagrees with this obligation.*Result/);
      expect(banner().textContent).toContain('1 question to answer');
      shown.unmount();
      await open([author({ conflicts: [{ ...failed, answers: [said('TEST_WRONG')] }], plan: plan({}, { lines: [LINES[0]] }) })]);
      expect(item('run').textContent).toContain('The test is wrong');
    });

    it('says when an answer could not be told to the pull request, and tells the result that there is an answer', async () => {
      const onStage = vi.fn();
      post = () => ({ replayed: false, conflict: {}, notice: 'Qivvera could not update the pull request on GitHub.' });
      await open([asked(), asked(question({ answers: [said('TEST_WRONG')] }))], { onStage });
      const before = onStage.mock.calls.at(-1)![0] as string;
      await choose(/The test is wrong/);
      await click(card(), 'Save the answer');
      expect(section().textContent).toContain('Qivvera could not update the pull request on GitHub.');
      expect(onStage.mock.calls.at(-1)![0]).not.toBe(before);
    });

    it('a wrong test cannot be added again', async () => {
      const wrong = question({ path: 'tests/other.spec.ts', startLine: 5, answers: [said('TEST_WRONG')] });
      await open([asked(wrong, { plan: plan({}, { lines: [line('open', 'UPDATE', { mode: 'REPLACE', conflicts: [inPlan(wrong)] })] }) })]);
      expect(within(item('open')).queryByRole('radio', { name: /extend it/ })).toBeNull();
      await pick('open', 'Add an existing test');
      expect(within(item('open')).queryByRole('radio', { name: /other test/ })).toBeNull();
    });
  });

  it('lists the versions with who approved them', async () => {
    const at = '2026-12-27T10:00:00Z';
    await open([view({ plan: plan({ id: 'plan-2', version: 2 }), history: [{ id: 'plan-2', version: 2, digest: DIGEST, createdBy: AUTHOR, createdAt: at, approvedBy: null, approvedAt: null },
      { id: 'plan-1', version: 1, digest: DIGEST, createdBy: AUTHOR, createdAt: at, approvedBy: AUTHOR, approvedAt: at }] })]);
    const rows = within(section()).getByRole('list', { name: 'Versions' });
    expect(within(rows).getAllByRole('listitem').map(li => /not approved/.test(li.textContent!))).toEqual([true, false]);
  });
});
