/**
 * The frozen obligation set (obligation workflow, T30-T31): only a decided set, only the set the page showed, a
 * canonical body with a digest checked on every read and export, and nothing can change it afterwards.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inReview, idea } from './evaluation-agents-fixture.mjs';
import { canonical, digestOf } from '../server/evaluation/freeze.mjs';

async function decided(t, decision = 'ACCEPT') {
  const h = await inReview(t);
  let [o] = (await h.view()).body.obligations;
  await h.act(o, { action: 'SUBMIT', version: o.version }, h.session);
  [o] = (await h.view()).body.obligations;
  const freeze = (data, s = h.sessions.authority) => h.call(`/api/evaluations/${h.evaluationId}/freeze`, { method: 'POST', session: s, data });
  return { ...h, o, freeze, decide: async () => {
    const r = await h.act(o, { action: decision, version: o.version, rationale: 'Checked against VP-1 and CMP-001.', ...(decision === 'ACCEPT' ? { criticality: 'HIGH' } : {}) }, h.sessions.authority);
    assert.equal(r.status, 200, r.text);
    return (await h.view(h.sessions.authority)).body.obligations;
  } };
}

test('freeze HTTP / only a decided set, only by a Policy Authority, only as the page showed it', async t => {
  const h = await decided(t);
  const shown = [{ id: h.o.id, version: h.o.version }];
  assert.equal((await h.freeze({ rationale: 'All reviewed and decided.', expected: shown })).body.error, 'SET_NOT_DECIDED');
  const [after] = await h.decide();
  const expected = [{ id: after.id, version: after.version }];
  assert.equal((await h.freeze({ rationale: 'All reviewed and decided.', expected }, h.session)).status, 403, 'an Author cannot freeze');
  assert.equal((await h.freeze({ rationale: 'short', expected })).body.error, 'INVALID_FIELD');
  assert.equal((await h.freeze({ rationale: 'All reviewed and decided.', expected: shown })).body.error, 'SET_CHANGED', 'the version the page showed is old');
  assert.equal((await h.freeze({ rationale: 'All reviewed and decided.', expected: [] })).body.error, 'SET_CHANGED');
  assert.equal((await h.freeze({ rationale: 'All reviewed and decided.' })).body.error, 'INVALID_FIELD');
  const frozen = await h.freeze({ rationale: 'All reviewed and decided for 1111111.', expected });
  assert.equal(frozen.status, 201, frozen.text);
  const set = frozen.body;
  assert.deepEqual([set.version, set.headSha, set.digestVerified, set.items.map(i => [i.decision, i.obligationVersion])], [1, '1'.repeat(40), true, [['ACCEPTED', after.version]]]);
  assert.equal(set.digest, digestOf(set.body));
  assert.match(set.digest, /^sha256:[0-9a-f]{64}$/);
  const [ob] = set.body.obligations;
  assert.deepEqual([ob.criticality, ob.decision, ob.decidedBy, ob.facts[0].citations[0].label, ob.facts[0].citations[0].contentDigest], ['HIGH', 'ACCEPTED', 'authority@example.test', 'E1', 'd'.repeat(64)]);
  assert.deepEqual([set.body.pullRequest.number, set.body.model, set.body.approvedBy], [6, 'anthropic/claude-sonnet-4.5', 'authority@example.test']);
  // The evaluation is final; nothing more happens to it.
  const evaluation = (await h.call(`/api/evaluations/${h.evaluationId}`, { session: h.session })).body;
  assert.deepEqual([evaluation.status, evaluation.final, evaluation.frozenSetId], ['FROZEN', true, set.id]);
  assert.equal((await h.freeze({ rationale: 'Again, for good measure.', expected })).body.error, 'EVALUATION_NOT_IN_REVIEW');
  assert.equal((await h.act(after, { action: 'WITHDRAW', version: after.version }, h.session)).body.error, 'EVALUATION_NOT_IN_REVIEW');
  // The pull request list names the frozen set, so the change page can link to it.
  const [frozenPull] = (await h.call(`/api/applications/${h.appId}/pulls`, { session: h.session })).body.pulls;
  assert.deepEqual([frozenPull.status, frozenPull.evaluationId, frozenPull.frozenSetId], ['OBLIGATIONS_FROZEN', h.evaluationId, set.id]);
  assert.deepEqual((await h.notes(h.session)).notifications.map(n => n.kind)[0], 'SET_FROZEN');
});

test('freeze HTTP / a frozen set never changes; reads and exports check its digest; any role reads, others do not', async t => {
  const h = await decided(t, 'REJECT');
  const [after] = await h.decide();
  const set = (await h.freeze({ rationale: 'Rejected: covered by another set.', expected: [{ id: after.id, version: after.version }] })).body;
  assert.deepEqual(set.items.map(i => i.decision), ['REJECTED']);
  for (const sql of ["UPDATE frozen_obligation_sets SET rationale = 'changed later on'", 'DELETE FROM frozen_set_items', 'DELETE FROM frozen_obligation_sets',
    "UPDATE frozen_set_items SET decision = 'ACCEPTED'"])
    await assert.rejects(h.sql(sql), /FROZEN_SET_IS_FINAL/, sql);
  const read = await h.call(`/api/frozen-sets/${set.id}`, { session: h.sessions.viewer });
  assert.deepEqual([read.status, read.body.digestVerified], [200, true]);
  assert.equal((await h.call(`/api/frozen-sets/${set.id}`, { session: h.sessions.other })).status, 403);
  assert.equal((await h.call(`/api/frozen-sets/${randomUUID()}`, { session: h.session })).status, 404);
  const response = await fetch(`${h.base}/api/frozen-sets/${set.id}/export`, { headers: { Cookie: h.session.cookie } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), new RegExp(`attachment; filename="qivvera-frozen-set-${set.id}.json"`));
  const file = await response.json();
  assert.equal(file.digest, set.digest);
  assert.equal(digestOf(file.body), file.digest, 'anyone can check the export against its digest');
  assert.equal(canonical({ b: 1, a: [{ d: 2, c: 3 }] }), '{"a":[{"c":3,"d":2}],"b":1}');
});

test('freeze HTTP / today\'s obligation routes refuse evaluation obligations: no review without the application role, no edit after freezing', async t => {
  const h = await decided(t);
  // A workspace Policy Authority with no role on this application tries today's review route.
  const [row] = await h.sql("SELECT id FROM workspace_users WHERE email = 'authority@example.test'");
  await h.sql("DELETE FROM application_roles WHERE user_id = $1 AND application_id = $2", [row.id, h.appId]);
  const bypass = await h.call(`/api/obligations/${h.o.id}/review`, { method: 'POST', session: h.sessions.authority,
    data: { action: 'ACCEPT', version: h.o.version, revisionId: h.o.revisionId, rationale: 'Accepting through the old route.' } });
  assert.deepEqual([bypass.status, bypass.body.error], [409, 'OBLIGATION_IN_EVALUATION']);
  assert.match(bypass.body.message, new RegExp(`#/evaluations/${h.evaluationId}/review`));
  await h.sql("INSERT INTO application_roles VALUES ($1, $2, 'POLICY_AUTHORITY', 'operator@example.test', $3)", [h.appId, row.id, new Date().toISOString()]);
  const [after] = await h.decide();
  await h.freeze({ rationale: 'All reviewed and decided.', expected: [{ id: after.id, version: after.version }] });
  // After freezing, an Author cannot edit the accepted obligation back to a draft through today's edit route.
  const edit = await h.call(`/api/obligations/${after.id}`, { method: 'PATCH', session: h.session,
    data: { statement: 'Weakened afterwards.', sourceReference: 'x', sourceVersion: 'y', criticality: 'LOW', version: after.version, revisionId: after.revisionId } });
  assert.deepEqual([edit.status, edit.body.error], [409, 'OBLIGATION_IN_EVALUATION']);
  const [still] = await h.sql('SELECT o.statement, o.version, w.review_state FROM obligations o JOIN obligation_workflow w ON w.obligation_id = o.id WHERE o.id = $1', [after.id]);
  assert.deepEqual([still.review_state, Number(still.version)], ['ACCEPTED', after.version]);
  // Obligations added on the change page (not from an evaluation) behave as before.
  const own = await h.workflow.addObligation(h.changeId, { statement: 'A change-page obligation.', revisionId: after.revisionId, sourceReference: 'VP-1', sourceVersion: '1' }, { email: 'author@example.test', roles: ['AUTHOR'] });
  const submitted = await h.call(`/api/obligations/${own.id}/review`, { method: 'POST', session: h.session, data: { action: 'SUBMIT', version: own.version, revisionId: own.revisionId } });
  assert.equal(submitted.status, 200, submitted.text);
});

test('freeze HTTP / a deleted change takes no review decision and no freeze until it is restored', async t => {
  const h = await decided(t);
  const post = path => h.call(`/api/changes/${h.changeId}/${path}`, { method: 'POST', session: h.session, data: {} });
  assert.equal((await post('archive')).status, 200, 'waiting for review is not running work');
  const decision = await h.act(h.o, { action: 'ACCEPT', version: h.o.version, rationale: 'Checked against VP-1 and CMP-001.', criticality: 'HIGH' }, h.sessions.authority);
  assert.equal(decision.body.error, 'CHANGE_ARCHIVED', decision.text);
  assert.equal((await post('restore')).status, 200);
  const [after] = await h.decide();
  const expected = [{ id: after.id, version: after.version }];
  assert.equal((await post('archive')).status, 200);
  const refused = await h.freeze({ rationale: 'All reviewed and decided.', expected });
  assert.equal(refused.body.error, 'CHANGE_ARCHIVED', refused.text);
  assert.equal((await h.sql('SELECT count(*) AS n FROM frozen_obligation_sets'))[0].n, '0');
  assert.equal((await post('restore')).status, 200);
  assert.equal((await h.freeze({ rationale: 'All reviewed and decided.', expected })).status, 201);
});

// --- speculated obligations in the frozen set (body v2) ---
const NOTE = 'It matters because approval links are forwarded by email.';
const submitIdea = (h, id, note = NOTE) => h.call(`/api/evaluations/${h.evaluationId}/speculations/${id}/submit`, { method: 'POST', session: h.session, data: { note } });
const dismissIdea = (h, id) => h.call(`/api/evaluations/${h.evaluationId}/speculations/${id}/dismiss`, { method: 'POST', session: h.session, data: { reason: 'Not part of this pull request; handled elsewhere.' } });

/** An evaluation with three kept ideas: one submitted and accepted with the agents' own draft, one dismissed, one nobody triaged. */
async function withSpeculation(t) {
  const h = await inReview(t, { speculations: fact => [idea(fact, 'Idea A'), idea(fact, 'Idea B'), idea(fact, 'Idea C')] });
  const byTitle = async title => (await h.view()).body.speculations.find(i => i.title === title);
  const submitted = await submitIdea(h, (await byTitle('Idea A')).id);
  assert.equal(submitted.status, 201, submitted.text);
  assert.equal((await dismissIdea(h, (await byTitle('Idea B')).id)).status, 200);
  let obligations = (await h.view()).body.obligations;
  const draft = obligations.find(o => o.origin !== 'SPECULATED');
  assert.equal((await h.act(draft, { action: 'SUBMIT', version: draft.version }, h.session)).status, 200);
  obligations = (await h.view(h.sessions.authority)).body.obligations;
  for (const o of obligations) {
    const r = await h.act(o, { action: 'ACCEPT', version: o.version, rationale: 'Checked, and decided on purpose.', criticality: 'HIGH' }, h.sessions.authority);
    assert.equal(r.status, 200, r.text);
  }
  const shown = (await h.view(h.sessions.authority)).body.obligations.map(o => ({ id: o.id, version: o.version }));
  const freeze = () => h.call(`/api/evaluations/${h.evaluationId}/freeze`, { method: 'POST', session: h.sessions.authority, data: { rationale: 'All reviewed and decided.', expected: shown } });
  return { ...h, byTitle, freeze, shown };
}

