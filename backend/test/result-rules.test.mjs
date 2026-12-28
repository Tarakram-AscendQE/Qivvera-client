// The rules of a verification result (spec/verification-workflow/SPEC-disposition.md): from runs to a state for each obligation, and
// from the states to READY, NOT READY or INDETERMINATE.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, headline, isCritical, RESULT_FORMAT } from '../server/evaluation/result-rules.mjs';

const T = (title, over = {}) => ({ path: `tests/${title}.spec.ts`, startLine: 10, title, modifier: '', checks: 'ALL', by: 'coverage', ...over });
const line = (id, action = 'RUN', tests = [], over = {}) => ({ obligationId: id, obligationVersion: 1, title: `Obligation ${id}`, statement: `Statement ${id}`, action,
  mode: action === 'UPDATE' ? 'EXTEND' : null, reason: '', tests, together: null, policies: [{ policyId: 'FIN-001', policyObligationId: `P-${id}`, severity: 'critical' }], ...over });
const severity = (...values) => ({ policies: values.map((v, i) => ({ policyId: `P${i}`, policyObligationId: `P${i}-1`, severity: v })) });

const ERROR = { message: 'Expected: 403\nReceived: 200', cut: false, path: 'tests/a.spec.ts', line: 12, check: true };
/** A completed run: what each test did, by title. Anything asked and not named passed. */
function run(number, lines, did = {}, over = {}) {
  const asked = new Map();
  for (const l of lines) for (const t of l.tests) if (!t.modifier && (l.action === 'RUN' || l.mode === 'EXTEND')) asked.set(t.title, { path: t.path, line: t.startLine, title: t.title, planned: true, environment: false });
  for (const t of over.suggested ?? []) asked.set(t.title, { path: t.path, line: t.startLine, title: t.title, planned: false, environment: false });
  const tests = [...asked.values()].map(t => {
    const outcome = did[t.title] ?? 'PASSED';
    return { ...t, outcome, times: outcome === 'MISSING' ? [] : [{ outcome, reason: outcome === 'DID_NOT_REACH' ? 'It ran out of time.' : '', errors: outcome === 'FAILED_AT_CHECK' ? [ERROR] : [] }] };
  });
  const problem = over.problem ?? null;
  return { id: `run-${number}`, number, automationCommit: over.commit ?? 'a'.repeat(40), lines, results: { counts: problem === null, problem, tests, errors: [] } };
}
const decided = (lines, did, over = {}) => decide({ runs: [run(1, lines, did, over)] });
const states = result => Object.fromEntries(result.items.map(i => [i.obligationId, i.state]));
const verdict = result => [result.disposition, result.code];

