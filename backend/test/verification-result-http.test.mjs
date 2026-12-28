/**
 * The result of a verification (spec/verification-workflow/SPEC-disposition.md) over HTTP: when there is one, what it rests on, who sees
 * it, and when it is out of date. The rules themselves are in result-rules.test.mjs; the cross-tenant negative is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { author, author2 } from './evaluation-http-fixture.mjs';
import { leaks } from './evaluation-fakes.mjs';
import { key } from './policy-mapping-fixture.mjs';
import { H1 } from './evaluation-agents-fixture.mjs';
import { COMMIT, result } from './coverage-fixture.mjs';
import { ran } from './github-actions-fixture.mjs';
import { PLANNED, ENVIRONMENT, SUGGESTED, approved, brokenRule, evidence, github, refused } from './verification-run-fixture.mjs';
import { canonical, digestOf } from '../server/evaluation/freeze.mjs';

const failing = [ran(PLANNED, 'failed', [brokenRule]), ran(ENVIRONMENT), ran(SUGGESTED)], passing = [ran(PLANNED), ran(ENVIRONMENT), ran(SUGGESTED)];
async function verified(t, options) {
  const h = await approved(t, options);
  const results = async (session = h.session) => (await h.call(`/api/frozen-sets/${h.set.id}/results`, { session })).body;
  const one = (id, session = h.session) => h.call(`/api/verification-results/${id}`, { session });
  const notes = async (session, kind) => (await h.notes(session)).notifications.filter(n => n.kind === kind);
  /** What only the database's owner could do: a stored row changed behind the triggers. */
  const tamper = async (table, sql, params) => { await h.sql(`ALTER TABLE ${table} DISABLE TRIGGER USER`); await h.sql(sql, params); await h.sql(`ALTER TABLE ${table} ENABLE TRIGGER USER`); };
  return { ...h, results, one, notes, tamper };
}
const verdict = r => [r.latest?.body.disposition, r.latest?.body.code];

test('result HTTP / a failed check gives NOT READY, with everything it rests on, for every role', async t => {
  const h = await verified(t);
  assert.deepEqual([(await h.results()).latest, (await h.results()).none.code], [null, 'NO_RUN']);
  const run = await h.finished(failing);
  const seen = await h.results(), { latest } = seen, { body } = latest;
  assert.deepEqual([seen.none, latest.number, latest.staleReason, latest.damaged, ...verdict(seen)], [null, 1, null, false, 'NOT_READY', 'VIOLATED']);
  assert.equal(body.headline, '1 of 1 obligation is broken.');
  assert.deepEqual([body.format, body.rules, body.pins.headSha, body.pins.automationCommit, body.pins.frozenSetId], ['qivvera-verification-result/1', 2, H1, COMMIT, h.set.id]);
  assert.deepEqual([body.plan.id, body.plan.version, body.plan.digest, body.plan.approvedBy], [h.plan.id, 1, h.plan.digest, author.email]);
  const [stored] = await h.sql('SELECT sha256 FROM verification_evidence WHERE run_id = $1', [run.id]);
  assert.deepEqual([body.run.id, body.run.number, body.run.evidenceSha256], [run.id, 1, stored.sha256]);
  assert.deepEqual(body.items.map(i => [i.obligationId, i.state, i.why, i.failures.map(f => [f.runNumber, f.title])]), [[h.o.id, 'VIOLATED', 'FAILED', [[1, PLANNED.title]]]]);
  assert.match(body.items[0].failures[0].message, /Received: 200/);
  assert.equal(latest.digest, digestOf(body));
  const asked = github(h).length, rows = JSON.stringify(await h.sql('SELECT * FROM verification_results'));
  for (const who of ['authority', 'viewer']) assert.deepEqual(await h.results(h.sessions[who]), { ...seen, canAnswer: false, ask: null }, `${who} reads the same, and answers no question`);
  assert.deepEqual((await h.one(latest.id)).body, latest);
  assert.deepEqual([github(h).length, JSON.stringify(await h.sql('SELECT * FROM verification_results'))], [asked, rows], 'reading asks nobody and writes nothing');
  for (const path of [`/api/frozen-sets/${h.set.id}/results`, `/api/verification-results/${latest.id}`, `/api/verification-results/${latest.id}/export`])
    assert.equal((await h.call(path, { session: h.sessions.other })).status, 403, `${path}: no role on the application`);
  assert.deepEqual(leaks(JSON.stringify(seen)), []);
});

