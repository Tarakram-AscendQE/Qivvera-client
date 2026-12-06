/**
 * Authority review of an evaluation's obligations (obligation workflow, T27-T28): the evidence trail, today's review
 * rules under application roles, reasons, the authority's criticality, manual obligations and notifications.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { author, author2, authority, viewer } from './evaluation-http-fixture.mjs';
import { ready, proposed } from './evaluation-agents-fixture.mjs';

async function inReview(t) {
  const h = await ready(t);
  await proposed(h);
  assert.equal((await h.publish()).status, 200);
  const grant = async (account, role) => {
    const [row] = await h.sql('SELECT id FROM workspace_users WHERE email = $1', [account.email]);
    await h.sql("INSERT INTO application_roles VALUES ($1, $2, $3, 'operator@example.test', $4)", [h.appId, row.id, role, new Date().toISOString()]);
  };
  await grant(authority, 'POLICY_AUTHORITY');
  await grant(viewer, 'VIEWER');
  const sessions = { author: h.session, authority: await h.login(authority), viewer: await h.login(viewer), other: await h.login(author2) };
  const view = (s = sessions.author) => h.call(`/api/evaluations/${h.evaluationId}/review`, { session: s });
  const act = (obligation, data, s) => h.call(`/api/evaluations/${h.evaluationId}/obligations/${obligation.id}/review`, { method: 'POST', session: s, data });
  const notes = async s => (await h.call('/api/notifications', { session: s })).body;
  return { ...h, sessions, view, act, notes, grant };
}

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