test('result rules / one obligation: each ending of its tests, and what the plan says about them', () => {
  const a = T('a'), b = T('b'), part = T('part', { checks: 'PART' }), part2 = T('part2', { checks: 'PART' }), skipped = T('s', { modifier: 'skip' });
  const cases = [
    ['passed, checks all of it', line('1', 'RUN', [a]), {}, 'SUPPORTED', 'PASSED'],
    ['failed at its check', line('1', 'RUN', [a]), { a: 'FAILED_AT_CHECK' }, 'VIOLATED', 'FAILED'],
    ['did not reach its check', line('1', 'RUN', [a]), { a: 'DID_NOT_REACH' }, 'NOT_ASSESSED', 'COULD_NOT_RUN'],
    ['skipped itself', line('1', 'RUN', [a]), { a: 'SKIPPED' }, 'NOT_ASSESSED', 'COULD_NOT_RUN'],
    ['missing from the evidence', line('1', 'RUN', [a]), { a: 'MISSING' }, 'NOT_ASSESSED', 'COULD_NOT_RUN'],
    ['one failed and one could not run: the failure wins', line('1', 'RUN', [a, b]), { a: 'DID_NOT_REACH', b: 'FAILED_AT_CHECK' }, 'VIOLATED', 'FAILED'],
    ['one passed and one could not run', line('1', 'RUN', [a, b]), { b: 'SKIPPED' }, 'NOT_ASSESSED', 'COULD_NOT_RUN'],
    ['a partial test that fails', line('1', 'UPDATE', [part]), { part: 'FAILED_AT_CHECK' }, 'VIOLATED', 'FAILED'],
    ['a partial test that passes', line('1', 'UPDATE', [part]), {}, 'INSUFFICIENT', 'PART_ONLY'],
    ['a partial test that could not run', line('1', 'UPDATE', [part]), { part: 'DID_NOT_REACH' }, 'NOT_ASSESSED', 'COULD_NOT_RUN'],
    ['partial tests the Author confirmed together', line('1', 'RUN', [part, part2], { together: { by: 'a@x.io' } }), {}, 'SUPPORTED', 'PASSED'],
    ['a Run line whose tests check only parts, and nobody confirmed them together', line('1', 'RUN', [part, part2]), {}, 'INSUFFICIENT', 'PART_ONLY'],
    ['the test that checks all of it is marked skip', line('1', 'UPDATE', [skipped, part]), {}, 'INSUFFICIENT', 'PART_ONLY'],
    ['only a test marked skip', line('1', 'UPDATE', [skipped]), {}, 'INSUFFICIENT', 'NO_TEST_RAN'],
    ['the plan replaces an outdated test', line('1', 'UPDATE', [a], { mode: 'REPLACE' }), {}, 'INSUFFICIENT', 'TEST_OUTDATED'],
    ['a test still has to be written', line('1', 'WRITE'), {}, 'INSUFFICIENT', 'NO_TEST'],
    ['a gap', line('1', 'GAP'), {}, 'INSUFFICIENT', 'NO_TEST'],
    ['no line may be undecided; if one is, nothing checks it', line('1', 'UNDECIDED'), {}, 'INSUFFICIENT', 'NO_TEST'],
  ];
  for (const [what, l, did, state, why] of cases) assert.deepEqual(decided([l], did).items.map(i => [i.state, i.why]), [[state, why]], what);
});

test('result rules / a test on a replace line that also runs for another obligation says nothing about the first', () => {
  const a = T('a'), lines = [line('1', 'UPDATE', [a], { mode: 'REPLACE' }), line('2', 'RUN', [a])];
  assert.deepEqual(states(decided(lines, { a: 'FAILED_AT_CHECK' })), { 1: 'INSUFFICIENT', 2: 'VIOLATED' });
  assert.deepEqual(states(decided(lines)), { 1: 'INSUFFICIENT', 2: 'SUPPORTED' });
});

test('result rules / when the right commit was not confirmed, no test of the run counts, not even a failure', () => {
  const lines = [line('1', 'RUN', [T('a')]), line('2', 'RUN', [T('b')]), line('3', 'GAP')];
  const result = decided(lines, { a: 'FAILED_AT_CHECK' }, { problem: 'The application changed to another version during the run.' });
  assert.deepEqual(states(result), { 1: 'NOT_ASSESSED', 2: 'NOT_ASSESSED', 3: 'INSUFFICIENT' });
  assert.deepEqual([result.items[0].why, result.items[0].failures], ['RUN_DOES_NOT_COUNT', []]);
  assert.deepEqual(verdict(result), ['INDETERMINATE', 'CRITICAL_NOT_ASSESSED']);
});

