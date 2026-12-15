/**
 * An Author handles the ideas the agents speculated (spec/obligation-workflow/SPEC-speculated-obligations.md): dismiss with a
 * reason here; submit to the Policy Authority in the next task. An idea is a saved, validated record, never an obligation, until
 * an Author submits it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { author, authority } from './evaluation-http-fixture.mjs';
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

// --- submit: an Author sends one idea to the Policy Authority, in one transaction ---

const NOTE = 'The change adds approval links; the Policy Authority should say how long one lives.';
const submission = (h, sid, data, session = h.session, evaluationId = h.evaluationId) =>
  h.call(`/api/evaluations/${evaluationId}/speculations/${sid}/submit`, { method: 'POST', session, data });
const count = async (h, sql, params = []) => (await h.sql(`SELECT count(*)::int AS n FROM ${sql}`, params))[0].n;
const waiting = async (h, session) => (await h.notes(session)).notifications.filter(n => n.kind === 'REVIEW_WAITING');
const events = (h, kind) => h.sql('SELECT message FROM evaluation_events WHERE evaluation_id = $1 AND kind = $2', [h.evaluationId, kind]);

test('submit HTTP / only an Author on the application submits, with a note of 10 to 2000 characters, an idea that is still proposed; a refusal creates nothing', async t => {
  const h = await withIdeas(t);
  const a = byTitle(await ideas(h), 'Idea A'), dropped = byTitle(await ideas(h), 'Duplicate idea');
  const before = { obligations: await count(h, 'obligations'), proposed: await count(h, "activity WHERE action = 'OBLIGATION_PROPOSED'"), details: await count(h, 'obligation_details') };
  for (const [who, session, status] of [['a Policy Authority', h.sessions.authority, 403], ['a Viewer', h.sessions.viewer, 403],
    ['someone with no role here', h.sessions.other, 403], ['nobody signed in', null, 401]])
    assert.equal((await submission(h, a.id, { note: NOTE }, session)).status, status, who);
  // The note is required and sized. Nothing else may be sent: the model and the Author alike never set criticality, text or status here.
  for (const [data, error] of [[{}, 'INVALID_FIELD'], [{ note: 'too short' }, 'INVALID_FIELD'], [{ note: '   ' }, 'INVALID_FIELD'], [{ note: 'x'.repeat(2001) }, 'INVALID_FIELD'],
    [{ note: NOTE, criticality: 'CRITICAL' }, 'UNKNOWN_FIELD'], [{ note: NOTE, statement: 'Something else entirely.' }, 'UNKNOWN_FIELD'], [{ note: NOTE, status: 'SUBMITTED' }, 'UNKNOWN_FIELD']]) {
    const refused = await submission(h, a.id, data);
    assert.deepEqual([refused.status, refused.body.error], [400, error], JSON.stringify(data).slice(0, 50));
  }
  const missing = await submission(h, randomUUID(), { note: NOTE });
  assert.deepEqual([missing.status, missing.body.error], [404, 'SPECULATION_NOT_FOUND']);
  const notOffered = await submission(h, dropped.id, { note: NOTE });
  assert.deepEqual([notOffered.status, notOffered.body.error], [409, 'SPECULATION_NOT_PROPOSED']);
  assert.equal((await submission(h, a.id, { note: NOTE }, h.session, randomUUID())).body.error, 'EVALUATION_NOT_FOUND');
  assert.deepEqual({ obligations: await count(h, 'obligations'), proposed: await count(h, "activity WHERE action = 'OBLIGATION_PROPOSED'"), details: await count(h, 'obligation_details') }, before);
  assert.deepEqual((await ideas(h)).map(i => i.status).sort(), ['DROPPED', 'PROPOSED', 'PROPOSED']);
  assert.deepEqual([(await waiting(h, h.sessions.authority)).length, (await events(h, 'SPECULATION_SUBMITTED')).length], [0, 0]);
});

test('submit HTTP / one obligation, in review, marked speculated and carrying the Critic\'s words, with no fact behind it; the Policy Authority is told, and its decision tells the Author', async t => {
  const h = await withIdeas(t);
  const a = byTitle(await ideas(h), 'Idea A');
  const authorNotesBefore = (await h.notes(h.session)).notifications;
  const done = await submission(h, a.id, { note: `  ${NOTE}  ` });
  assert.equal(done.status, 201, done.text);
  assert.deepEqual([Object.keys(done.body).sort(), done.body.evaluationStatus], [['evaluationStatus', 'obligationId'], 'IN_REVIEW']);
  const view = (await h.view()).body;
  assert.equal(view.evaluation.status, 'IN_REVIEW');
  assert.equal(view.obligations.length, 2, 'the generated draft and the speculated one');
  const o = view.obligations.find(x => x.id === done.body.obligationId);
  assert.deepEqual([o.origin, o.reviewState, o.criticality, o.proposedBy, o.facts], ['SPECULATED', 'IN_REVIEW', 'MEDIUM', author.email, []]);
  assert.deepEqual([o.title, o.statement, o.category, o.suggestedSeverity, o.verificationIntent, o.acceptanceCriteria, o.affectedComponents, o.affectedApis],
    [a.title, a.statement, a.category, a.suggestedSeverity, a.verificationIntent, a.acceptanceCriteria, a.affectedComponents, a.affectedApis]);
  assert.equal(o.sourceReference, `qivvera-speculation:${a.id}`);
  assert.equal(o.sourceVersion, (await h.sql('SELECT head_sha FROM evaluations WHERE id = $1', [h.evaluationId]))[0].head_sha);
  assert.deepEqual([o.lastAction.action, o.lastAction.actor, o.lastAction.rationale], ['SUBMIT', author.email, NOTE]);
  // What the Policy Authority sees beside it: the idea's reasoning and the Critic's words, copied from the saved idea, and the Author's note.
  assert.deepEqual({ ...o.speculation, submittedAt: null }, { id: a.id, proposerReasoning: a.proposerReasoning, criticReason: a.criticReason, criticConcern: a.criticConcern,
    criticChecked: a.criticChecked, toConfirm: a.toConfirm, note: NOTE, submittedBy: author.email, submittedAt: null });
  assert.ok(o.speculation.submittedAt);
  assert.equal(await count(h, 'obligation_facts WHERE obligation_id = $1', [o.id]), 0, 'no fact, quote or citation is made up for it');
  assert.equal(await count(h, 'obligation_details WHERE obligation_id = $1 AND candidate_id IS NULL', [o.id]), 1);
  // The idea is now the Author's decision, in the record.
  const after = byTitle(await ideas(h), 'Idea A');
  assert.deepEqual([after.status, after.obligationId, after.decidedBy, after.note], ['SUBMITTED', o.id, author.email, NOTE]);
  assert.equal(byTitle(await ideas(h), 'Idea B').status, 'PROPOSED');
  // One notice to the Policy Authority, saying what it is and who sent it; none to the person who acted; one event.
  const notices = await waiting(h, h.sessions.authority);
  assert.equal(notices.length, 1);
  assert.match(notices[0].message, /Idea A/);
  assert.match(notices[0].message, /speculated by an agent with no evidence/);
  assert.match(notices[0].message, new RegExp(author.email.replace('.', '\\.')));
  assert.equal(notices[0].ref, h.evaluationId);
  assert.deepEqual((await h.notes(h.session)).notifications, authorNotesBefore);
  const logged = await events(h, 'SPECULATION_SUBMITTED');
  assert.equal(logged.length, 1);
  assert.match(logged[0].message, new RegExp(`Idea A.*${author.email.replace('.', '\\.')}`));
  // The Policy Authority decides as on any obligation, and the Author is told in the speculated wording.
  const accepted = await h.act(o, { action: 'ACCEPT', version: o.version, rationale: 'Worth a stated lifetime; confirmed with the owners.' }, h.sessions.authority);
  assert.equal(accepted.status, 200, accepted.text);
  const told = (await h.notes(h.session)).notifications.find(n => n.kind === 'OBLIGATION_ACCEPTED');
  assert.match(told.message, /^Your speculated obligation "Idea A" was accepted/);
  // The submitting Author is the proposer and the last editor, so today's independence rule keeps them (or anyone who is also a Policy
  // Authority) from deciding on it: shown by making the Policy Authority the submitter of the second idea, who is then refused.
  assert.deepEqual(await h.sql('SELECT proposed_by, last_edited_by FROM obligation_workflow WHERE obligation_id = $1', [o.id]), [{ proposed_by: author.email, last_edited_by: author.email }]);
  const second = await submission(h, byTitle(await ideas(h), 'Idea B').id, { note: NOTE });
  assert.equal(second.status, 201, second.text);
  await h.sql('UPDATE obligation_workflow SET proposed_by = $1, last_edited_by = $1 WHERE obligation_id = $2', [authority.email, second.body.obligationId]);
  const own = (await h.view()).body.obligations.find(x => x.id === second.body.obligationId);
  const refusedOwn = await h.act(own, { action: 'ACCEPT', version: own.version, rationale: 'I submitted this one, so I should not decide it.' }, h.sessions.authority);
  assert.deepEqual([refusedOwn.status, refusedOwn.body.error], [403, 'INDEPENDENT_REVIEW_REQUIRED']);
  // The Author cannot decide on what they submitted, however they are signed in; and nothing here can be submitted twice.
  assert.equal((await h.act((await h.view()).body.obligations.find(x => x.id === o.id), { action: 'REJECT', version: o.version + 1, rationale: 'Changed my mind about it.' }, h.session)).status, 403);
  assert.equal((await submission(h, a.id, { note: NOTE })).body.error, 'SPECULATION_NOT_PROPOSED');
  assert.equal((await dismissal(h, a.id, { reason: REASON })).body.error, 'SPECULATION_NOT_PROPOSED');
});

test('submit HTTP / two submits at the same moment give one obligation, one notice and one event', async t => {
  const h = await withIdeas(t);
  const a = byTitle(await ideas(h), 'Idea A');
  const before = { obligations: await count(h, 'obligations'), proposed: await count(h, "activity WHERE action = 'OBLIGATION_PROPOSED'") };
  const results = await Promise.all([NOTE, `${NOTE} (second click)`].map(note => submission(h, a.id, { note })));
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  assert.equal(results.find(r => r.status === 409).body.error, 'SPECULATION_NOT_PROPOSED');
  assert.deepEqual({ obligations: await count(h, 'obligations'), proposed: await count(h, "activity WHERE action = 'OBLIGATION_PROPOSED'") },
    { obligations: before.obligations + 1, proposed: before.proposed + 1 });
  assert.equal(await count(h, 'obligation_details WHERE origin = $1', ['SPECULATED']), 1);
  assert.equal((await waiting(h, h.sessions.authority)).length, 1);
  assert.equal((await events(h, 'SPECULATION_SUBMITTED')).length, 1);
  // A dismissal and a submit at the same moment are the same: exactly one wins, and the record agrees with the winner.
  const b = byTitle(await ideas(h), 'Idea B');
  const [sub, dis] = await Promise.all([submission(h, b.id, { note: NOTE }), dismissal(h, b.id, { reason: REASON })]);
  assert.equal([sub, dis].filter(r => r.status === 409).length, 1, 'exactly one of them is refused');
  const won = sub.status === 201 ? 'SUBMITTED' : 'DISMISSED';
  assert.equal(won === 'SUBMITTED' ? dis.body.error : sub.body.error, 'SPECULATION_NOT_PROPOSED');
  assert.equal(byTitle(await ideas(h), 'Idea B').status, won);
  assert.equal(await count(h, 'obligation_details WHERE origin = $1', ['SPECULATED']), won === 'SUBMITTED' ? 2 : 1);
});

test('submit HTTP / a failure at any step leaves nothing behind, and a newer revision of the change refuses it', async t => {
  const h = await withIdeas(t);
  const a = byTitle(await ideas(h), 'Idea A');
  const snapshot = async () => ({ obligations: await count(h, 'obligations'), proposed: await count(h, "activity WHERE action = 'OBLIGATION_PROPOSED'"), details: await count(h, 'obligation_details'),
    notifications: await count(h, 'notifications'), submitted: (await events(h, 'SPECULATION_SUBMITTED')).length, status: (await h.view()).body.evaluation.status,
    ideas: (await ideas(h)).map(i => [i.id, i.status, i.obligationId]) });
  const before = await snapshot();
  // The last step (the notice) fails: the obligation, its details, the state change and the idea's decision all go with it.
  await h.sql(`CREATE FUNCTION test_refuse_speculated() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.kind = 'REVIEW_WAITING' AND NEW.message LIKE '%speculated by an agent%' THEN RAISE EXCEPTION 'TEST_NOTIFICATION_FAILURE'; END IF; RETURN NEW; END $$`);
  await h.sql('CREATE TRIGGER test_refuse_speculated BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION test_refuse_speculated()');
  const failed = await submission(h, a.id, { note: NOTE });
  assert.ok(failed.status >= 500, `the failure is not hidden (status ${failed.status})`);
  assert.deepEqual(await snapshot(), before);
  await h.sql('DROP TRIGGER test_refuse_speculated ON notifications');
  // The change moved to a newer revision while the Author was on the page.
  const newer = randomUUID();
  await h.sql(`INSERT INTO change_revisions (id, change_id, revision_number, parent_revision_id, source_revision, intent, producer, reason, created_by, created_at)
    SELECT $1, change_id, revision_number + 1, id, $2, intent, producer, 'A newer revision.', created_by, created_at FROM change_revisions
    WHERE id = (SELECT revision_id FROM evaluations WHERE id = $3)`, [newer, 'c'.repeat(40), h.evaluationId]);
  const stale = await submission(h, a.id, { note: NOTE });
  assert.deepEqual([stale.status, stale.body.error], [409, 'REVISION_CONFLICT']);
  assert.deepEqual(await snapshot(), before);
  await h.sql('DELETE FROM change_revisions WHERE id = $1', [newer]);
  // With nothing in the way the same submit works, so the refusals above were the only thing stopping it.
  assert.equal((await submission(h, a.id, { note: NOTE })).status, 201);
});

test('submit HTTP / a withdrawn speculated obligation stays marked, blocks the freeze and comes back the way every obligation does; nothing is submitted once the evaluation is finished', async t => {
  const h = await withIdeas(t);
  const a = byTitle(await ideas(h), 'Idea A'), b = byTitle(await ideas(h), 'Idea B');
  const obligation = async id => (await h.view()).body.obligations.find(x => x.id === id);
  // The generated draft is submitted and accepted first, so the speculated one is the only thing left undecided.
  const [generated] = (await h.view()).body.obligations;
  assert.equal((await h.act(generated, { action: 'SUBMIT', version: generated.version }, h.session)).status, 200);
  const sent = await obligation(generated.id);
  assert.equal((await h.act(sent, { action: 'ACCEPT', version: sent.version, rationale: 'Covers admins too; checked against VP-1.' }, h.sessions.authority)).status, 200);
  const done = await submission(h, a.id, { note: NOTE });
  assert.equal(done.status, 201, done.text);
  // The Author takes it back (today's rule): the Policy Authority is told, it is a draft again, and it is still the agents' idea.
  let o = await obligation(done.body.obligationId);
  assert.equal((await h.act(o, { action: 'WITHDRAW', version: o.version }, h.session)).status, 200);
  o = await obligation(done.body.obligationId);
  assert.deepEqual([o.reviewState, o.origin, o.speculation?.id, o.speculation?.note], ['DRAFT', 'SPECULATED', a.id, NOTE]);
  assert.equal(byTitle(await ideas(h), 'Idea A').status, 'SUBMITTED', 'the idea does not go back to proposed');
  const withdrawn = (await h.notes(h.sessions.authority)).notifications.filter(n => n.kind === 'OBLIGATION_WITHDRAWN');
  assert.equal(withdrawn.length, 1);
  assert.match(withdrawn[0].message, /the speculated obligation "Idea A"/);
  // A draft blocks the freeze, here and on the server.
  const authorityView = (await h.view(h.sessions.authority)).body;
  assert.equal(authorityView.canFreeze, false);
  const freeze = await h.call(`/api/evaluations/${h.evaluationId}/freeze`, { method: 'POST', session: h.sessions.authority,
    data: { rationale: 'Everything is decided; freezing it now.', expected: authorityView.obligations.map(x => ({ id: x.id, version: x.version })) } });
  assert.deepEqual([freeze.status, freeze.body.error], [409, 'SET_NOT_DECIDED']);
  // Submitted again the ordinary way: the same obligation, no second one, and the notice still says what it is.
  assert.equal((await h.act(o, { action: 'SUBMIT', version: o.version }, h.session)).status, 200);
  assert.equal((await obligation(o.id)).reviewState, 'IN_REVIEW');
  assert.equal(await count(h, 'obligation_details WHERE origin = $1', ['SPECULATED']), 1);
  assert.equal((await waiting(h, h.sessions.authority)).filter(n => /speculated by an agent with no evidence/.test(n.message)).length, 2);
  // Once the evaluation is finished nothing more is submitted, and the other idea stays proposed for the record.
  assert.equal((await h.call(`/api/evaluations/${h.evaluationId}/cancel`, { method: 'POST', session: h.session, data: {} })).status, 200);
  const finished = await submission(h, b.id, { note: NOTE });
  assert.deepEqual([finished.status, finished.body.error], [409, 'EVALUATION_NOT_IN_REVIEW']);
  assert.equal(byTitle(await ideas(h), 'Idea B').status, 'PROPOSED');
});
