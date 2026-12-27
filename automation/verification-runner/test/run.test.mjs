/** What the scripts refuse, and what reaches GitHub, from the asked list to the check run. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { APP_SHA, ENVIRONMENT, RUN_ID, application, github, place, workspace } from './harness.mjs';

const PASSES = place('outcomes', 'passes');
const publishTo = async (t, w, { statuses, env = {} } = {}) => {
  const hub = await github(t, statuses);
  const done = await w.node('publish.mjs', [], { GH_TOKEN: 'job-token', GITHUB_API_URL: hub.url, GITHUB_REPOSITORY: 'made-up/verifiers', QIVVERA_RETRY_MS: '1,1', ...env });
  return { ...done, sent: hub.sent, text: hub.sent[0] && JSON.parse(hub.sent[0].body.output.text) };
};

describe('the scripts', { concurrency: 3 }, () => {
  test('from the asked list to the check run', async t => {
    const w = await workspace(t, { base: await application(t), tests: [ENVIRONMENT, PASSES, place('outcomes', 'check fails')] });
    for (const command of ['inputs', 'check', 'run']) assert.equal((await w.node('tests.mjs', [command])).code, 0, `${command}: ${w.problem()}`);
    const { code, sent, text, output } = await publishTo(t, w);
    assert.equal(code, 0, output);
    assert.equal(sent.length, 1);
    assert.deepEqual([sent[0].method, sent[0].url, sent[0].headers.authorization], ['POST', '/repos/made-up/verifiers/check-runs', 'Bearer job-token']);
    const { name, head_sha: head, status, conclusion } = sent[0].body;
    assert.deepEqual([name, head, status, conclusion], [`qivvera-verification ${RUN_ID}`, 'b'.repeat(40), 'completed', 'neutral']);
    assert.deepEqual(Object.keys(text), ['kind', 'runId', 'evidence', 'sha256']);
    assert.equal(text.sha256, createHash('sha256').update(text.evidence).digest('hex'));
    const facts = JSON.parse(text.evidence);
    assert.deepEqual(facts.tests.map(x => x.status), ['passed', 'passed', 'failed'], 'the settings in the repository (stop at the first failure, retry) do not apply');
    assert.equal(facts.appCommit, APP_SHA);
  });

  test('inputs that are not what Qivvera sends are refused', async t => {
    const list = tests => ({ QIVVERA_TESTS: JSON.stringify(tests) });
    const cases = [
      [{ QIVVERA_APP_SHA: 'main' }, /full 40-character commit/],
      [{ QIVVERA_RUN_ID: 'x; rm -rf' }, /run id/],
      [{ GITHUB_SHA: 'd'.repeat(40) }, /newer commit than the plan/],
      [{ QIVVERA_TESTS: 'not json' }, /could not be read/],
      [list([]), /Between 1 and 50/],
      [list(Array.from({ length: 51 }, (_, i) => ({ path: 'a.ts', line: i + 1 }))), /Between 1 and 50/],
      ...['/etc/passwd', '../x.ts', 'a/../b.ts', 'a//b.ts', './a.ts', 'a\nb.ts', 'a\\b.ts', '', 7].map(path => [list([{ path, line: 1 }]), /invalid file name/]),
      ...[0, -1, 1.5, '3', null].map(line => [list([{ path: 'a.ts', line }]), /invalid line/]),
      [list([PASSES, PASSES]), /twice/],
    ];
    await Promise.all(cases.map(async ([env, reason]) => {
      const w = await workspace(t, { base: 'http://127.0.0.1:1', tests: [PASSES], env });
      assert.equal((await w.node('tests.mjs', ['inputs'])).code, 1, JSON.stringify(env));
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

  test('a full run of long failures still fits into a check run', async t => {
    const many = Array.from({ length: 49 }, (_, i) => place('many', `long failure number ${i + 1} of the many tests that this file has`));
    const w = await workspace(t, { base: await application(t), tests: [ENVIRONMENT, ...many] });
    assert.equal((await w.node('tests.mjs', ['run'])).code, 0, w.problem());
    const { sent, text } = await publishTo(t, w);
    assert.ok(sent[0].body.output.text.length <= 65_000, String(sent[0].body.output.text.length));
    const facts = JSON.parse(text.evidence);
    assert.equal(facts.tests.length, 50);
    assert.ok(facts.tests.slice(1).every(x => x.errors[0].cut && x.errors[0].raisedBy.category === 'expect'), 'cut messages are marked, and what raised them is kept');
  });

  test('a problem reaches GitHub with its first reason', async t => {
    const w = await workspace(t, { base: 'http://127.0.0.1:1', tests: [{ ...PASSES, line: 1 }] });
    await w.node('tests.mjs', ['check']);
    await w.node('tests.mjs', ['problem', 'A later step failed.']);
    const { code, text, sent } = await publishTo(t, w);
    assert.equal(code, 0);
    assert.deepEqual(text, { kind: 'qivvera.verification-run/1', runId: RUN_ID, problem: 'Playwright finds no test at tests/outcomes.spec.ts:1. No test was run.' });
    assert.equal(sent[0].body.conclusion, 'neutral');
  });

  test('whatever else the first job hands over is reported as a problem, never as evidence', async t => {
    const facts = { kind: 'qivvera.verification-evidence/1', runId: RUN_ID, tests: [] };
    const cases = [
      [null, /ended without results \(cancelled\)/], ['{', /could not be read/], ['null', /something else/],
      [JSON.stringify({ ...facts, runId: 'another-run' }), /something else/], [JSON.stringify({ ...facts, kind: 'x' }), /something else/],
      [JSON.stringify({ ...facts, filler: 'x'.repeat(300_000) }), /more than expected/], [JSON.stringify({ ...facts, filler: 'x'.repeat(100_000) }), /too long for GitHub/],
    ];
    await Promise.all(cases.map(async ([handed, reason]) => {
      const w = await workspace(t, { base: 'http://127.0.0.1:1', tests: [PASSES] });
      if (handed !== null) writeFileSync(join(w.out, 'facts.json'), handed);
      const { code, text } = await publishTo(t, w, { env: { QIVVERA_TESTS_RESULT: 'cancelled' } });
      assert.equal(code, 0);
      assert.match(text.problem, reason);
      assert.equal('evidence' in text, false);
    }));
  });

  test('GitHub trouble is tried again; a refusal is not', async t => {
    const w = await workspace(t, { base: 'http://127.0.0.1:1', tests: [PASSES] });
    const recovers = await publishTo(t, w, { statuses: [502, 503] });
    assert.deepEqual([recovers.code, recovers.sent.length], [0, 3]);
    assert.equal(new Set(recovers.sent.map(s => JSON.stringify({ ...s.body, completed_at: '' }))).size, 1);
    const refused = await publishTo(t, w, { statuses: [403, 403] });
    assert.deepEqual([refused.code, refused.sent.length], [1, 1]);
    assert.doesNotMatch(refused.output, /job-token/);
  });
});