test('result HTTP / the download is the exact stored record: anyone can work out its digest again', async t => {
  const h = await verified(t);
  await h.finished(passing);
  const { latest } = await h.results();
  assert.deepEqual([latest.body.disposition, latest.body.code], ['READY', 'ALL_SUPPORTED']);
  const response = await fetch(`${h.base}/api/verification-results/${latest.id}/export`, { headers: { Cookie: h.sessions.viewer.cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-disposition'), `attachment; filename="qivvera-verification-result-${latest.id}.json"`);
  const file = await response.json();
  assert.deepEqual(file, { digest: latest.digest, body: latest.body });
  assert.equal(file.digest, `sha256:${createHash('sha256').update(canonical(file.body)).digest('hex')}`);
});

test('result HTTP / running again never turns a failure into READY, and the first result stays as it was', async t => {
  const h = await verified(t);
  await h.finished(failing);
  const first = (await h.results()).latest;
  await h.finished(passing);
  const seen = await h.results();
  assert.deepEqual([seen.latest.number, ...verdict(seen)], [2, 'NOT_READY', 'VIOLATED']);
  assert.deepEqual(seen.latest.body.items[0].failures.map(f => f.runNumber), [1]);
  assert.deepEqual(seen.latest.body.items[0].tests.map(x => x.outcome), ['PASSED'], 'and it says that the test passes now');
  assert.deepEqual(seen.history.map(r => [r.number, r.disposition, r.runNumber]), [[2, 'NOT_READY', 2], [1, 'NOT_READY', 1]]);
  const again = (await h.one(first.id)).body;
  assert.deepEqual([again.digest, again.body, again.staleReason], [first.digest, first.body, 'There is a newer result.']);
  for (const sql of ["UPDATE verification_results SET disposition = 'READY'", 'DELETE FROM verification_results']) await assert.rejects(h.sql(sql), /RESULT_IS_FINAL/, sql);
});

test('result HTTP / a trial, a failed run and a cancelled run have no result, and the database refuses one', async t => {
  const trial = await verified(t, { action: 'REMOVE' });
  const run = await trial.finished(passing);
  assert.equal(run.trial, true);
  const seen = await trial.results();
  assert.deepEqual([seen.latest, seen.none.code], [null, 'TRIAL']);
  assert.match(seen.none.message, /1 of 1 obligation has no policy/);
  const insert = (h, runId) => h.sql(`INSERT INTO verification_results (id, frozen_set_id, number, run_id, disposition, body, digest, created_at) VALUES ('forged-result', $1, 1, $2, 'READY', $3, $4, $5)`,
    [h.set.id, runId, canonical({ disposition: 'READY' }), digestOf({ disposition: 'READY' }), new Date().toISOString()]);
  await assert.rejects(insert(trial, run.id), /RESULT_NEEDS_A_COMPLETED_RUN/);

  const h = await verified(t);
  const failed = (await h.run()).body.run.id;
  h.hub.started(failed, { status: 'completed', conclusion: 'failure', updated_at: '2020-01-01T00:00:00Z' });
  assert.equal((await h.sync(failed)).run.status, 'FAILED');
  assert.deepEqual([(await h.results()).latest, (await h.results()).none.code], [null, 'NO_RUN']);
  await assert.rejects(insert(h, failed), /RESULT_NEEDS_A_COMPLETED_RUN/);
  assert.equal((await h.sql('SELECT count(*)::int AS n FROM verification_results'))[0].n, 0);
});

test('result HTTP / it goes out of date with the plan, the coverage check and the pull request, and stays readable', async t => {
  const changed = await verified(t);
  await changed.finished(passing);
  assert.equal((await changed.results()).latest.staleReason, null);
  assert.equal((await changed.post(`/api/plans/${changed.plan.id}/versions`, { requestKey: key(), digest: changed.plan.digest,
    changes: [{ op: 'SET_SUITE', path: SUGGESTED.path, startLine: SUGGESTED.startLine, included: false }] })).status, 201);
  const after = await changed.results();
  assert.deepEqual([after.latest.staleReason, ...verdict(after)], ['The plan has changed since.', 'READY', 'ALL_SUPPORTED']);

  const checked = await verified(t);
  await checked.finished(passing);
  const again = await checked.start();
  assert.equal((await checked.results()).latest.staleReason, null, 'a check that is still running changes nothing');
  assert.equal((await checked.internal(again.body.check.id, 'save', result(checked))).status, 200);
  const newer = await checked.results();
  assert.deepEqual([newer.latest.staleReason, ...verdict(newer)], ['Coverage was checked again.', 'READY', 'ALL_SUPPORTED']);

  const moved = await verified(t);
  await moved.finished(passing);
  moved.hub.head = 'e'.repeat(40);
  refused(await moved.run(), 409, 'PLAN_STALE');
  assert.match((await moved.results()).latest.staleReason, /newer commit on GitHub/);
});

test('result HTTP / a result that cannot be made never costs the run or its evidence', async t => {
  const h = await verified(t);
  const { id } = (await h.run()).body.run;
  h.hub.started(id, { status: 'completed', conclusion: 'success' });
  h.hub.published(id, evidence(id, failing));
  // The approved plan was damaged behind the triggers while the run was going.
  const good = (await h.sql('SELECT body FROM verification_plans WHERE id = $1', [h.plan.id]))[0].body;
  await h.tamper('verification_plans', "UPDATE verification_plans SET body = replace(body, 'RUN', 'GAP') WHERE id = $1", [h.plan.id]);
  await h.sync(id);
  await h.tamper('verification_plans', 'UPDATE verification_plans SET body = $2 WHERE id = $1', [h.plan.id, good]);
  const run = (await h.call(`/api/verification-runs/${id}`, { session: h.session })).body;
  assert.deepEqual([run.status, run.counts.failed], ['COMPLETED', 1], 'the run ended and its evidence is stored');
  const seen = await h.results();
  assert.deepEqual([seen.latest, seen.none.code], [null, 'NOT_MADE']);
  assert.match(seen.none.message, /Run the tests again/);
  await h.finished(passing);
  assert.deepEqual(verdict(await h.results()), ['NOT_READY', 'VIOLATED'], 'and the failure it found still counts in the next one');
});

test('result HTTP / a message with characters PostgreSQL cannot decode, such as half an emoji, still ends the run and gives its result', async t => {
  const h = await verified(t);
  const run = await h.finished([ran(PLANNED, 'failed', [{ ...brokenRule, message: 'Expected: 403\u0000 \ud83d', cut: true }]), ran(ENVIRONMENT), ran(SUGGESTED)]);
  assert.deepEqual([run?.status, run?.counts.failed], ['COMPLETED', 1]);
  const seen = await h.results();
  assert.deepEqual([...verdict(seen), seen.latest.body.items[0].failures[0].message], ['NOT_READY', 'VIOLATED', 'Expected: 403 \ufffd']);
});

test('result HTTP / missing evidence of an earlier run blocks READY, and the pages still open', async t => {
  const h = await verified(t);
  const first = await h.finished(failing);
  await h.tamper('verification_evidence', 'DELETE FROM verification_evidence WHERE run_id = $1', [first.id]);
  await h.finished(passing);
  const seen = await h.results();
  assert.deepEqual([...verdict(seen), seen.latest.body.damagedRuns], ['INDETERMINATE', 'EVIDENCE_DAMAGED', [1]]);
  const { history } = await h.runs();
  assert.deepEqual(history.map(r => [r.number, r.counts?.passed ?? null, /damaged or missing/.test(r.problem ?? '')]), [[2, 1, false], [1, null, true]]);
});

test('result HTTP / a stored result that no longer matches its digest is never shown as a result', async t => {
  const h = await verified(t);
  await h.finished(failing);
  const { id } = (await h.results()).latest;
  for (const { conname } of await h.sql("SELECT conname FROM pg_constraint WHERE conrelid = 'verification_results'::regclass AND contype = 'c'"))
    await h.sql(`ALTER TABLE verification_results DROP CONSTRAINT ${conname}`);
  await h.tamper('verification_results', "UPDATE verification_results SET disposition = 'READY', body = replace(body, 'NOT_READY', 'READY')");
  const { latest, history } = await h.results();
  assert.deepEqual([latest.damaged, latest.body, history[0].damaged, history[0].disposition], [true, null, true, null]);
  assert.deepEqual([(await h.one(id)).body.body], [null]);
  refused(await h.call(`/api/verification-results/${id}/export`, { session: h.session }), 409, 'RESULT_INTEGRITY_FAILED');
});

test('result HTTP / one result and one notice for each person, however many people look when the run ends', async t => {
  const h = await verified(t);
  await h.grant(author2, 'AUTHOR');
  await h.grant(author2, 'POLICY_AUTHORITY');
  const { id } = (await h.run()).body.run;
  h.hub.started(id, { status: 'completed', conclusion: 'success' });
  h.hub.published(id, evidence(id, failing));
  await h.sql('UPDATE verification_runs SET checked_at = NULL');
  await Promise.all([h.sync(id), h.sync(id, h.sessions.viewer), h.cancel(id)]);
  assert.equal((await h.sql('SELECT count(*)::int AS n FROM verification_results'))[0].n, 1);
  for (const session of [h.sessions.other, h.sessions.authority]) {
    const [note, ...more] = await h.notes(session, 'RESULT_READY');
    assert.deepEqual([note.ref, note.message, more.length], [h.set.id, 'Result 1 for pull request #6: NOT READY. 1 of 1 obligation is broken.', 0]);
    assert.equal((await h.notes(session, 'RUN_ENDED')).length, 0, 'the result says more than that the run ended');
  }
  assert.equal((await h.notes(h.sessions.viewer, 'RESULT_READY')).length, 0);
});
