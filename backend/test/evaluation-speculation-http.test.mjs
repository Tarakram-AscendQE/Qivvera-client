/**
 * An Author handles the ideas the agents speculated (spec/obligation-workflow/SPEC-speculated-obligations.md): dismiss with a
 * reason here; submit to the Policy Authority in the next task. An idea is a saved, validated record, never an obligation, until
 * an Author submits it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { author } from './evaluation-http-fixture.mjs';
import { inReview, idea } from './evaluation-agents-fixture.mjs';

const REASON = 'Out of scope for this pull request; the payments work covers it.';
const droppedByCode = fact => idea(fact, 'Duplicate idea', { verdict: 'DROP', droppedBy: 'CODE', dropReason: 'The same statement as another idea.',
  criticReason: undefined, criticChecked: undefined, criticConcern: undefined });
const withIdeas = t => inReview(t, { speculations: fact => [idea(fact, 'Idea A'), idea(fact, 'Idea B'), droppedByCode(fact)] });
const dismissal = (h, sid, data, session = h.session, evaluationId = h.evaluationId) =>
  h.call(`/api/evaluations/${evaluationId}/speculations/${sid}/dismiss`, { method: 'POST', session, data });
const ideas = async h => (await h.view()).body.speculations;
const byTitle = (list, title) => list.find(i => i.title === title);

test('dismiss HTTP / only an Author on the application dismisses, with a reason of 10 to 2000 characters, an idea that is still proposed', async t => {
  const h = await withIdeas(t);
  const a = byTitle(await ideas(h), 'Idea A'), dropped = byTitle(await ideas(h), 'Duplicate idea');
  assert.deepEqual([a.status, dropped.status], ['PROPOSED', 'DROPPED']);
  // Everyone but an Author is refused with today's codes, and the idea stays as it was. (null, not undefined: undefined would take the default session.)
  for (const [who, session, status] of [['a Policy Authority', h.sessions.authority, 403], ['a Viewer', h.sessions.viewer, 403],
    ['someone with no role here', h.sessions.other, 403], ['nobody signed in', null, 401]])
    assert.equal((await dismissal(h, a.id, { reason: REASON }, session)).status, status, who);
  // The reason is required and sized; nothing else may be sent (no status, no decider).
  for (const [data, error] of [[{}, 'INVALID_FIELD'], [{ reason: 'too short' }, 'INVALID_FIELD'], [{ reason: '   ' }, 'INVALID_FIELD'],
    [{ reason: 'x'.repeat(2001) }, 'INVALID_FIELD'], [{ reason: REASON, status: 'SUBMITTED' }, 'UNKNOWN_FIELD'], [{ reason: REASON, decidedBy: 'someone@example.test' }, 'UNKNOWN_FIELD']]) {
    const refused = await dismissal(h, a.id, data);
    assert.deepEqual([refused.status, refused.body.error], [400, error], JSON.stringify(data).slice(0, 50));
  }
  // Not an id (the router does not know such a path), and an id that is nobody's.
  const notAnId = await dismissal(h, 'not-an-id', { reason: REASON });
  assert.deepEqual([notAnId.status, notAnId.body.error], [404, 'NOT_FOUND']);
  const missing = await dismissal(h, randomUUID(), { reason: REASON });
  assert.deepEqual([missing.status, missing.body.error], [404, 'SPECULATION_NOT_FOUND']);
  // A dropped idea was never offered to the Author: it cannot be dismissed (or submitted) either.
  const notOffered = await dismissal(h, dropped.id, { reason: REASON });
  assert.deepEqual([notOffered.status, notOffered.body.error], [409, 'SPECULATION_NOT_PROPOSED']);
  assert.deepEqual((await ideas(h)).map(i => i.status).sort(), ['DROPPED', 'PROPOSED', 'PROPOSED']);
  assert.deepEqual(await h.sql("SELECT kind FROM evaluation_events WHERE evaluation_id = $1 AND kind = 'SPECULATION_DISMISSED'", [h.evaluationId]), []);
});

test('dismiss HTTP / a dismissal records who and why, creates nothing and tells nobody, and cannot be repeated or undone', async t => {
  const h = await withIdeas(t);
  const a = byTitle(await ideas(h), 'Idea A');
  const before = { author: (await h.notes(h.session)).notifications, authority: (await h.notes(h.sessions.authority)).notifications };
  const obligationsBefore = (await h.sql('SELECT count(*)::int AS n FROM obligations'))[0].n;
  const done = await dismissal(h, a.id, { reason: `  ${REASON}  ` });
  assert.deepEqual([done.status, done.body], [200, { ok: true }], done.text);
  const view = (await h.view()).body;
  const dismissed = byTitle(view.speculations, 'Idea A');
  assert.deepEqual([dismissed.status, dismissed.decidedBy, dismissed.note, dismissed.obligationId], ['DISMISSED', author.email, REASON, null]);
  assert.ok(dismissed.decidedAt);
  // The idea's own words, and the Critic's, are exactly as they were saved.
  assert.deepEqual({ ...dismissed, status: a.status, decidedBy: null, decidedAt: null, note: null }, a);
  // The other idea is untouched. No obligation, no draft, no notice to anyone.
  assert.equal(byTitle(view.speculations, 'Idea B').status, 'PROPOSED');
  assert.deepEqual([view.obligations.length, view.counts.DRAFT], [1, 1]);
  assert.equal((await h.sql('SELECT count(*)::int AS n FROM obligations'))[0].n, obligationsBefore);
  assert.deepEqual({ author: (await h.notes(h.session)).notifications, authority: (await h.notes(h.sessions.authority)).notifications }, before);
  // One event: who and which idea, never the reason's text.
  const events = await h.sql("SELECT message FROM evaluation_events WHERE evaluation_id = $1 AND kind = 'SPECULATION_DISMISSED'", [h.evaluationId]);
  assert.equal(events.length, 1);
  assert.match(events[0].message, new RegExp(`Idea A.*${author.email}`));
  assert.ok(!events[0].message.includes('payments work'));
  // A second dismissal is refused and the first reason stays; nothing changes the row afterwards.
  const again = await dismissal(h, a.id, { reason: 'A different reason that should never be saved.' });
  assert.deepEqual([again.status, again.body.error], [409, 'SPECULATION_NOT_PROPOSED']);
  assert.equal(byTitle(await ideas(h), 'Idea A').note, REASON);
  assert.equal((await h.sql("SELECT count(*)::int AS n FROM evaluation_events WHERE evaluation_id = $1 AND kind = 'SPECULATION_DISMISSED'", [h.evaluationId]))[0].n, 1);
});

test('dismiss HTTP / two dismissals at the same moment give one decision and one event', async t => {
  const h = await withIdeas(t);
  const a = byTitle(await ideas(h), 'Idea A');
  const results = await Promise.all(['First reason, long enough to be accepted.', 'Second reason, long enough to be accepted.'].map(reason => dismissal(h, a.id, { reason })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(results.find(r => r.status === 409).body.error, 'SPECULATION_NOT_PROPOSED');
  const winner = results.findIndex(r => r.status === 200);
  assert.equal(byTitle(await ideas(h), 'Idea A').note, ['First reason, long enough to be accepted.', 'Second reason, long enough to be accepted.'][winner]);
  assert.equal((await h.sql("SELECT count(*)::int AS n FROM evaluation_events WHERE evaluation_id = $1 AND kind = 'SPECULATION_DISMISSED'", [h.evaluationId]))[0].n, 1);
});

test('dismiss HTTP / an idea is found only through its own evaluation, and nothing is dismissed once the evaluation is finished', async t => {
  const h = await withIdeas(t);
  const a = byTitle(await ideas(h), 'Idea A');
  // A second evaluation of the same application, finished, with its own copy of an idea.
  const other = randomUUID(), copy = randomUUID();
  await h.sql(`INSERT INTO evaluations (id, application_id, change_id, revision_id, repository_id, repository, pull_number, pr_title, pr_url, head_sha, base_sha, status,
    llm_model, embedding_model, ai_consent_id, requested_by, request_key, created_at, updated_at, finished_at)
    SELECT $1, application_id, change_id, revision_id, repository_id, repository, pull_number, pr_title, pr_url, head_sha, base_sha, 'CANCELLED',
    llm_model, embedding_model, ai_consent_id, requested_by, 'otherrequestkey1', created_at, updated_at, updated_at FROM evaluations WHERE id = $2`, [other, h.evaluationId]);
  await h.sql(`INSERT INTO speculated_obligations (id, evaluation_id, title, statement, category, suggested_severity, verification_intent, acceptance_criteria, affected_components,
    affected_apis, proposer_reasoning, to_confirm, basis_fact_ids, critic_reason, critic_concern, critic_checked, status, created_at)
    SELECT $1, $2, title, statement, category, suggested_severity, verification_intent, acceptance_criteria, affected_components, affected_apis, proposer_reasoning,
    to_confirm, basis_fact_ids, critic_reason, critic_concern, critic_checked, status, created_at FROM speculated_obligations WHERE id = $3`, [copy, other, a.id]);
  const wrongDoor = await dismissal(h, copy, { reason: REASON });
  assert.deepEqual([wrongDoor.status, wrongDoor.body.error], [404, 'SPECULATION_NOT_FOUND']);
  assert.equal((await h.sql('SELECT status FROM speculated_obligations WHERE id = $1', [copy]))[0].status, 'PROPOSED');
  // Cancelled while an Author is on the page: refused, and the idea stays proposed for the record.
  assert.equal((await h.call(`/api/evaluations/${h.evaluationId}/cancel`, { method: 'POST', session: h.session, data: {} })).status, 200);
  const finished = await dismissal(h, a.id, { reason: REASON });
  assert.deepEqual([finished.status, finished.body.error], [409, 'EVALUATION_NOT_IN_REVIEW']);
  assert.equal((await h.sql('SELECT status FROM speculated_obligations WHERE id = $1', [a.id]))[0].status, 'PROPOSED');
  // An evaluation that is not there.
  assert.equal((await dismissal(h, a.id, { reason: REASON }, h.session, randomUUID())).body.error, 'EVALUATION_NOT_FOUND');
});
