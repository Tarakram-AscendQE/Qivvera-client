/**
 * The execution worker's round (server/execution/worker.mjs) and its log, with stand-ins for the containers and the queue: what is stored for
 * each way a run can end. The real queue is in run-queue.test.mjs, real containers in docker/.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { RunProblem, RunStopped } from '../server/execution/commands.mjs';
import { LOG_LIMIT, cleaned, createRunLog } from '../server/execution/run-log.mjs';
import { onlyWorkerFor } from '../server/execution/one-worker.mjs';
import { workOnce } from '../server/execution/worker.mjs';

const away = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
/** A queue with one run. `renew` answers each renewal; what is stored is kept in `stored`. */
function queueWith({ renew = () => ({ cancelled: false }), finish = () => ({ status: 'COMPLETED', notice: null }), fail = () => true } = {}) {
  const stored = [], beats = [];
  return { stored, beats, claim: async () => ({ lease: 'the-lease', job: { runId: 'run-00000001' } }),
    renew: async beat => { beats.push(beat); return renew(beat, beats.length); },
    finish: async input => { const answer = await finish(input); stored.push(['finish', input]); return answer; },
    fail: async input => { const answer = await fail(input); stored.push(['fail', input]); return answer; } };
}
const round = (queue, run, over = {}) => workOnce({ queue, workerId: 'worker-0001', folder: '/nowhere', repositories: {}, containersFor: () => ({}), beatMs: 15, run, ...over });
/** A run that goes on until it is told to stop, as runTests ends then. */
const untilStopped = async (job, { signal, report, log }) => { await report('Running the tests'); log('some output'); await sleep(5000, undefined, { signal }).catch(() => {}); if (signal.aborted) throw new RunStopped('stopped'); return { facts: 'too late', images: {} }; };

test('WORKER / the stages and the log are recorded as they come, and the results are stored with them', async () => {
  const queue = queueWith();
  const done = await round(queue, async (job, { report, log, folder }) => {
    assert.equal(folder, '/nowhere/runs/run-00000001');
    await report('Getting the code'); log('cloned\n');
    await report('Running the tests'); log('1 passed\n');
    return { facts: '{"facts":1}', images: { app: 'x' } };
  });
  assert.deepEqual(done, { worked: true, runId: 'run-00000001', status: 'COMPLETED' });
  assert.deepEqual(queue.beats.slice(0, 2).map(b => [b.step, b.log]), [['Getting the code', ''], ['Running the tests', 'cloned']]);
  assert.deepEqual(queue.stored, [['finish', { runId: 'run-00000001', lease: 'the-lease', facts: '{"facts":1}', images: { app: 'x' }, log: 'cloned\n1 passed' }]]);
  const after = queue.beats.length;
  await sleep(60);
  assert.equal(queue.beats.length, after, 'nothing is renewed after the end');
});

test('WORKER / nothing waits, or the run could not be prepared', async () => {
  const never = () => assert.fail('nothing to run');
  assert.deepEqual(await round({ claim: async () => null }, never), { worked: false });
  assert.deepEqual(await round({ claim: async () => ({ ended: 'run-00000002' }) }, never), { worked: true, runId: 'run-00000002', status: 'NO_RESULTS' });
});

test('WORKER / a run that cannot go on ends with its reason; an unexpected fault says so without its details', async () => {
  const queue = queueWith(), said = [];
  assert.equal((await round(queue, async (_, { log }) => { log('npm ci\n'); throw new RunProblem('The application could not be built.', { log: 'missing module' }); })).status, 'NO_RESULTS');
  assert.deepEqual([queue.stored[0][1].message, queue.stored[0][1].log], ['The application could not be built.', 'npm ci\n\nmissing module']);
  await round(queue, async () => { throw new TypeError('x of undefined at /home/somebody'); }, { report: (what, error) => said.push([what, error.message]) });
  assert.match(queue.stored[1][1].message, /^Something went wrong in the execution worker/);
  assert.deepEqual(said, [['RUN_BROKE', 'x of undefined at /home/somebody']], 'the operator sees it');
});