test('freeze HTTP / a set with speculated obligations is body v2: the marking, the Critic\'s words, the reasoning and the Author\'s note, and the ideas nobody triaged, all inside the digest', async t => {
  const h = await withSpeculation(t);
  const frozen = await h.freeze();
  assert.equal(frozen.status, 201, frozen.text);
  const { body, digest } = frozen.body;
  assert.equal(body.kind, 'qivvera.frozen-obligation-set/v2');
  const [speculated] = body.obligations.filter(o => o.origin === 'SPECULATED'), [agents] = body.obligations.filter(o => o.origin !== 'SPECULATED');
  assert.deepEqual(speculated.facts, [], 'nothing supports it, and the set does not pretend otherwise');
  assert.deepEqual({ ...speculated.speculation, submittedAt: typeof speculated.speculation.submittedAt }, {
    ideaId: (await h.byTitle('Idea A')).id, criticReason: 'Plausible here: the change adds links, and nothing says how long they last.', criticConcern: 'The 24 hours is a guess.',
    criticChecked: 'Searched the policies and tickets for link lifetimes and found none.', reasoning: 'Changes that add approval links usually need a lifetime for them.',
    toConfirm: 'A policy that sets how long an approval link lives.', note: NOTE, submittedBy: 'author@example.test', submittedAt: 'string' });
  assert.equal(agents.speculation, null, 'an obligation the agents backed with evidence carries no speculation');
  assert.ok(agents.facts.length > 0);
  assert.deepEqual(body.speculation, { untriaged: 1 }, 'Idea C was kept and nobody submitted or dismissed it');
  // The digest covers every one of the new fields: change any of them and it no longer matches.
  assert.equal(digestOf(body), digest);
  const changed = (edit) => { const copy = JSON.parse(JSON.stringify(body)); edit(copy); return digestOf(copy) !== digest; };
  assert.ok(changed(b => { b.speculation.untriaged = 0; }));
  assert.ok(changed(b => { b.obligations.find(o => o.origin === 'SPECULATED').speculation.criticReason = 'Edited.'; }));
  assert.ok(changed(b => { b.obligations.find(o => o.origin === 'SPECULATED').speculation.note = 'Edited later on, by someone.'; }));
  assert.ok(changed(b => { b.obligations.find(o => o.origin === 'SPECULATED').origin = 'GENERATED'; }));
  // The export is the same body, with its digest.
  const response = await fetch(`${h.base}/api/frozen-sets/${frozen.body.id}/export`, { headers: { Cookie: h.sessions.viewer.cookie } });
  const file = await response.json();
  assert.deepEqual([file.digest, file.body.speculation, file.body.obligations.find(o => o.origin === 'SPECULATED').speculation.note], [digest, { untriaged: 1 }, NOTE]);
});

