/**
 * "Send all for review" (obligation workflow, Addendum V2.1): an Author sends every draft of an evaluation to the Policy
 * Authorities in one request, including the drafts the agents wrote. It is all or nothing, bound to the exact drafts the page
 * showed, and tells each Policy Authority once. These tests prove those rules through the real HTTP route and database.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { author } from './evaluation-http-fixture.mjs';
import { inReview } from './evaluation-agents-fixture.mjs';

const manual = (title = 'Audit every approval') => ({ title, statement: `${title}: every approval of a bank-account change writes an audit event.`, category: 'COMPLIANCE',
  verificationIntent: 'Approve a change; read the audit log.', acceptanceCriteria: ['An audit event names the approver'] });
const addManual = async (h, title) => {
  const added = await h.call(`/api/evaluations/${h.evaluationId}/obligations`, { method: 'POST', session: h.session, data: manual(title) });
  assert.equal(added.status, 201, added.text);
};
/** The drafts as the page would send them: every DRAFT with the version it was shown at. */
const shownDrafts = async h => (await h.view()).body.obligations.filter(o => o.reviewState === 'DRAFT').map(o => ({ id: o.id, version: o.version }));
const sendAll = (h, data, session = h.session, id = h.evaluationId) => h.call(`/api/evaluations/${id}/submit-for-review`, { method: 'POST', session, data });
const states = async h => (await h.view()).body.obligations.map(o => [o.title, o.reviewState]);
const events = async h => (await h.sql('SELECT kind FROM evaluation_events WHERE evaluation_id = $1 ORDER BY seq', [h.evaluationId])).map(r => r.kind);

test('send all / every draft goes to review together, the agents\' and the hand-made, and each Policy Authority gets one notice', async t => {
  const h = await inReview(t);
  await addManual(h, 'Audit every approval');
  await addManual(h, 'Alert on repeated refusals');
  const expected = await shownDrafts(h);
  assert.equal(expected.length, 3, 'one the agents wrote and two by hand');
  const authorNoticesBefore = (await h.notes(h.sessions.author)).notifications.length;   // the one told them the agents' drafts were ready

  const sent = await sendAll(h, { expected });
  assert.equal(sent.status, 200, sent.text);
  assert.deepEqual(sent.body, { submitted: 3, evaluationStatus: 'IN_REVIEW' });
  const view = (await h.view()).body;
  assert.deepEqual(view.obligations.map(o => o.reviewState), ['IN_REVIEW', 'IN_REVIEW', 'IN_REVIEW']);
  assert.deepEqual([view.evaluation.status, view.counts.DRAFT, view.counts.IN_REVIEW], ['IN_REVIEW', 0, 3]);
  assert.deepEqual(view.obligations.map(o => o.version), expected.map(e => e.version + 1), 'each went through the ordinary submit: one new version each');

  // One notice for the batch, to the Policy Authority; nobody else, and not the person who sent it.
  const mine = (await h.notes(h.sessions.authority)).notifications;
  assert.equal(mine.length, 1, 'one notice, not one per obligation');
  assert.equal(mine[0].kind, 'REVIEW_WAITING');
  assert.equal(mine[0].ref, h.evaluationId, 'it opens this evaluation\'s review page');
  assert.match(mine[0].message, new RegExp(`^3 obligations are waiting for your review for pull request #6, sent together by ${author.email.replace('.', '\\.')}\\. 1 came from the agents and 2 were written by hand\\.$`));
  assert.equal((await h.notes(h.sessions.author)).notifications.length, authorNoticesBefore, 'the person who sent them is told nothing new');
  assert.deepEqual((await h.notes(h.sessions.viewer)).notifications, []);
  assert.deepEqual((await h.notes(h.sessions.other)).notifications, []);

  // The history reads the same as three single submits, with one extra line for the batch.
  const kinds = await events(h);
  assert.equal(kinds.filter(k => k === 'OBLIGATION_SUBMIT').length, 3);
  assert.equal(kinds.filter(k => k === 'OBLIGATIONS_SUBMITTED').length, 1);
  const history = await h.sql("SELECT count(*) AS n FROM obligation_history WHERE action = 'SUBMIT' AND actor = $1", [author.email]);
  assert.equal(Number(history[0].n), 3);
});