test('result rules / from the states to the result, first rule that applies', () => {
  const ok = line('ok', 'RUN', [T('ok')]), broken = line('broken', 'RUN', [T('broken')]), gap = line('gap', 'GAP');
  const stuck = (id, ...levels) => line(id, 'RUN', [T(id)], severity(...levels));
  const did = { broken: 'FAILED_AT_CHECK', stuck: 'DID_NOT_REACH', minor: 'DID_NOT_REACH' };
  const cases = [
    ['all supported', [ok], 'READY', 'ALL_SUPPORTED'],
    ['a violation', [ok, broken], 'NOT_READY', 'VIOLATED'],
    ['a gap', [ok, gap], 'NOT_READY', 'INSUFFICIENT'],
    ['a violation and a gap', [gap, broken], 'NOT_READY', 'VIOLATED'],
    ['a critical obligation could not be checked: before any violation', [ok, broken, stuck('stuck', 'critical')], 'INDETERMINATE', 'CRITICAL_NOT_ASSESSED'],
    ['a lesser one could not be checked, and one is broken', [broken, stuck('minor', 'high')], 'NOT_READY', 'VIOLATED'],
    ['a lesser one could not be checked, and one has a gap', [gap, stuck('minor', 'medium')], 'NOT_READY', 'INSUFFICIENT'],
    ['a lesser one could not be checked, the rest holds', [ok, stuck('minor', 'low')], 'INDETERMINATE', 'NOT_ASSESSED'],
    ['an obligation without a policy, even when its test passes', [{ ...ok, policies: [] }], 'INDETERMINATE', 'NO_POLICY'],
    ['an obligation without a policy, before a violation', [broken, { ...ok, policies: [] }], 'INDETERMINATE', 'NO_POLICY'],
    ['nothing at all is not ready', [], 'INDETERMINATE', 'NOTHING_ASSESSED'],
  ];
  for (const [what, lines, ...expected] of cases) assert.deepEqual(verdict(decided(lines, did)), expected, what);
});

test('result rules / an obligation is critical unless every policy of it says otherwise', () => {
  const cases = [[['critical'], true], [['high'], false], [['low', 'medium', 'high'], false], [['high', 'critical'], true], [[null], true], [[''], true],
    [['severe'], true], [['High'], true], [['low', null], true], [[], true]];
  for (const [levels, expected] of cases) assert.equal(isCritical(severity(...levels).policies), expected, JSON.stringify(levels));
  const item = levels => decided([line('1', 'RUN', [T('a')], severity(...levels))]).items[0];
  assert.deepEqual([item(['low', 'high']).severity, item(['low', 'high']).severityStated], ['high', true]);
  assert.deepEqual([item(['high', '']).severity, item(['high', '']).severityStated], ['critical', false], 'the page says that no severity was stated');
});

test('result rules / a later pass never erases a failure of the same commit, whatever changed in between', () => {
  const a = T('a'), b = T('b'), failed = lines => run(1, lines, { a: 'FAILED_AT_CHECK' });
  const first = [line('1', 'RUN', [a])];
  const next = {
    'the same test passes': run(2, first),
    'the test was dropped for another one': run(2, [line('1', 'RUN', [b])]),
    'the test was marked outdated': run(2, [line('1', 'UPDATE', [a], { mode: 'REPLACE' })]),
    'the test moved in a newer automation commit': run(2, [line('1', 'RUN', [T('a', { startLine: 44, path: 'tests/moved.spec.ts' })])], {}, { commit: 'b'.repeat(40) }),
    'the later run does not count': run(2, first, {}, { problem: 'Another version was running.' }),
  };
  for (const [what, second] of Object.entries(next)) {
    const result = decide({ runs: [failed(first), second] }), [item] = result.items;
    assert.deepEqual([item.state, result.disposition], ['VIOLATED', 'NOT_READY'], what);
    assert.deepEqual(item.failures.map(f => [f.runNumber, f.title, f.message]), [[1, 'a', ERROR.message]], what);
  }
  const twice = decide({ runs: [failed(first), run(2, first, { a: 'FAILED_AT_CHECK' }), run(3, first)] }).items[0];
  assert.deepEqual(twice.failures.map(f => f.runNumber), [2, 1], 'newest first, each kept');
});

test('result rules / a failure found while the test was only suggested counts once the test is planned for the obligation', () => {
  const a = T('a'), b = T('b');
  const before = run(1, [line('1', 'RUN', [b])], { a: 'FAILED_AT_CHECK' }, { suggested: [a] });
  assert.deepEqual(verdict(decide({ runs: [before] })), ['READY', 'ALL_SUPPORTED'], 'a suggested test is a warning only');
  assert.deepEqual(decide({ runs: [before] }).warnings.map(w => [w.title, w.outcome]), [['a', 'FAILED_AT_CHECK']]);
  assert.equal(decide({ runs: [before, run(2, [line('1', 'RUN', [a, b])])] }).items[0].state, 'VIOLATED');
  assert.equal(decide({ runs: [before, run(2, [line('1', 'RUN', [b])])] }).items[0].state, 'SUPPORTED', 'and not while it stays a suggestion');
});