test('freeze HTTP / an idea still proposed does not block the freeze, stays proposed for good, and cannot be acted on afterwards', async t => {
  const h = await withSpeculation(t);
  const idea_ = await h.byTitle('Idea C');
  assert.equal(idea_.status, 'PROPOSED');
  assert.equal((await h.freeze()).status, 201);
  assert.equal((await h.sql('SELECT status FROM speculated_obligations WHERE id = $1', [idea_.id]))[0].status, 'PROPOSED');
  const late = await submitIdea(h, idea_.id);
  assert.deepEqual([late.status, late.body.error], [409, 'EVALUATION_NOT_IN_REVIEW']);
  assert.equal((await dismissIdea(h, idea_.id)).body.error, 'EVALUATION_NOT_IN_REVIEW');
  assert.equal((await h.sql('SELECT status FROM speculated_obligations WHERE id = $1', [idea_.id]))[0].status, 'PROPOSED');
});

test('freeze HTTP / with no ideas at all, the body is still v2, nothing is marked, and the count is zero', async t => {
  const h = await decided(t);
  const [after] = await h.decide();
  const set = (await h.freeze({ rationale: 'All reviewed and decided.', expected: [{ id: after.id, version: after.version }] })).body;
  assert.equal(set.body.kind, 'qivvera.frozen-obligation-set/v2');
  assert.deepEqual([set.body.speculation, set.body.obligations[0].speculation, set.body.obligations[0].origin], [{ untriaged: 0 }, null, 'GENERATED']);
});

