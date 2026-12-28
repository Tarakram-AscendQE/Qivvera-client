/** What the reporter writes for every way a test can end, with real Playwright. Qivvera decides what each means. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { APP_SHA, ENVIRONMENT, RUN_ID, application, place, workspace } from './harness.mjs';

const run = async (t, tests, env, versions) => {
  const w = await workspace(t, { base: await application(t, versions), tests, env });
  assert.equal((await w.node('tests.mjs', ['check'])).code, 0, w.problem());
  const done = await w.node('tests.mjs', ['run']);
  assert.equal(done.code, 0, done.output);
  return w.facts();
};
/** One test's facts as short text: status, then each error as "ancestors > raiser" (or "-"), with ! when the test's time ran out. */
const short = facts => [facts.status, ...facts.errors.map(e =>
  `${e.raisedBy ? [...e.within, e.raisedBy].map(s => (s.category === 'expect' ? 'expect' : `${s.category}:${s.title}`)).join(' > ') : '-'}${e.testTimeout ? '!' : ''}`)].join(' | ');

const EXPECTED = {
  'passes': 'passed',
  'check fails': 'failed | expect',
  'check fails inside a step': 'failed | test.step:outer > expect',
  'soft check fails, then the test goes on': 'failed | expect',
  'check fails, then the clean-up hangs': 'failed | expect | hook:After Hooks > hook:afterEach hook!',
  'soft check fails, then the test times out': 'failed | expect | -!',
  'polled check fails in its own time': 'failed | expect',
  'retried block fails in its own time': 'failed | expect',
  'check fails while arranging': 'failed | test.step:arrange: data > expect',
  'check fails in a step while arranging': 'failed | test.step:arrange: data > test.step:inner > expect',
  'soft check fails while arranging': 'failed | test.step:arrange: data > expect',
  'check fails in a fixture': 'failed | hook:Before Hooks > fixture:Fixture "broken" > expect',
  'times out': 'timedOut | -!',
  'polled check is cut off by the test time': 'failed | expect!',
  'retried block is cut off by the test time': 'failed | expect!',
  'script error': 'failed | -',
  'caught check, then a script error': 'failed | -',
  'caught check, then passes': 'passed',
  'throws its own error': 'failed | -',
  'marks itself as expected to fail and passes': 'passed',
  'marks itself as expected to fail and fails': 'failed | expect',
  'skips itself': 'skipped',
  'check fails in a hook': 'failed | hook:Before Hooks > hook:beforeEach hook > expect',
  'first after a failing beforeAll': 'failed | hook:Before Hooks > hook:beforeAll hook',
  'second after a failing beforeAll': 'skipped',
  'serial first fails': 'failed | expect',
  'serial second never runs': 'skipped',
  'check fails while cleaning up': 'failed | hook:After Hooks > hook:afterEach hook > expect',
};

test('every way a test can end', async t => {
  const titles = Object.keys(EXPECTED);
  // Four runs at the same time: many of these wait for a time limit. A group that depends on its order stays together.
  const parts = [titles.slice(0, 8), titles.slice(8, 15), titles.slice(15, 22), titles.slice(22)];
  const results = await Promise.all(parts.map(part => run(t, [ENVIRONMENT, ...part.map(title => place('outcomes', title))])));
  const facts = { ...results[0], tests: results.flatMap(x => x.tests) };
  const of = title => facts.tests.filter(x => x.title === title);
  assert.deepEqual(Object.fromEntries(titles.map(title => [title, of(title).map(short).join(' || ')])), EXPECTED);
  assert.equal(facts.kind, 'qivvera.verification-evidence/1');
  assert.deepEqual([facts.runId, facts.appCommit], [RUN_ID, APP_SHA]);
  assert.match(facts.automationCommit, /^[0-9a-f]{40}$/);
  assert.deepEqual(facts.appVersion, { start: '{"gitSha":"aaaaaaa"}', end: '{"gitSha":"aaaaaaa"}', same: true });

  const [check] = of('check fails');
  assert.deepEqual({ path: check.path, line: check.line }, place('outcomes', 'check fails'));
  assert.match(check.errors[0].message, /must not approve account \*\*\*\* 9012[\s\S]*Expected: 403\nReceived: 200/, 'readable, and the account number is masked');
  assert.equal(check.errors[0].line, check.line);
  assert.equal(of('skips itself')[0].note, 'not at this commit');
  assert.equal(of('marks itself as expected to fail and passes')[0].expectedStatus, 'failed');
  assert.deepEqual([of('second after a failing beforeAll')[0].expectedStatus, of('serial second never runs')[0].expectedStatus, of('skips itself')[0].expectedStatus],
    ['passed', 'passed', 'skipped'], 'a test that never ran differs from one that skipped itself');
});

test('checks on a page', async t => {
  const titles = ['element check fails in its own time', 'element check is cut off by the test time', 'click times out'];
  const facts = await run(t, titles.map(title => place('browser', title)));
  assert.deepEqual(facts.tests.map(short), ['failed | expect', 'timedOut | -! | expect!', 'failed | pw:api:Click']);
});

test('every repeat is reported: retries set in the file, several projects, and tests made in a loop', async t => {
  const [retried, projects] = await Promise.all([
    run(t, [place('outcomes', 'fails, then passes when repeated')]),
    run(t, [place('pattern', 'runs once for each role')], { TWO_PROJECTS: '1' }),
  ]);
  assert.deepEqual(retried.tests.map(x => [x.attempt, x.status]), [[1, 'failed'], [2, 'passed']]);
  assert.deepEqual(projects.tests.map(x => [x.project, x.status]), [['one', 'passed'], ['one', 'passed'], ['two', 'passed'], ['two', 'passed']]);
});

test('a version that changes during the run is reported, and so is one that cannot be read', async t => {
  const [changed, silent] = await Promise.all([
    run(t, [place('outcomes', 'passes')], {}, [{ gitSha: 'aaaaaaa' }, { gitSha: 'ccccccc' }]),
    run(t, [place('outcomes', 'passes')], { QIVVERA_VERSION_URL: 'http://127.0.0.1:1/version' }),
  ]);
  assert.deepEqual(changed.appVersion, { start: '{"gitSha":"aaaaaaa"}', end: '{"gitSha":"ccccccc"}', same: false });
  assert.deepEqual(silent.appVersion, { start: null, end: null, same: false });
});