test('result rules / a failure belongs to the obligation its test was planned for', () => {
  const a = T('a'), b = T('b');
  const result = decide({ runs: [run(1, [line('1', 'RUN', [a]), line('2', 'RUN', [b])], { a: 'FAILED_AT_CHECK' }), run(2, [line('1', 'RUN', [a]), line('2', 'RUN', [b])])] });
  assert.deepEqual(states(result), { 1: 'VIOLATED', 2: 'SUPPORTED' });
  const uncounted = decide({ runs: [run(1, [line('1', 'RUN', [a])], { a: 'FAILED_AT_CHECK' }, { problem: 'Another version was running.' }), run(2, [line('1', 'RUN', [a])])] });
  assert.equal(uncounted.disposition, 'READY', 'a run that does not count proves nothing, also not a failure');
});

test('result rules / damaged earlier evidence blocks READY and hides no other finding', () => {
  const lines = [line('1', 'RUN', [T('a')])], damaged = { id: 'run-1', number: 1, automationCommit: 'a'.repeat(40), lines: null, results: null };
  const result = decide({ runs: [damaged, run(2, lines)] });
  assert.deepEqual([...verdict(result), result.damagedRuns], ['INDETERMINATE', 'EVIDENCE_DAMAGED', [1]]);
  assert.deepEqual(verdict(decide({ runs: [damaged, run(2, lines, { a: 'FAILED_AT_CHECK' })] })), ['NOT_READY', 'VIOLATED']);
  assert.throws(() => decide({ runs: [run(1, lines), { ...damaged, number: 2 }] }), /EVIDENCE_DAMAGED/, 'the latest run itself must be readable');
  assert.throws(() => decide({ runs: [] }), /EVIDENCE_DAMAGED/);
});

/** An Author's newest answer to the question about test `t` of an obligation, at an automation commit. */
const answered = (id, obligationId, t, answer = 'TEST_WRONG', commit = 'a'.repeat(40)) => ({ id, obligationId, path: t.path, startLine: t.startLine, automationCommit: commit, answer });

test('result rules / a test found to be wrong stops counting for that obligation and commit: its failures and its passes', () => {
  const a = T('a'), lines = [line('1', 'RUN', [a]), line('2', 'RUN', [a])], conflicts = [answered('c1', '1', a)];
  const runs = [run(1, lines, { a: 'FAILED_AT_CHECK' })], one = decide({ runs, conflicts });
  assert.deepEqual(states(one), { 1: 'INSUFFICIENT', 2: 'VIOLATED' }, 'only for the obligation it disagrees with');
  assert.deepEqual([one.items[0].why, one.items[0].failures[0].conflictId, one.items[1].failures[0].conflictId], ['TEST_WRONG', 'c1', null], 'the failure stays visible');
  assert.deepEqual([one.items[0].tests[0].conflictId, one.items[1].tests[0].conflictId], ['c1', null]);
  assert.equal(decide({ runs: [...runs, run(2, lines)], conflicts }).items[0].state, 'INSUFFICIENT', 'the same wrong test passing now is not evidence either');
  const parts = [line('1', 'RUN', [T('a', { checks: 'PART' }), T('b', { checks: 'PART' })], { together: { by: 'x@x.io' } })];
  assert.equal(decide({ runs: [run(1, parts, { a: 'FAILED_AT_CHECK' })], conflicts }).items[0].state, 'INSUFFICIENT');
});

