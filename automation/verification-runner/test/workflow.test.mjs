/** The workflow file itself: GitHub can only run it once it is on the default branch, so what can be checked here is. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../files/.github/workflows/qivvera-verification.yml', import.meta.url), 'utf8'));
const { 'run-tests': tests, publish } = workflow.jobs;
const steps = [...tests.steps, ...publish.steps];

test('only the second job can write, and it installs nothing', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(tests.permissions, undefined);
  assert.deepEqual(publish.permissions, { contents: 'read', checks: 'write' });
  assert.equal(JSON.stringify(tests).includes('github.token'), false);
  assert.deepEqual(publish.steps.filter(s => s.run).map(s => s.run), ['node qivvera/publish.mjs']);
  assert.ok(steps.filter(s => s.uses?.startsWith('actions/checkout')).every(s => s.with['persist-credentials'] === false));
  assert.equal(JSON.stringify(steps).includes('cache'), false, 'nothing of the first job is kept for a later one');
});

test('it starts only from Qivvera, and a re-run on GitHub does nothing', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ['run_id', 'app_sha', 'automation_sha', 'tests']);
  assert.equal(workflow['run-name'], 'qivvera verification ${{ inputs.run_id }}');
  assert.equal(tests.if, 'github.run_attempt == 1');
  assert.equal(publish.if, 'always() && github.run_attempt == 1');
});

test('commands are valid shell and contain no expression', () => {
  for (const { run } of steps.filter(s => s.run)) {
    assert.equal(run.includes('${{'), false, run);
    const { status, stderr } = spawnSync('bash', ['-n'], { input: run, encoding: 'utf8' });
    assert.equal(status, 0, stderr);
  }
});

test('the whole run ends before Qivvera stops waiting for it (30 minutes)', () => {
  assert.ok(tests['timeout-minutes'] + publish['timeout-minutes'] < 30);
});