test('freeze HTTP / a set frozen before this body existed (v1) still reads and verifies; a stored body that no longer matches its digest is reported, not hidden', async t => {
  const h = await decided(t);
  const [after] = await h.decide();
  const real = (await h.freeze({ rationale: 'All reviewed and decided.', expected: [{ id: after.id, version: after.version }] })).body;
  const insert = async (version, body, digest) => {
    const id = randomUUID();
    await h.sql(`INSERT INTO frozen_obligation_sets (id, evaluation_id, version, change_id, revision_id, head_sha, index_versions, body, digest, approved_by, rationale, approved_at)
      VALUES ($1, $2, $3, $4, $5, $6, '{}', $7, $8, 'authority@example.test', 'Frozen by an earlier build.', $9)`,
      [id, h.evaluationId, version, h.changeId, real.revisionId, real.headSha, JSON.stringify(body), digest, new Date().toISOString()]);
    return (await h.call(`/api/frozen-sets/${id}`, { session: h.sessions.viewer })).body;
  };
  // What an earlier build wrote: kind v1, no speculation keys anywhere.
  const v1 = JSON.parse(JSON.stringify(real.body));
  v1.kind = 'qivvera.frozen-obligation-set/v1'; delete v1.speculation; for (const o of v1.obligations) delete o.speculation;
  const old = await insert(2, v1, digestOf(v1));
  assert.deepEqual([old.body.kind, old.digestVerified], ['qivvera.frozen-obligation-set/v1', true]);
  // A body whose digest was computed before someone edited a speculated note.
  const edited = JSON.parse(JSON.stringify(real.body));
  edited.obligations[0].speculation = { note: 'Quietly changed.' };
  const tampered = await insert(3, edited, real.digest);
  assert.equal(tampered.digestVerified, false);
});