test('send all / it can be sent only once: a repeat, or a page that is out of date, changes nothing (at most once)', async t => {
  const h = await inReview(t);
  await addManual(h);
  const expected = await shownDrafts(h);
  assert.equal((await sendAll(h, { expected })).status, 200);
  const before = { notices: (await h.notes(h.sessions.authority)).notifications.length, kinds: await events(h), shown: await states(h) };
  // The same request again (a lost response, a double click): refused, nothing sent twice.
  const again = await sendAll(h, { expected });
  assert.deepEqual([again.status, again.body.error], [409, 'NOTHING_TO_SUBMIT']);
  assert.deepEqual({ notices: (await h.notes(h.sessions.authority)).notifications.length, kinds: await events(h), shown: await states(h) }, before);
});

test('send all / the drafts must be exactly the ones the page showed: a changed, missing or extra obligation is refused with nothing sent', async t => {
  const h = await inReview(t);
  await addManual(h);
  const [first, second] = await shownDrafts(h);
  const untouched = await states(h);
  const noNotices = async () => assert.deepEqual((await h.notes(h.sessions.authority)).notifications, [], 'nothing was sent');
  const wrong = async (expected, why) => {
    const res = await sendAll(h, { expected });
    assert.deepEqual([res.status, res.body.error], [409, 'OBLIGATIONS_CHANGED'], why);
    assert.deepEqual(await states(h), untouched, why);
    await noNotices();
  };
  await wrong([first], 'the page missed one that is now a draft');
  await wrong([first, { ...second, version: second.version + 1 }], 'a version the page did not see');
  await wrong([first, second, { id: randomUUID(), version: 1 }], 'an obligation that is not a draft of this evaluation');
  await wrong([first, second, second], 'the same obligation twice');

  // Someone else changes one draft after the page loaded (here the Author submits it by itself): the old page cannot send it.
  const one = (await h.view()).body.obligations.find(o => o.id === first.id);
  assert.equal((await h.act(one, { action: 'SUBMIT', version: one.version }, h.session)).status, 200);
  const stale = await sendAll(h, { expected: [first, second] });
  assert.deepEqual([stale.status, stale.body.error], [409, 'OBLIGATIONS_CHANGED']);
  assert.deepEqual((await states(h)).map(s => s[1]).sort(), ['DRAFT', 'IN_REVIEW'], 'the one still a draft stayed a draft');
  // The page that reloaded sends only what is left.
  assert.equal((await sendAll(h, { expected: await shownDrafts(h) })).body.submitted, 1);
});

test('send all / one draft that cannot be submitted stops the whole send, with the ordinary reason and the obligation named', async t => {
  const h = await inReview(t);
  await addManual(h, 'Audit every approval');
  const expected = await shownDrafts(h);
  const bad = (await h.view()).body.obligations.find(o => o.title === 'Audit every approval');
  await h.sql("UPDATE obligations SET source_reference = '' WHERE id = $1", [bad.id]);
  const refused = await sendAll(h, { expected });
  assert.deepEqual([refused.status, refused.body.error], [400, 'SOURCE_REQUIRED'], 'the same code and status as submitting it alone');
  assert.match(refused.body.message, /^"Audit every approval": /, 'it says which obligation');
  assert.deepEqual((await states(h)).map(s => s[1]), ['DRAFT', 'DRAFT'], 'the good one was not sent either');
  assert.equal((await h.view()).body.evaluation.status, 'AWAITING_REVIEW');
  assert.deepEqual((await h.notes(h.sessions.authority)).notifications, []);
  assert.deepEqual((await events(h)).filter(k => ['OBLIGATION_SUBMIT', 'OBLIGATIONS_SUBMITTED'].includes(k)), [], 'no event for a send that did not happen');
});

