/**
 * Authority review of an evaluation's obligations (obligation workflow, T27-T28): the evidence trail, today's review
 * rules under application roles, reasons, the authority's criticality, manual obligations and notifications.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { author, author2, authority, viewer } from './evaluation-http-fixture.mjs';
import { inReview, idea } from './evaluation-agents-fixture.mjs';

test('review HTTP / the evidence trail: obligations with their facts, exact quotes and evidence; flags and dropped candidates', async t => {
  const h = await inReview(t);
  const body = (await h.view()).body;
  assert.deepEqual([body.evaluation.status, body.obligations.length, body.counts.DRAFT, body.canFreeze], ['AWAITING_REVIEW', 1, 1, false]);
  const [o] = body.obligations;
  assert.deepEqual([o.title, o.origin, o.criticality, o.suggestedSeverity, o.reviewState, o.proposedBy], ['Self-approval refused', 'GENERATED', 'MEDIUM', 'CRITICAL', 'DRAFT', author.email]);
  assert.deepEqual(o.facts.map(f => [f.statement, f.citations.map(c => [c.label, c.quote, c.evidenceKind])]),
    [['Approval needs another person.', [['E1', 'The requester cannot approve.', 'JIRA_ISSUE']]]]);
  assert.deepEqual(body.dropped, [{ title: 'Duplicate', reason: 'Duplicate of C1.' }]);
  assert.equal((await h.view(h.sessions.viewer)).status, 200);
  assert.equal((await h.view(h.sessions.other)).status, 403);
  assert.equal((await h.call(`/api/evaluations/${randomUUID()}/review`, { session: h.session })).status, 404);
});

test('review HTTP / who can decide: the page says how many other Policy Authorities hold the application, counted as the notices are', async t => {
  const h = await inReview(t);
  // The fixture gives one account the Policy Authority role. Anyone else sees one; that person, counting only others, sees none.
  assert.deepEqual((await h.view()).body.reviewers, { policyAuthorities: 1 });
  assert.deepEqual((await h.view(h.sessions.viewer)).body.reviewers, { policyAuthorities: 1 });
  assert.deepEqual((await h.view(h.sessions.authority)).body.reviewers, { policyAuthorities: 0 }, 'the signed-in person is not counted: nobody else could decide');
  // A disabled account is not counted, because it would get no notice either.
  await h.sql("UPDATE workspace_users SET status = 'DISABLED' WHERE email = $1", [authority.email]);
  assert.deepEqual((await h.view()).body.reviewers, { policyAuthorities: 0 });
  await h.sql("UPDATE workspace_users SET status = 'ACTIVE' WHERE email = $1", [authority.email]);
  // The role on another application does not count here, and neither does the role being removed.
  await h.sql("DELETE FROM application_roles WHERE application_id = $1 AND role = 'POLICY_AUTHORITY'", [h.appId]);
  assert.deepEqual((await h.view()).body.reviewers, { policyAuthorities: 0 });
});

const droppedByCode = (fact, title) => idea(fact, title, { verdict: 'DROP', droppedBy: 'CODE', dropReason: 'The same statement as another idea.', criticReason: undefined, criticChecked: undefined, criticConcern: undefined });

test('review HTTP / speculation: kept ideas and the dropped list ride along, every role with read access sees them, and none is an obligation', async t => {
  const h = await inReview(t, { speculations: fact => [idea(fact, 'Approval links expire'), idea(fact, 'Receipts are archived', { criticConcern: undefined }), droppedByCode(fact, 'Approval links expire again')] });
  const body = (await h.view()).body;
  assert.deepEqual(body.speculation, { state: 'DONE', reason: null });
  // Ideas are not obligations: the obligation list, the draft count and the freeze check are as they were.
  assert.deepEqual([body.obligations.length, body.counts.DRAFT, body.canFreeze], [1, 1, false]);
  assert.equal(body.obligations[0].speculation, null, 'an evidence-backed obligation has no speculation');
  assert.deepEqual(body.speculations.map(s => [s.title, s.status, s.droppedBy]), [['Approval links expire', 'PROPOSED', null], ['Receipts are archived', 'PROPOSED', null],
    ['Approval links expire again', 'DROPPED', 'CODE']], 'in the order they were saved, dropped ones listed read only');
  const [first, second, third] = body.speculations;
  assert.deepEqual(Object.keys(first).sort(), ['acceptanceCriteria', 'affectedApis', 'affectedComponents', 'basisFacts', 'category', 'createdAt', 'criticChecked', 'criticConcern',
    'criticReason', 'decidedAt', 'decidedBy', 'dropReason', 'droppedBy', 'id', 'note', 'obligationId', 'proposerReasoning', 'statement', 'status', 'suggestedSeverity', 'title', 'toConfirm',
    'verificationIntent'], 'no confidence number, no status the model could have set');
  assert.deepEqual([first.statement, first.category, first.suggestedSeverity, first.acceptanceCriteria, first.affectedComponents], ['Approval links expire: an approval link stops working after 24 hours.',
    'SECURITY', 'LOW', ['The link is refused after 24 hours'], ['Payments']]);
  assert.deepEqual([first.proposerReasoning, first.toConfirm, first.criticReason, first.criticConcern, first.criticChecked, first.dropReason, first.decidedBy, first.obligationId],
    ['Changes that add approval links usually need a lifetime for them.', 'A policy that sets how long an approval link lives.', 'Plausible here: the change adds links, and nothing says how long they last.',
      'The 24 hours is a guess.', 'Searched the policies and tickets for link lifetimes and found none.', null, null, null]);
  assert.deepEqual(first.basisFacts, [{ id: h.fact, statement: 'Approval needs another person.', kind: 'REQUIREMENT' }], 'the facts that prompted it: context, never citations');
  assert.equal(second.criticConcern, '');
  assert.deepEqual([third.dropReason, third.criticReason, third.criticChecked], ['The same statement as another idea.', null, null]);
  // Read by every role with read access; an account with no role on the application still gets nothing.
  assert.deepEqual((await h.view(h.sessions.authority)).body.speculations, body.speculations);
  assert.deepEqual((await h.view(h.sessions.viewer)).body.speculations, body.speculations);
  assert.equal((await h.view(h.sessions.other)).status, 403);
  // Not in the Policy Authority's queue or notices: nothing was sent to them for ideas.
  assert.deepEqual((await h.notes(h.sessions.authority)).notifications, []);

  // A submitted idea shows on its obligation (the link is made by the submit; here the row is marked directly), a dismissed one stays listed with who and why.
  const [o] = body.obligations;
  await h.sql(`UPDATE speculated_obligations SET status = 'SUBMITTED', obligation_id = $1, decided_by = $2, decided_at = $3, note = $4 WHERE id = $5`,
    [o.id, author.email, '2026-12-15T10:00:00.000Z', 'Worth the Policy Authority\'s time.', first.id]);
  await h.sql(`UPDATE speculated_obligations SET status = 'DISMISSED', decided_by = $1, decided_at = $2, note = $3 WHERE id = $4`,
    [author.email, '2026-12-15T10:05:00.000Z', 'Not relevant to this change.', second.id]);
  const after = (await h.view()).body;
  assert.deepEqual(after.obligations[0].speculation, { id: first.id, proposerReasoning: first.proposerReasoning, criticReason: first.criticReason, criticConcern: first.criticConcern,
    criticChecked: first.criticChecked, toConfirm: first.toConfirm, note: 'Worth the Policy Authority\'s time.', submittedBy: author.email, submittedAt: '2026-12-15T10:00:00.000Z' });
  assert.deepEqual(after.speculations.map(s => [s.title, s.status, s.decidedBy, s.note, s.obligationId]), [['Approval links expire', 'SUBMITTED', author.email, 'Worth the Policy Authority\'s time.', o.id],
    ['Receipts are archived', 'DISMISSED', author.email, 'Not relevant to this change.', null], ['Approval links expire again', 'DROPPED', null, null, null]]);
});

test('review HTTP / speculation state: done, failed, switched off or not in this evaluation, and nothing unvalidated is ever shown', async t => {
  // An evaluation from before this module, or whose run never reached the speculation steps: no steps, nothing saved.
  const old = await inReview(t);
  const oldBody = (await old.view()).body;
  assert.deepEqual([oldBody.speculation, oldBody.speculations], [{ state: 'NOT_IN_THIS_EVALUATION', reason: null }, []]);
  assert.deepEqual(Object.keys(oldBody).sort(), ['canFreeze', 'counts', 'dropped', 'evaluation', 'flags', 'myRoles', 'obligations', 'quality', 'reviewers', 'specGaps', 'speculation', 'speculations'],
    'today\'s payload plus the additive fields');
  assert.equal(Object.hasOwn(oldBody.obligations[0], 'speculation'), true);
  assert.equal(oldBody.obligations[0].speculation, null);

  // A step failed: not "none found" but "not validated", with the reason code, and no idea is shown.
  const failed = await inReview(t, { steps: [['agent.speculator', 'DONE', null], ['agent.speculation_critic', 'FAILED', 'OUTPUT_INVALID']] });
  const failedBody = (await failed.view()).body;
  assert.deepEqual([failedBody.speculation, failedBody.speculations], [{ state: 'FAILED', reason: 'OUTPUT_INVALID' }, []]);
  // Switched off (the step is recorded as skipped, with the reason).
  const off = await inReview(t, { steps: [['agent.speculator', 'SKIPPED', 'SWITCHED_OFF']] });
  assert.deepEqual((await off.view()).body.speculation, { state: 'OFF', reason: 'SWITCHED_OFF' });
  // Both steps finished but nothing was saved (the save itself failed): still not validated, never "done".
  const unsaved = await inReview(t, { steps: [['agent.speculator', 'DONE', null], ['agent.speculation_critic', 'DONE', null]] });
  assert.deepEqual((await unsaved.view()).body.speculation, { state: 'FAILED', reason: 'NOT_SAVED' });

  // One deep Critic now raises and checks the ideas in a single step; the same rules hold for that one row.
  const oneFailed = await inReview(t, { steps: [['agent.speculation_critic', 'FAILED', 'OUTPUT_INVALID']] });
  assert.deepEqual((await oneFailed.view()).body.speculation, { state: 'FAILED', reason: 'OUTPUT_INVALID' });
  const oneOff = await inReview(t, { steps: [['agent.speculation_critic', 'SKIPPED', 'SWITCHED_OFF']] });
  assert.deepEqual((await oneOff.view()).body.speculation, { state: 'OFF', reason: 'SWITCHED_OFF' });
  const oneUnsaved = await inReview(t, { steps: [['agent.speculation_critic', 'DONE', null]] });
  assert.deepEqual((await oneUnsaved.view()).body.speculation, { state: 'FAILED', reason: 'NOT_SAVED' });

  // Fail closed: rows that exist without the saved record (they cannot be written that way by the route) are not shown.
  const loose = await inReview(t, { steps: [['agent.speculator', 'DONE', null], ['agent.speculation_critic', 'FAILED', 'TOOL_LIMIT']] });
  const row = idea(loose.fact, 'Never validated');
  await loose.sql(`INSERT INTO speculated_obligations (id, evaluation_id, title, statement, category, suggested_severity, verification_intent, acceptance_criteria, proposer_reasoning, to_confirm,
    critic_reason, critic_checked, status, created_at) VALUES ($1, $2, $3, $4, 'SECURITY', 'LOW', 'v', ARRAY['c'], 'r', 't', 'kept', 'checked', 'PROPOSED', $5)`,
  [randomUUID(), loose.evaluationId, row.title, row.statement, new Date().toISOString()]);
  const looseBody = (await loose.view()).body;
  assert.deepEqual([looseBody.speculation.state, looseBody.speculations], ['FAILED', []]);

  // A saved evaluation where the Critic kept none: done, with the dropped ones listed.
  const none = await inReview(t, { speculations: fact => [droppedByCode(fact, 'Approval links expire')] });
  const noneBody = (await none.view()).body;
  assert.deepEqual([noneBody.speculation.state, noneBody.speculations.map(s => s.status)], ['DONE', ['DROPPED']]);
  const nothing = await inReview(t, { speculations: () => [] });
  assert.deepEqual([(await nothing.view()).body.speculation.state, (await nothing.view()).body.speculations], ['DONE', []], 'saved with nothing: done, and empty');
});

test('review HTTP / submit, question, answer, accept with the authority\'s criticality; notifications tell the next person', async t => {
  const h = await inReview(t);
  let [o] = (await h.view()).body.obligations;
  assert.deepEqual((await h.notes(h.sessions.author)).notifications.map(n => n.kind), ['REVIEW_WAITING'], 'the requester hears that drafts arrived');
  // Roles: a Viewer cannot submit, the author cannot decide, nobody decides a draft.
  assert.equal((await h.act(o, { action: 'SUBMIT', version: o.version }, h.sessions.viewer)).status, 403);
  assert.equal((await h.act(o, { action: 'ACCEPT', version: o.version, rationale: 'Looks right to me today.' }, h.sessions.author)).status, 403);
  assert.equal((await h.act(o, { action: 'ACCEPT', version: o.version, rationale: 'Not submitted yet though.' }, h.sessions.authority)).body.error, 'INVALID_TRANSITION');
  const submitted = await h.act(o, { action: 'SUBMIT', version: o.version }, h.session);
  assert.equal(submitted.status, 200, submitted.text);
  assert.equal((await h.view()).body.evaluation.status, 'IN_REVIEW');
  assert.deepEqual((await h.notes(h.sessions.authority)).notifications.map(n => n.kind), ['REVIEW_WAITING']);
  [o] = (await h.view()).body.obligations;
  assert.equal((await h.act(o, { action: 'REJECT', version: o.version, rationale: 'no' }, h.sessions.authority)).status, 400, 'a reason is required');
  assert.equal((await h.act(o, { action: 'REQUEST_CLARIFICATION', version: o.version - 1, rationale: 'Does this include admins?' }, h.sessions.authority)).body.error, 'VERSION_CONFLICT');
  assert.equal((await h.act(o, { action: 'REQUEST_CLARIFICATION', version: o.version, rationale: 'Does this include admins?' }, h.sessions.authority)).status, 200);
  assert.deepEqual((await h.notes(h.sessions.author)).notifications.map(n => n.kind), ['CLARIFICATION_ASKED', 'REVIEW_WAITING']);
  [o] = (await h.view()).body.obligations;
  assert.deepEqual([o.reviewState, o.lastAction.action, o.lastAction.rationale], ['CLARIFICATION_REQUIRED', 'REQUEST_CLARIFICATION', 'Does this include admins?']);
  assert.equal((await h.act(o, { action: 'SUBMIT', version: o.version }, h.session)).status, 200);
  assert.equal((await h.notes(h.sessions.authority)).notifications[0].kind, 'CLARIFICATION_ANSWERED');
  [o] = (await h.view()).body.obligations;
  assert.equal((await h.act(o, { action: 'ACCEPT', version: o.version, rationale: 'Covers admins too.', criticality: 'URGENT' }, h.sessions.authority)).body.error, 'INVALID_FIELD');
  const accepted = await h.act(o, { action: 'ACCEPT', version: o.version, rationale: 'Covers admins too; checked against VP-1.', criticality: 'HIGH' }, h.sessions.authority);
  assert.equal(accepted.status, 200, accepted.text);
  const after = (await h.view(h.sessions.authority)).body;
  assert.deepEqual([after.obligations[0].reviewState, after.obligations[0].criticality, after.canFreeze], ['ACCEPTED', 'HIGH', true]);
  assert.equal((await h.view()).body.canFreeze, false, 'only a Policy Authority may freeze');
  // Notifications are each person's own; reading someone else's is not found.
  const mine = (await h.notes(h.sessions.authority)).notifications[0];
  assert.equal((await h.call(`/api/notifications/${mine.id}/read`, { method: 'POST', session: h.session, data: {} })).status, 404);
  assert.equal((await h.call(`/api/notifications/${mine.id}/read`, { method: 'POST', session: h.sessions.authority, data: {} })).status, 200);
  assert.equal((await h.notes(h.sessions.authority)).unread, 1);
});

test('review HTTP / an obligation added by hand is reviewed like the others; only Authors add, only while in review', async t => {
  const h = await inReview(t);
  const manual = { title: 'Audit every approval', statement: 'Every approval of a bank-account change writes an audit event.', category: 'COMPLIANCE',
    verificationIntent: 'Approve a change; read the audit log.', acceptanceCriteria: ['An audit event names the approver'] };
  const add = (data, s) => h.call(`/api/evaluations/${h.evaluationId}/obligations`, { method: 'POST', session: s, data });
  assert.equal((await add(manual, h.sessions.authority)).status, 403);
  assert.equal((await add({ ...manual, acceptanceCriteria: [] }, h.session)).body.error, 'INVALID_FIELD');
  assert.equal((await add({ ...manual, criticality: 'HIGH' }, h.session)).body.error, 'UNKNOWN_FIELD');
  const added = await add(manual, h.session);
  assert.equal(added.status, 201, added.text);
  const o = (await h.view()).body.obligations.find(x => x.origin === 'MANUAL');
  assert.deepEqual([o.title, o.proposedBy, o.criticality, o.facts], ['Audit every approval', author.email, 'MEDIUM', []]);
  assert.equal((await h.act(o, { action: 'SUBMIT', version: o.version }, h.session)).status, 200);
  const [submitted] = (await h.view()).body.obligations.filter(x => x.origin === 'MANUAL');
  assert.equal((await h.act(submitted, { action: 'ACCEPT', version: submitted.version, rationale: 'Required by CMP-001 for every approval.' }, h.sessions.authority)).status, 200);
  // Not while the evaluation is finished (cancelled here).
  await h.call(`/api/evaluations/${h.evaluationId}/cancel`, { method: 'POST', session: h.session, data: {} });
  assert.equal((await add(manual, h.session)).body.error, 'EVALUATION_NOT_IN_REVIEW');
  assert.equal((await h.act(submitted, { action: 'WITHDRAW', version: submitted.version + 1 }, h.session)).body.error, 'EVALUATION_NOT_IN_REVIEW');
});

test('review HTTP / an evaluation cancelled after its requirements were published is marked published in the pull list', async t => {
  const h = await inReview(t);
  assert.equal((await h.call(`/api/evaluations/${h.evaluationId}/cancel`, { method: 'POST', session: h.session, data: {} })).status, 200);
  const [pull] = (await h.call(`/api/applications/${h.appId}/pulls`, { session: h.session })).body.pulls;
  assert.deepEqual([pull.stopped.status, pull.stopped.evaluationId, pull.stopped.published], ['CANCELLED', h.evaluationId, true]);
});

// --- notifications for a decision and a withdrawal (spec/obligation-workflow/SPEC-review-notifications.md) ---

const kindsOf = async (h, session) => (await h.notes(session)).notifications.map(n => n.kind);
const submitFirst = async (h) => {
  const [o] = (await h.view()).body.obligations;
  assert.equal((await h.act(o, { action: 'SUBMIT', version: o.version }, h.session)).status, 200);
  return (await h.view()).body.obligations[0];
};
const manualDraft = async h => {
  const add = await h.call(`/api/evaluations/${h.evaluationId}/obligations`, { method: 'POST', session: h.session, data: { title: 'Audit every approval',
    statement: 'Every approval of a bank-account change writes an audit event.', category: 'COMPLIANCE', verificationIntent: 'Approve a change; read the audit log.',
    acceptanceCriteria: ['An audit event names the approver'] } });
  assert.equal(add.status, 201, add.text);
  return (await h.view()).body.obligations.find(x => x.origin === 'MANUAL');
};

test('review HTTP / accept and reject tell the person who proposed the obligation, and only them', async t => {
  const h = await inReview(t);
  const generated = await submitFirst(h);
  const accepted = await h.act(generated, { action: 'ACCEPT', version: generated.version, rationale: 'Covers admins too; checked against VP-1.', criticality: 'HIGH' }, h.sessions.authority);
  assert.equal(accepted.status, 200, accepted.text);
  const [first] = (await h.notes(h.sessions.author)).notifications;
  assert.equal(first.kind, 'OBLIGATION_ACCEPTED');
  assert.match(first.message, /^Accepted: "Self-approval refused" for pull request #\d+\. Criticality: HIGH\. Reason: Covers admins too; checked against VP-1\.$/);
  assert.equal(first.ref, h.evaluationId, 'it opens the review page of this evaluation');

  const manual = await manualDraft(h);
  assert.equal((await h.act(manual, { action: 'SUBMIT', version: manual.version }, h.session)).status, 200);
  const [submitted] = (await h.view()).body.obligations.filter(x => x.origin === 'MANUAL');
  assert.equal((await h.act(submitted, { action: 'REJECT', version: submitted.version, rationale: 'Already required by CMP-001 elsewhere.' }, h.sessions.authority)).status, 200);
  const [rejected] = (await h.notes(h.sessions.author)).notifications;
  assert.equal(rejected.kind, 'OBLIGATION_REJECTED');
  assert.match(rejected.message, /^Rejected: "Audit every approval" for pull request #\d+\. Reason: Already required by CMP-001 elsewhere\.$/);

  assert.deepEqual((await kindsOf(h, h.sessions.authority)).filter(k => k.startsWith('OBLIGATION_')), [], 'the person who decided is not told about their own decision');
  assert.deepEqual(await kindsOf(h, h.sessions.viewer), [], 'a viewer is told nothing');
  assert.deepEqual(await kindsOf(h, h.sessions.other), [], 'a person with no role on the application is told nothing');
});

test('review HTTP / a question is still only a question: no decision notice, and the same kind and words as before', async t => {
  const h = await inReview(t);
  const o = await submitFirst(h);
  assert.equal((await h.act(o, { action: 'REQUEST_CLARIFICATION', version: o.version, rationale: 'Does this include admins?' }, h.sessions.authority)).status, 200);
  const [n] = (await h.notes(h.sessions.author)).notifications;
  assert.deepEqual([n.kind, n.message], ['CLARIFICATION_ASKED', 'A Policy Authority asked about "Self-approval refused".']);
});

test('review HTTP / a withdrawal tells every other Policy Authority once; a refused withdrawal tells nobody', async t => {
  const h = await inReview(t);
  await h.grant(author, 'POLICY_AUTHORITY');                       // the person withdrawing is also a Policy Authority: they must not be told about themselves
  const [draft] = (await h.view()).body.obligations;
  const refused = await h.act(draft, { action: 'WITHDRAW', version: draft.version }, h.session);
  assert.equal(refused.status, 409, 'a draft is not waiting for review, so there is nothing to withdraw');
  assert.deepEqual(await kindsOf(h, h.sessions.authority), [], 'nothing has been sent to the authority yet');
  const before = 0;

  const submitted = await submitFirst(h);
  assert.equal((await h.notes(h.sessions.authority)).notifications.length, before + 1);
  const wrongPerson = await h.act(submitted, { action: 'WITHDRAW', version: submitted.version }, h.sessions.authority);
  assert.equal(wrongPerson.status, 403, 'a Policy Authority cannot withdraw for the Author');
  assert.equal((await h.notes(h.sessions.authority)).notifications.length, before + 1, 'a refused withdrawal sends nothing');

  const withdrawn = await h.act(submitted, { action: 'WITHDRAW', version: submitted.version }, h.session);
  assert.equal(withdrawn.status, 200, withdrawn.text);
  const mine = (await h.notes(h.sessions.authority)).notifications;
  assert.equal(mine.length, before + 2);
  assert.equal(mine[0].kind, 'OBLIGATION_WITHDRAWN');
  assert.match(mine[0].message, new RegExp(`^Withdrawn: "Self-approval refused" for pull request #\\d+ was taken back from review by ${author.email.replace('.', '\\.')} and is no longer waiting for you\\.$`));
  assert.equal(mine.filter(n => n.kind === 'OBLIGATION_WITHDRAWN').length, 1, 'exactly one notice for one withdrawal');
  assert.ok(!(await kindsOf(h, h.session)).includes('OBLIGATION_WITHDRAWN'), 'the person who withdrew is not told');
  assert.deepEqual(await kindsOf(h, h.sessions.viewer), []);

  const again = (await h.view()).body.obligations[0];
  assert.equal((await h.act(again, { action: 'SUBMIT', version: again.version }, h.session)).status, 200);
  assert.deepEqual((await kindsOf(h, h.sessions.authority)).slice(0, 2), ['REVIEW_WAITING', 'OBLIGATION_WITHDRAWN'], 'submitting it again is announced again; the earlier notice stays as it was');
});

test('review HTTP / a decision and its notification are saved together or not at all', async t => {
  const h = await inReview(t);
  const o = await submitFirst(h);
  await h.sql(`CREATE FUNCTION test_refuse_accepted() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.kind = 'OBLIGATION_ACCEPTED' THEN RAISE EXCEPTION 'TEST_NOTIFICATION_FAILURE'; END IF; RETURN NEW; END $$`);
  await h.sql('CREATE TRIGGER test_refuse_accepted BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION test_refuse_accepted()');
  const failed = await h.act(o, { action: 'ACCEPT', version: o.version, rationale: 'Covers admins too; checked against VP-1.' }, h.sessions.authority);
  assert.ok(failed.status >= 500, `the failure is not hidden (status ${failed.status})`);
  const [after] = (await h.view()).body.obligations;
  assert.deepEqual([after.reviewState, after.version, after.lastAction.action], ['IN_REVIEW', o.version, 'SUBMIT'], 'the decision was rolled back with the notice');
  assert.equal((await h.sql("SELECT count(*)::int AS n FROM obligation_history WHERE obligation_id = $1 AND action = 'ACCEPT'", [o.id]))[0].n, 0);
  assert.equal((await kindsOf(h, h.session)).includes('OBLIGATION_ACCEPTED'), false);

  await h.sql('DROP TRIGGER test_refuse_accepted ON notifications');
  const retry = await h.act(after, { action: 'ACCEPT', version: after.version, rationale: 'Covers admins too; checked against VP-1.' }, h.sessions.authority);
  assert.equal(retry.status, 200, retry.text);
  assert.equal((await kindsOf(h, h.session)).filter(k => k === 'OBLIGATION_ACCEPTED').length, 1);
});

test('review HTTP / two decisions at the same moment give one decision and one notice', async t => {
  const h = await inReview(t);
  const o = await submitFirst(h);
  const data = { action: 'ACCEPT', version: o.version, rationale: 'Covers admins too; checked against VP-1.' };
  const results = await Promise.all([h.act(o, data, h.sessions.authority), h.act(o, data, h.sessions.authority)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409], results.map(r => r.text).join(' | '));
  assert.equal((await kindsOf(h, h.session)).filter(k => k === 'OBLIGATION_ACCEPTED').length, 1);
  assert.equal((await h.sql("SELECT count(*)::int AS n FROM obligation_history WHERE obligation_id = $1 AND action = 'ACCEPT'", [o.id]))[0].n, 1);
});

test('review HTTP / a proposer who is disabled or no longer on the application is skipped, and the decision still saves', async t => {
  const h = await inReview(t);
  const o = await submitFirst(h);
  await h.sql(`DELETE FROM application_roles WHERE application_id = $1 AND user_id = (SELECT id FROM workspace_users WHERE email = $2)`, [h.appId, author.email]);
  const accepted = await h.act(o, { action: 'ACCEPT', version: o.version, rationale: 'Covers admins too; checked against VP-1.' }, h.sessions.authority);
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal((await kindsOf(h, h.session)).includes('OBLIGATION_ACCEPTED'), false, 'no role on the application, so no text about it');
  assert.equal((await h.view(h.sessions.authority)).body.obligations[0].reviewState, 'ACCEPTED');

  const h2 = await inReview(t);
  const o2 = await submitFirst(h2);
  await h2.sql("UPDATE workspace_users SET status = 'DISABLED' WHERE email = $1", [author.email]);
  assert.equal((await h2.act(o2, { action: 'REJECT', version: o2.version, rationale: 'Not needed for this change.' }, h2.sessions.authority)).status, 200);
  assert.equal((await h2.sql('SELECT count(*)::int AS n FROM notifications WHERE kind = $1', ['OBLIGATION_REJECTED']))[0].n, 0);
});

test('review HTTP / the shared helper is unchanged: a question still reaches a proposer who no longer holds a role', async t => {
  const h = await inReview(t);
  const o = await submitFirst(h);
  await h.sql(`DELETE FROM application_roles WHERE application_id = $1 AND user_id = (SELECT id FROM workspace_users WHERE email = $2)`, [h.appId, author.email]);
  assert.equal((await h.act(o, { action: 'REQUEST_CLARIFICATION', version: o.version, rationale: 'Does this include admins?' }, h.sessions.authority)).status, 200);
  assert.equal((await kindsOf(h, h.session)).includes('CLARIFICATION_ASKED'), true, 'today\'s behaviour for the existing kinds is kept exactly');
});

test('review HTTP / the quality card and each obligation\'s strength are counted from the same rows as the list, every role reads them, and a speculation never moves an evidence figure', async t => {
  const h = await inReview(t, { speculations: fact => [idea(fact, 'Idea A'), idea(fact, 'Idea B'), droppedByCode(fact, 'Idea C')] });
  const before = (await h.view(h.sessions.viewer)).body;
  const q = before.quality;
  assert.equal(q.rule, 'strength/v1');
  assert.equal(before.obligations[0].strength, 'STRONG', 'a requirement cited from Jira');
  assert.deepEqual(q.evidence, { STRONG: { AGENT: 1, SPECULATED: 0, MANUAL: 0 }, WEAK: { AGENT: 0, SPECULATED: 0, MANUAL: 0 }, NONE: { AGENT: 0, SPECULATED: 0, MANUAL: 0 } });
  assert.deepEqual(q.requirements, { covered: 1, total: 1, uncovered: [] });
  assert.deepEqual([q.validation.proposed, q.validation.published, q.validation.dropped], [2, 1, { duplicate: 0, vague: 0, other: 1 }]);
  assert.deepEqual(q.review, { DRAFT: 1, IN_REVIEW: 0, CLARIFICATION_REQUIRED: 0, ACCEPTED: 0, REJECTED: 0, agentDecided: 0, agentAccepted: 0 });
  assert.deepEqual([q.speculation.raised, q.speculation.droppedByCode, q.speculation.droppedByCritic, q.speculation.kept, q.speculation.untriaged], [3, 1, 0, 2, 2]);
  assert.deepEqual(q.changeItems, { state: 'NOT_RECORDED' });
  assert.deepEqual(q.open, [{ kind: 'UNDECIDED_OBLIGATION', count: 1 }, { kind: 'UNTRIAGED_SPECULATION', count: 2 }]);
  // An Author submits one idea: it is counted as speculated with no evidence, and the evidence figures of the agents' obligation do not move.
  const idea0 = before.speculations[0];
  const sent = await h.call(`/api/evaluations/${h.evaluationId}/speculations/${idea0.id}/submit`, { method: 'POST', session: h.session, data: { note: 'Links are forwarded by email, so they need a lifetime.' } });
  assert.equal(sent.status, 201, sent.text);
  const after = (await h.view(h.sessions.viewer)).body;
  assert.deepEqual(after.quality.evidence, { STRONG: { AGENT: 1, SPECULATED: 0, MANUAL: 0 }, WEAK: { AGENT: 0, SPECULATED: 0, MANUAL: 0 }, NONE: { AGENT: 0, SPECULATED: 1, MANUAL: 0 } });
  assert.deepEqual([after.quality.speculation.submitted, after.quality.speculation.untriaged, after.quality.speculation.submittedOutcome], [1, 1, { accepted: 0, rejected: 0, open: 1 }]);
  assert.equal(after.obligations.find(o => o.origin === 'SPECULATED').strength, 'NONE');
  assert.equal(after.quality.requirements.total, 1, 'the idea is not a fact: the requirement figures did not move');
  // The same card for every role with read access; nobody else.
  for (const who of ['author', 'authority']) assert.equal((await h.view(h.sessions[who])).body.quality.rule, 'strength/v1', who);
  assert.equal((await h.view(h.sessions.other)).status, 403);
});

test('review HTTP / a requirement no obligation cites is listed as uncovered, and a rejected obligation still covers its own', async t => {
  const h = await inReview(t);
  await h.sql("INSERT INTO facts VALUES ($1, $2, 'agent.policy_analyst', 'Approval links must expire.', 'CONSTRAINT', 0.8, $3)", [randomUUID(), h.evaluationId, new Date().toISOString()]);
  const q = (await h.view()).body.quality;
  assert.deepEqual([q.requirements.covered, q.requirements.total], [1, 2]);
  assert.deepEqual(q.requirements.uncovered.map(u => [u.statement, u.foundBy]), [['Approval links must expire.', 'agent.policy_analyst']]);
  assert.ok(q.open.some(i => i.kind === 'UNCOVERED_REQUIREMENT' && i.count === 1));
});

test('review HTTP / change coverage is measured only when the Writer was asked, lists what no obligation names, and each obligation shows the names it points at and the model\'s own estimate', async t => {
  const asked = { 'agent.change_analyst': { summary: 's', changedRoutes: ['POST /api/approve', 'POST /api/cancel'], changedFunctions: ['approve'], changedTables: [] },
    'agent.obligation_writer': { candidates: 2, notKept: 0, changeItemsShown: 3 } };
  const h = await inReview(t, { covers: ['POST /api/approve'], stepOutputs: asked });
  const body = (await h.view(h.sessions.viewer)).body;
  assert.deepEqual(body.quality.changeItems, { state: 'RECORDED', named: 1, total: 3, unnamed: [{ kind: 'ROUTE', name: 'POST /api/cancel' }, { kind: 'FUNCTION', name: 'approve' }] });
  assert.ok(body.quality.open.some(i => i.kind === 'UNCOVERED_CHANGE_ITEM' && i.count === 2));
  assert.deepEqual([body.obligations[0].covers, body.obligations[0].modelConfidence], [['POST /api/approve'], 0.8]);
  for (const who of ['author', 'authority']) assert.equal((await h.view(h.sessions[who])).body.quality.changeItems.named, 1, who);
  assert.equal((await h.view(h.sessions.other)).status, 403, 'nobody outside the application sees the names or the figure');

  // Never a zero that was not measured: a Writer that was not asked, and records that disagree, are "not recorded".
  const writer = output => h.sql("UPDATE evaluation_steps SET output = $1 WHERE evaluation_id = $2 AND step_key = 'agent.obligation_writer'", [JSON.stringify(output), h.evaluationId]);
  await writer({ candidates: 2, notKept: 0 });
  assert.deepEqual((await h.view()).body.quality.changeItems, { state: 'NOT_RECORDED' }, 'an evaluation from before the Writer was asked');
  await writer({ candidates: 2, notKept: 0, changeItemsShown: 5 });
  assert.deepEqual((await h.view()).body.quality.changeItems, { state: 'NOT_RECORDED' }, 'the Writer says it was shown 5, the Change Analyst lists 3');
  await writer(asked['agent.obligation_writer']);
  await h.sql("UPDATE evaluation_steps SET status = 'FAILED', output = NULL WHERE evaluation_id = $1 AND step_key = 'agent.change_analyst'", [h.evaluationId]);
  assert.deepEqual((await h.view()).body.quality.changeItems, { state: 'NOT_RECORDED' }, 'a Change Analyst answer that is not finished is not used');
});

test('review HTTP / an obligation that was added by hand names nothing and carries no model estimate', async t => {
  const h = await inReview(t);
  const added = await h.call(`/api/evaluations/${h.evaluationId}/obligations`, { method: 'POST', session: h.session, data: { title: 'Receipts are archived', statement: 'Approved changes must leave a receipt.',
    category: 'COMPLIANCE', verificationIntent: 'Approve a change; look for the receipt.', acceptanceCriteria: ['A receipt exists'] } });
  assert.equal(added.status, 201, added.text);
  const mine = (await h.view()).body.obligations.find(o => o.origin === 'MANUAL');
  assert.deepEqual([mine.covers, mine.modelConfidence], [[], null]);
});

test('review HTTP / spec gaps: what the developer\'s spec promised and the Change Analyst did not find, from its finished answer only', async t => {
  const claim = (status, quote, extra = {}) => ({ path: '.kiro/specs/approval/requirements.md', quote, status, note: 'No expiry is checked.', ...extra });
  const missing = claim('NOT_SEEN', 'Approval links expire in one hour.'), differs = claim('DIFFERS', 'A second person approves every payment.');
  const declaredIntent = [missing, claim('SEEN_IN_CODE', 'Approvals are logged.'), differs, claim('NOT_CHECKED', 'Emails are sent.'),
    claim('NOT_SEEN', 42), claim('NOT_SEEN', ''), null, claim('NOT_SEEN', 'No path.', { path: undefined })];
  const h = await inReview(t, { stepOutputs: { 'agent.change_analyst': { summary: 's', declaredIntent } } });
  for (const who of ['viewer', 'author', 'authority']) assert.deepEqual((await h.view(h.sessions[who])).body.specGaps, [missing, differs], who);
  assert.equal((await h.view(h.sessions.other)).status, 403, 'nobody outside the application reads the spec');
  // An answer that is not finished is not used.
  await h.sql("UPDATE evaluation_steps SET status = 'FAILED' WHERE evaluation_id = $1 AND step_key = 'agent.change_analyst'", [h.evaluationId]);
  assert.deepEqual((await h.view()).body.specGaps, []);
});

test('review HTTP / spec gaps: an evaluation with no spec answer has none', async t => {
  const h = await inReview(t);
  assert.deepEqual((await h.view()).body.specGaps, []);
});
