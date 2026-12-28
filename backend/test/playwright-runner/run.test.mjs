/** What the scripts refuse, and that only the asked tests run. */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { APP_SHA, AUTOMATION_SHA, ENVIRONMENT, application, place, workspace } from './harness.mjs';

const PASSES = place('outcomes', 'passes');

describe('the scripts', { concurrency: 3 }, () => {
  test('from the asked list to the facts', async t => {
    const w = await workspace(t, { base: await application(t), tests: [ENVIRONMENT, PASSES, place('outcomes', 'check fails')] });
    for (const command of ['check', 'run']) assert.equal((await w.node('tests.mjs', [command])).code, 0, `${command}: ${w.problem()}`);
    const facts = w.facts();
    assert.deepEqual(facts.tests.map(x => x.status), ['passed', 'passed', 'failed'], 'the settings in the repository (stop at the first failure, retry) do not apply');
    assert.deepEqual([facts.appCommit, facts.automationCommit], [APP_SHA, AUTOMATION_SHA]);
    assert.equal(w.problem(), null);
  });

  test('a list that is not what Qivvera sends is refused', async t => {
    const list = tests => JSON.stringify(tests);
    const cases = [
      ['not json', /could not be read/], [list([]), /Between 1 and 50/],
      [list(Array.from({ length: 51 }, (_, i) => ({ path: 'a.ts', line: i + 1 }))), /Between 1 and 50/],
      ...['/etc/passwd', '../x.ts', 'a/../b.ts', 'a//b.ts', './a.ts', 'a\nb.ts', 'a\\b.ts', '', 7].map(path => [list([{ path, line: 1 }]), /invalid file name/]),
      ...[0, -1, 1.5, '3', null].map(line => [list([{ path: 'a.ts', line }]), /invalid line/]),
      [list([PASSES, PASSES]), /twice/],
    ];
    await Promise.all(cases.map(async ([tests, reason]) => {
      const w = await workspace(t, { base: 'http://127.0.0.1:1', tests });
      assert.equal((await w.node('tests.mjs', ['check'])).code, 1, tests);
      assert.match(w.problem(), reason);
    }));
  });

  test('the list is compared before anything runs', async t => {
    const check = async (tests, env) => {
      const w = await workspace(t, { base: 'http://127.0.0.1:1', tests, env });
      const { code } = await w.node('tests.mjs', ['check']);
      return code === 0 ? 'ok' : w.problem();
    };
    const group = { ...place('pattern', 'one of two') };
    group.line -= 1;
    const [odd, gone, broken, whole, config] = await Promise.all([
      check([place('odd (name) [x]+$/a b', 'in a folder whose name is full of pattern characters')]),
      check([PASSES, { ...PASSES, line: 1 }]),
      check([PASSES, place('broken', 'in a file that does not load')]),
      check([group]),
      check([PASSES], { BASE_URL: '' }),
    ]);
    assert.equal(odd, 'ok');
    assert.equal(gone, 'Playwright finds no test at tests/outcomes.spec.ts:1. No test was run.');
    assert.match(broken, /could not be loaded\. Playwright says: [\s\S]*Cannot find module '\.\/not-there'/);
    assert.match(whole, /finds no test at tests\/pattern\.spec\.ts:\d+/, 'a line that starts a group is not a test');
    assert.match(config, /could not be loaded\. Playwright says: [\s\S]*Set BASE_URL/);
  });

  test('when time is up, what ran before is still reported', async t => {
    const w = await workspace(t, { base: await application(t), tests: [PASSES, ...['times out', 'soft check fails, then the test times out'].map(x => place('outcomes', x))],
      env: { QIVVERA_ALL_TESTS_MS: '2500' } });
    assert.equal((await w.node('tests.mjs', ['run'])).code, 0, w.problem());
    assert.equal(w.facts().status, 'timedout');
    assert.equal(w.facts().tests[0].status, 'passed');
    assert.match(w.facts().errors[0], /Timed out waiting 2\.5s/);
  });

  test('the facts of a full run of long failures stay within their limit', async t => {
    const many = Array.from({ length: 49 }, (_, i) => place('many', `long failure number ${i + 1} of the many tests that this file has`));
    const w = await workspace(t, { base: await application(t), tests: [ENVIRONMENT, ...many] });
    assert.equal((await w.node('tests.mjs', ['run'])).code, 0, w.problem());
    const facts = w.facts(), length = JSON.stringify(facts).length;
    assert.ok(length <= 64_000, String(length));
    assert.equal(facts.tests.length, 50);
    assert.ok(facts.tests.slice(1).every(x => x.errors[0].cut && x.errors[0].raisedBy.category === 'expect'), 'cut messages are marked, and what raised them is kept');
  });
});