test('WORKER / it stops when the run is cancelled, takes too long, or the worker has to stop', async () => {
  const cancelled = queueWith({ renew: (_, n) => ({ cancelled: n > 2 }) });
  await round(cancelled, untilStopped);
  assert.match(cancelled.stored[0][1].message, /cancelled/);
  const long = queueWith();
  await round(long, untilStopped, { limitMs: 40 });
  assert.match(long.stored[0][1].message, /longer than 30 minutes/);
  const stopping = new AbortController(), stopped = queueWith();
  setTimeout(() => stopping.abort(), 30);
  await round(stopped, untilStopped, { stopping: stopping.signal });
  assert.match(stopped.stored[0][1].message, /worker was stopped/);
  const already = queueWith();
  await round(already, () => assert.fail('it must not begin'), { stopping: AbortSignal.abort() });
  assert.match(already.stored[0][1].message, /worker was stopped/, 'a run taken at that very moment does not stay behind');
});

test('WORKER / results that exist are stored although the run was cancelled in the meantime', async () => {
  const queue = queueWith({ renew: () => ({ cancelled: true }) });
  assert.equal((await round(queue, async (_, { report }) => { await report('Saving the results'); return { facts: 'the facts', images: {} }; })).status, 'COMPLETED');
  assert.equal(queue.stored[0][0], 'finish');
});

test('WORKER / without the lease it stops and stores nothing', async () => {
  const queue = queueWith({ renew: () => null });
  assert.equal((await round(queue, untilStopped)).status, 'LEASE_LOST');
  assert.deepEqual(queue.stored, []);
  assert.equal((await round(queueWith({ finish: () => null }), async () => ({ facts: 'x', images: {} }))).status, 'LEASE_LOST');
  assert.equal((await round(queueWith({ fail: () => false }), async () => { throw new RunProblem('x'); })).status, 'LEASE_LOST');
});

test('WORKER / the database is away for a moment: the run goes on, and its results are stored once it is back', async () => {
  let asked = 0;
  const queue = queueWith({ renew: (_, n) => { if (n < 4) throw away(); return { cancelled: false }; }, finish: () => { if (++asked < 3) throw away(); return { status: 'COMPLETED', notice: null }; } });
  assert.equal((await round(queue, async (_, { report }) => { await report('Running the tests'); await sleep(80); return { facts: 'x', images: {} }; })).status, 'COMPLETED');
  assert.deepEqual([asked, queue.stored.length], [3, 1]);
});

test('WORKER / results the database refuses end the run instead of leaving it open', async () => {
  const queue = queueWith({ finish: () => { throw Object.assign(new Error('invalid input syntax for type json'), { code: '22P02' }); } });
  assert.equal((await round(queue, async () => ({ facts: 'x', images: {} }))).status, 'NO_RESULTS');
  assert.match(queue.stored[0][1].message, /could not be stored/);
});

test('WORKER / the log is plain, masked and never longer than what can be stored', () => {
  assert.equal(cleaned('\u001b[32mok\u001b[0m\r\n10%\r50%\r100%\nend\u0000\u0007 \ud800'), 'ok\n100%\nend \ufffd');
  assert.equal(cleaned('paid to 123456789012, order 12345'), 'paid to **** 9012, order 12345');
  assert.equal(cleaned('ghp_' + 'a'.repeat(36) + ' github_pat_' + 'B1_'.repeat(20) + ' Authorization: Bearer ' + 'c'.repeat(30) + ' postgres://qivvera:s3cret@database:5432/x'),
    'ghp_*** github_pat_*** Authorization: Bearer *** postgres://qivvera:***@database:5432/x');
  const log = createRunLog();
  for (let i = 0; i < 40_000; i++) log.add(`line ${i} of a very long log\n`);
  const text = log.text();
  assert.ok(text.length <= LOG_LIMIT, String(text.length));
  assert.match(text, /^\(only the end is kept\)\nline \d+ of a very long log\n/);
  assert.match(text, /line 39999 of a very long log$/);
});

test('WORKER / one worker for one folder, and the folder is free again when it ends', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'one-worker-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const release = await onlyWorkerFor(folder);
  assert.equal(await onlyWorkerFor(folder), null);
  const other = await onlyWorkerFor(folder + '-other');
  assert.ok(other);
  await other(); await release();
  const again = await onlyWorkerFor(folder);
  assert.ok(again);
  await again();
});