test('freeze HTTP / an obligation marked speculated with no idea behind it is not frozen: the set would claim a basis nobody recorded', async t => {
  const h = await decided(t);
  const [after] = await h.decide();
  await h.sql("UPDATE obligation_details SET origin = 'SPECULATED', candidate_id = NULL WHERE obligation_id = $1", [after.id]);
  const refused = await h.freeze({ rationale: 'All reviewed and decided.', expected: [{ id: after.id, version: after.version }] });
  assert.deepEqual([refused.status, refused.body.error], [409, 'SET_INCONSISTENT'], refused.text);
  assert.equal((await h.sql('SELECT count(*)::int AS n FROM frozen_obligation_sets'))[0].n, 0);
  assert.equal((await h.sql('SELECT status FROM evaluations WHERE id = $1', [h.evaluationId]))[0].status, 'IN_REVIEW');
});

// --- the quality card in the frozen set ---
test('freeze HTTP / the card and each obligation\'s strength are recorded in the set, inside the digest, and a read shows the snapshot', async t => {
  const h = await decided(t);
  const [after] = await h.decide();
  const live = (await h.view(h.sessions.authority)).body.quality;
  const frozen = await h.freeze({ rationale: 'All reviewed and decided for 1111111.', expected: [{ id: after.id, version: after.version }] });
  assert.equal(frozen.status, 201, frozen.text);
  const body = frozen.body.body;
  assert.equal(body.kind, 'qivvera.frozen-obligation-set/v2');
  assert.equal(body.quality.rule, 'strength/v1');
  assert.equal(body.quality.computedAt, body.approvedAt, 'computed inside the freezing transaction, at the freeze time');
  assert.equal(body.obligations[0].strength, 'STRONG');
  // It is the card the Authority could see: the same figures, now with the obligation decided.
  const { computedAt: _a, review: liveReview, open: liveOpen, ...liveRest } = live;
  const { computedAt: _b, review: frozenReview, open: frozenOpen, ...frozenRest } = body.quality;
  assert.deepEqual(frozenRest, liveRest);
  assert.deepEqual([liveReview.ACCEPTED, frozenReview.ACCEPTED, frozenOpen], [1, 1, []]);
  // Inside the digest: change the snapshot and the digest no longer matches; a read gives the stored snapshot, not a recomputation.
  assert.equal(frozen.body.digest, digestOf(body));
  const tampered = structuredClone(body); tampered.quality.evidence.STRONG.AGENT = 99;
  assert.notEqual(digestOf(tampered), frozen.body.digest);
  const tamperedStrength = structuredClone(body); tamperedStrength.obligations[0].strength = 'NONE';
  assert.notEqual(digestOf(tamperedStrength), frozen.body.digest);
  await h.sql("INSERT INTO facts VALUES ($1, $2, 'agent.policy_analyst', 'A requirement found after the freeze.', 'CONSTRAINT', 0.8, $3)", [randomUUID(), h.evaluationId, new Date().toISOString()]);
  const read = (await h.call(`/api/frozen-sets/${frozen.body.id}`, { session: h.sessions.viewer })).body;
  assert.deepEqual([read.digestVerified, read.body.quality.requirements.total], [true, 1], 'the snapshot, never a recomputation');
});