test('result rules / an answer alone never leads to READY at that automation commit, also when another test covers the obligation', () => {
  const a = T('a'), b = T('b'), both = [line('1', 'RUN', [a, b])], onlyB = [line('1', 'RUN', [b])], conflicts = [answered('c1', '1', a)];
  const failed = run(1, both, { a: 'FAILED_AT_CHECK' });
  const orders = {
    'it failed beside a test that passed': [failed],
    'it failed, was dropped, and the other test passed in the next run': [failed, run(2, onlyB)],
    'it passed beside the other test': [run(1, both)],
    'it was never run, because it was found before the run': [run(1, onlyB)],
  };
  for (const [what, runs] of Object.entries(orders)) {
    const result = decide({ runs, conflicts });
    assert.deepEqual([result.items[0].state, result.items[0].why, result.disposition], ['INSUFFICIENT', 'TEST_WRONG', 'NOT_READY'], what);
  }
  assert.equal(decide({ runs: [run(1, both, { a: 'FAILED_AT_CHECK', b: 'FAILED_AT_CHECK' })], conflicts }).items[0].state, 'VIOLATED', 'the other test still speaks for itself');
  assert.equal(decide({ runs: [run(1, both, { b: 'DID_NOT_REACH' })], conflicts }).items[0].state, 'NOT_ASSESSED');
});

test('result rules / only "the test is wrong" sets a failure aside', () => {
  const a = T('a'), lines = [line('1', 'RUN', [a])], failed = [run(1, lines, { a: 'FAILED_AT_CHECK' })];
  for (const answer of ['NO_CONFLICT', 'OBLIGATION_WRONG', null]) {
    const result = decide({ runs: failed, conflicts: [answered('c1', '1', a, answer)] });
    assert.deepEqual([result.items[0].state, result.items[0].failures[0].conflictId], ['VIOLATED', null], String(answer));
  }
  assert.equal(decide({ runs: [run(1, lines)], conflicts: [answered('c1', '1', a, 'NO_CONFLICT')] }).disposition, 'READY', 'no disagreement: the test counts');
});

test('result rules / an obligation found to be wrong is at best not fully tested, whatever its tests did and at any automation commit', () => {
  const a = T('a'), lines = [line('1', 'RUN', [a]), line('2', 'RUN', [T('b')])];
  for (const commit of ['a', 'c']) {
    const result = decide({ runs: [run(1, lines)], conflicts: [answered('c1', '1', a, 'OBLIGATION_WRONG', commit.repeat(40))] });
    assert.deepEqual([states(result), result.items[0].why, result.disposition], [{ 1: 'INSUFFICIENT', 2: 'SUPPORTED' }, 'OBLIGATION_WRONG', 'NOT_READY']);
  }
});

test('result rules / once the wrong test was changed, its new automation commit counts again, and later failures are never hidden', () => {
  const a = T('a'), lines = [line('1', 'RUN', [a])], fixed = 'b'.repeat(40), conflicts = [answered('c1', '1', a)];
  const first = run(1, lines, { a: 'FAILED_AT_CHECK' });
  const ready = decide({ runs: [first, run(2, lines, {}, { commit: fixed })], conflicts });
  assert.deepEqual([...verdict(ready), ready.items[0].failures.map(f => f.conflictId)], ['READY', 'ALL_SUPPORTED', ['c1']], 'and the failure set aside is still listed');
  // Answered late, on the old result: the newest run still decides.
  assert.equal(decide({ runs: [first, run(2, lines, { a: 'FAILED_AT_CHECK' }, { commit: fixed })], conflicts }).disposition, 'NOT_READY');
});

test('result rules / the sentence that says why, and nothing else than what was given', () => {
  const ok = line('ok', 'RUN', [T('ok')]), broken = line('b', 'RUN', [T('b')]), gap = line('gap', 'GAP');
  assert.equal(headline(decided([ok])), 'The accepted obligation holds: its approved tests passed.');
  assert.equal(headline(decided([ok, { ...ok, obligationId: 'ok2' }])), 'All 2 accepted obligations hold: their approved tests passed.');
  assert.equal(headline(decided([ok, broken, gap], { b: 'FAILED_AT_CHECK' })), '1 of 3 obligations is broken. 1 more is not fully tested.');
  assert.equal(headline(decided([ok, gap])), '1 of 2 obligations is not fully tested.');
  assert.equal(headline(decided([ok, broken], { b: 'DID_NOT_REACH' })), '1 critical obligation could not be checked.');
  const input = { runs: [run(1, [ok])] }, copy = structuredClone(input);
  assert.deepEqual(decide(input), decide(input));
  assert.deepEqual(input, copy, 'the input is not changed');
  assert.equal(RESULT_FORMAT, 'qivvera-verification-result/1');
});