test('send all / only an Author on the application can send; others, an unknown evaluation and a finished one are refused', async t => {
  const h = await inReview(t);
  const expected = await shownDrafts(h);
  assert.equal((await sendAll(h, { expected }, h.sessions.authority)).status, 403, 'a Policy Authority does not send for the Author');
  assert.equal((await sendAll(h, { expected }, h.sessions.viewer)).status, 403);
  assert.equal((await sendAll(h, { expected }, h.sessions.other)).status, 403, 'no role on this application');
  assert.deepEqual([(await sendAll(h, { expected }, h.session, randomUUID())).status], [404]);
  assert.equal((await sendAll(h, { expected: 'all' })).body.error, 'INVALID_FIELD');
  assert.equal((await sendAll(h, { expected: [{ id: 5, version: 1 }] })).body.error, 'INVALID_FIELD');
  assert.equal((await sendAll(h, { expected, criticality: 'HIGH' })).body.error, 'UNKNOWN_FIELD', 'nothing but the drafts the page showed is accepted');
  assert.deepEqual(await states(h), [['Self-approval refused', 'DRAFT']]);
  await h.call(`/api/evaluations/${h.evaluationId}/cancel`, { method: 'POST', session: h.session, data: {} });
  assert.equal((await sendAll(h, { expected })).body.error, 'EVALUATION_NOT_IN_REVIEW');
});

test('send all / a question the authority asked is not answered by a bulk send, and nothing is sent when no draft is left', async t => {
  const h = await inReview(t);
  const [o] = (await h.view()).body.obligations;
  assert.equal((await h.act(o, { action: 'SUBMIT', version: o.version }, h.session)).status, 200);
  const sent = (await h.view()).body.obligations[0];
  assert.equal((await h.act(sent, { action: 'REQUEST_CLARIFICATION', version: sent.version, rationale: 'Does this include admins?' }, h.sessions.authority)).status, 200);
  assert.equal((await h.view()).body.obligations[0].reviewState, 'CLARIFICATION_REQUIRED');
  const before = (await h.notes(h.sessions.authority)).notifications.length;
  // Only an Author's own answer (a single submit) answers it. With nothing else in draft, there is nothing to send.
  const none = await sendAll(h, { expected: [] });
  assert.deepEqual([none.status, none.body.error], [409, 'NOTHING_TO_SUBMIT']);
  // A new draft appears. A page that counted the question as a draft is out of date, not a send.
  await addManual(h);
  const [fresh] = await shownDrafts(h);
  const asDraft = await sendAll(h, { expected: [{ id: sent.id, version: sent.version }, fresh] });
  assert.deepEqual([asDraft.status, asDraft.body.error], [409, 'OBLIGATIONS_CHANGED']);
  // The new draft goes alone; the question stays open and nobody is told it was answered.
  assert.equal((await sendAll(h, { expected: [fresh] })).body.submitted, 1);
  assert.deepEqual((await h.view()).body.obligations.map(x => x.reviewState), ['CLARIFICATION_REQUIRED', 'IN_REVIEW']);
  const notes = (await h.notes(h.sessions.authority)).notifications;
  assert.equal(notes.length, before + 1);
  assert.equal(notes.filter(n => n.kind === 'CLARIFICATION_ANSWERED').length, 0);
});

test('send all / with no Policy Authority on the application it still moves the drafts, and nobody is told (the page warns the Author)', async t => {
  const h = await inReview(t);
  await h.sql("DELETE FROM application_roles WHERE application_id = $1 AND role = 'POLICY_AUTHORITY'", [h.appId]);
  assert.deepEqual((await h.view()).body.reviewers, { policyAuthorities: 0 });
  assert.equal((await sendAll(h, { expected: await shownDrafts(h) })).status, 200);
  assert.equal((await h.view()).body.counts.IN_REVIEW, 1);
  assert.deepEqual((await h.notes(h.sessions.authority)).notifications, []);
});

test('send all / two sends at the same moment (a double click) send once: one succeeds, the other is refused, one notice', async t => {
  const h = await inReview(t);
  await addManual(h);
  const expected = await shownDrafts(h);
  const both = await Promise.all([sendAll(h, { expected }), sendAll(h, { expected })]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409], both.map(r => r.text).join(' | '));
  assert.equal(both.find(r => r.status === 409).body.error, 'NOTHING_TO_SUBMIT', 'the second waited for the first, then found nothing left');
  assert.deepEqual((await states(h)).map(s => s[1]), ['IN_REVIEW', 'IN_REVIEW']);
  assert.equal((await h.notes(h.sessions.authority)).notifications.length, 1);
  assert.equal((await events(h)).filter(k => k === 'OBLIGATIONS_SUBMITTED').length, 1);
});
