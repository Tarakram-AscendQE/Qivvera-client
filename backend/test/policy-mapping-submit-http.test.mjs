/**
 * Submitting a verification round (spec/verification-workflow/SPEC-policy-mapping.md): the Author confirms or removes every
 * proposed link, may add one by hand from the round's pinned list, and the round ends PASSED or STOPPED. All or nothing, bound
 * to the proposals the page showed, once per request key. The cross-tenant negative is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { author } from './evaluation-http-fixture.mjs';
import { running, saved, suggestion, key, PINNED } from './policy-mapping-fixture.mjs';

const OTHERS = ['Account numbers are masked', 'Bank codes are validated'];
const PERSON = { author: 'author@example.test', authority: 'authority@example.test' };

/** A round with the Author: the first obligation and the two others, with the saved proposals and suggestions `save` makes of them. */
async function awaiting(t, { save, aiConfirmed = true } = {}) {
  const h = await running(t, { extra: OTHERS, aiConfirmed });
  const [b, c] = h.others;
  const link = (o, label, quote) => ({ obligationId: o.id, obligationVersion: o.version, policyLabel: label, quote, reason: 'The policy requires it.' });
  const body = save ? save(h, { b, c, link }) : saved(h, {
    proposals: [...saved(h).proposals, link(b, 'P2', 'records the approver and the time')],
    suggestions: [suggestion(h, { obligationId: c.id })] });
  const stored = await h.save(body);
  assert.equal(stored.status, 200, stored.text);
  const submit = (data, session = h.session, extra = {}) => h.call(`/api/policy-mapping-rounds/${h.roundId}/submit`, { method: 'POST', session, data, ...extra });
  const round = async () => (await h.read()).body.rounds[0];
  /** Every proposed link confirmed unless `over` says otherwise, against the proposals as the page shows them now. */
  const answer = async (over = {}) => {
    const shown = await round();
    return { requestKey: key(), proposalsDigest: shown.proposalsDigest, decisions: shown.proposals.map(p => ({ proposalId: p.id, action: 'CONFIRM' })), added: [], ...over };
  };
  const stored_ = async () => ({
    decisions: (await h.sql('SELECT count(*)::int AS n FROM policy_mapping_decisions'))[0].n,
    items: (await h.sql('SELECT count(*)::int AS n FROM policy_mapping_items'))[0].n,
    added: (await h.sql("SELECT count(*)::int AS n FROM policy_mapping_proposals WHERE proposed_by <> 'agent.policy_analyst'"))[0].n,
    status: (await h.rounds())[0].status,
  });
  const stopped = () => h.sql(`SELECT u.email, n.message, n.ref FROM notifications n JOIN workspace_users u ON u.id = n.user_id
    WHERE n.kind = 'VERIFICATION_STOPPED' ORDER BY u.email`);
  return { ...h, b, c, submit, round, answer, stored: stored_, stopped };
}
const NOTHING = { decisions: 0, items: 0, added: 0, status: 'AWAITING_AUTHOR' };
const states = items => Object.fromEntries(items.map(i => [i.obligationId, i.state]));

test('verification submit / an obligation with no policy ends the round STOPPED, and every Author and Policy Authority is told once', async t => {
  const h = await awaiting(t);
  await h.grant({ email: PERSON.authority }, 'AUTHOR');     // one person, both roles: still one notice
  const sent = await h.answer();
  const res = await h.submit(sent);
  assert.equal(res.status, 200, res.text);
  const round = res.body.round;
  assert.deepEqual([round.status, round.submittedBy, !!round.submittedAt, !!round.finishedAt], ['STOPPED', PERSON.author, true, true]);
  assert.deepEqual(states(round.items), { [h.o.id]: 'LINKED', [h.b.id]: 'LINKED', [h.c.id]: 'NO_POLICY' });
  assert.deepEqual(round.items.map(i => i.obligationVersion).sort(), [h.o, h.b, h.c].map(x => x.version).sort());
  assert.deepEqual(round.decisions.map(d => [d.action, d.decidedBy]), [['CONFIRM', PERSON.author], ['CONFIRM', PERSON.author]]);
  assert.equal(round.suggestions.length, 1, 'the suggested policy stays with the round');
  const notices = await h.stopped();
  assert.deepEqual(notices.map(n => n.email), [PERSON.author, PERSON.authority].sort(), 'not the Viewer, not the Author with no role on the application');
  assert.ok(notices.every(n => n.ref === h.set.id && /1 of 3 accepted obligations has no policy/.test(n.message)), JSON.stringify(notices));
  assert.ok(!notices.some(n => n.message.includes('masked') || n.message.includes('validated')), 'counts only, never obligation text');
});

test('verification submit / adding the missing link by hand passes the round; it is stored as the Author\'s and confirmed', async t => {
  const h = await awaiting(t);
  const res = await h.submit(await h.answer({ added: [{ obligationId: h.c.id, policyLabel: 'P3' }] }));
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.round.status, 'PASSED');
  assert.deepEqual(states(res.body.round.items), { [h.o.id]: 'LINKED', [h.b.id]: 'LINKED', [h.c.id]: 'LINKED' });
  const mine = res.body.round.proposals.find(p => p.proposedBy === PERSON.author);
  assert.deepEqual([mine.obligationId, mine.obligationVersion, mine.policyLabel, mine.quote, mine.reason], [h.c.id, h.c.version, 'P3', null, null]);
  assert.equal(mine.policy.policyObligationId, 'SEC-004.1');
  assert.deepEqual(res.body.round.decisions.find(d => d.proposalId === mine.id), { proposalId: mine.id, action: 'CONFIRM', decidedBy: PERSON.author, decidedAt: res.body.round.submittedAt });
  assert.deepEqual(await h.stopped(), [], 'a passing round tells nobody that it stopped');
});

test('verification submit / confirming every proposed link passes the round; removing one leaves only its obligation without a policy', async t => {
  const all = await awaiting(t, { save: (h, { b, c, link }) => saved(h, {
    proposals: [...saved(h).proposals, link(b, 'P2', 'records the approver'), link(c, 'P3', 'stops working 24 hours')] }) });
  const passed = await all.submit(await all.answer());
  assert.equal(passed.body.round.status, 'PASSED', passed.text);

  const h = await awaiting(t, { save: (h, { b, c, link }) => saved(h, {
    proposals: [...saved(h).proposals, link(h.o, 'P2', 'records the approver'), link(b, 'P2', 'records the approver'), link(c, 'P3', 'stops working')] }) });
  const shown = await h.round();
  const remove = new Set(shown.proposals.filter(p => (p.obligationId === h.o.id && p.policyLabel === 'P1') || p.obligationId === h.b.id).map(p => p.id));
  const res = await h.submit(await h.answer({ decisions: shown.proposals.map(p => ({ proposalId: p.id, action: remove.has(p.id) ? 'REMOVE' : 'CONFIRM' })) }));
  assert.equal(res.body.round.status, 'STOPPED', res.text);
  assert.deepEqual(states(res.body.round.items), { [h.o.id]: 'LINKED', [h.b.id]: 'NO_POLICY', [h.c.id]: 'LINKED' }, 'one confirmed link is enough');
  assert.equal(res.body.round.decisions.filter(d => d.action === 'REMOVE').length, 2);
});

test('verification submit / a round without AI is submitted with links added by hand only', async t => {
  const h = await awaiting(t, { aiConfirmed: false, save: (h) => saved(h, { model: null, note: 'The Author started this round without AI.', proposals: [] }) });
  const res = await h.submit(await h.answer({ added: [h.o, h.b, h.c].map(o => ({ obligationId: o.id, policyLabel: 'P1' })) }));
  assert.equal(res.body.round.status, 'PASSED', res.text);
});

test('verification submit / what is not in the round is refused whole, and nothing is stored', async t => {
  const h = await awaiting(t);
  const good = await h.answer();
  const [first, second] = good.decisions;
  const cases = [
    ['a label not in the pinned list', { added: [{ obligationId: h.c.id, policyLabel: 'P9' }] }, 400, 'POLICY_LABEL_UNKNOWN'],
    ['an obligation not accepted in the set', { added: [{ obligationId: randomUUID(), policyLabel: 'P1' }] }, 400, 'OBLIGATION_UNKNOWN'],
    ['a link already proposed', { added: [{ obligationId: h.o.id, policyLabel: 'P1' }] }, 400, 'LINK_ALREADY_PROPOSED'],
    ['the same link twice', { added: [{ obligationId: h.c.id, policyLabel: 'P3' }, { obligationId: h.c.id, policyLabel: 'P3' }] }, 400, 'LINK_DUPLICATED'],
    ['a proposal left undecided', { decisions: [first] }, 400, 'DECISION_MISSING'],
    ['a proposal of no such round', { decisions: [first, second, { proposalId: randomUUID(), action: 'CONFIRM' }] }, 400, 'PROPOSAL_UNKNOWN'],
    ['one proposal decided twice', { decisions: [first, second, { ...first, action: 'REMOVE' }] }, 400, 'DECISION_DUPLICATED'],
    ['a decision that is neither', { decisions: [{ ...first, action: 'ACCEPT' }, second] }, 400, 'INVALID_FIELD'],
    ['a decision with more in it', { decisions: [{ ...first, decidedBy: PERSON.authority }, second] }, 400, 'UNKNOWN_FIELD'],
    ['an added link naming a person', { added: [{ obligationId: h.c.id, policyLabel: 'P3', proposedBy: PERSON.authority }] }, 400, 'UNKNOWN_FIELD'],
    ['a body naming a tenant', { tenant: 'test' }, 400, 'UNKNOWN_FIELD'],
    ['decisions that are not a list', { decisions: null }, 400, 'INVALID_FIELD'],
    ['a request key too short', { requestKey: 'short' }, 400, 'INVALID_FIELD'],
    ['a stale proposals digest', { proposalsDigest: 'sha256:' + '0'.repeat(64) }, 409, 'ROUND_CHANGED'],
    ['a digest that is none', { proposalsDigest: 'abc' }, 400, 'INVALID_FIELD'],
  ];
  for (const [label, over, status, code] of cases) {
    const refused = await h.submit({ ...good, requestKey: key(), ...over });
    assert.deepEqual([refused.status, refused.body.error], [status, code], `${label}: ${refused.text}`);
    assert.deepEqual(await h.stored(), NOTHING, label);
  }
  assert.deepEqual(await h.stopped(), []);
  assert.equal((await h.submit(good)).status, 200, 'the page\'s own answer still works');
});

test('verification submit / only an Author on the application, with the CSRF token and origin, and only an open round', async t => {
  const h = await awaiting(t);
  const good = await h.answer();
  for (const [session, label] of [[h.sessions.authority, 'a Policy Authority'], [h.sessions.viewer, 'a Viewer'], [h.sessions.other, 'an Author with no role on it']]) {
    const refused = await h.submit(good, session);
    assert.equal(refused.status, 403, `${label}: ${refused.text}`);
  }
  assert.equal((await h.submit(good, h.session, { csrf: 'not-the-token' })).status, 403);
  assert.equal((await h.submit(good, h.session, { from: 'https://evil.example' })).status, 403);
  const unknown = await h.call(`/api/policy-mapping-rounds/${randomUUID()}/submit`, { method: 'POST', session: h.session, data: good });
  assert.deepEqual([unknown.status, unknown.body.error], [404, 'ROUND_NOT_FOUND'], unknown.text);
  await h.workflow.archiveApplication(h.appId, { reason: 'Paused for the test.' }, author);
  const archived = await h.submit(good);
  assert.deepEqual([archived.status, archived.body.error], [409, 'APPLICATION_ARCHIVED'], archived.text);
  assert.deepEqual(await h.stored(), NOTHING);
});

test('verification submit / a RUNNING round cannot be submitted', async t => {
  const h = await running(t, { extra: OTHERS });
  const refused = await h.call(`/api/policy-mapping-rounds/${h.roundId}/submit`, { method: 'POST', session: h.session,
    data: { requestKey: key(), proposalsDigest: 'sha256:' + '0'.repeat(64), decisions: [], added: [] } });
  assert.deepEqual([refused.status, refused.body.error], [409, 'ROUND_NOT_AWAITING_AUTHOR'], refused.text);
});

test('verification submit / a second submit is refused; the same request key returns the same round, for its own submitter only', async t => {
  const h = await awaiting(t);
  const sent = await h.answer();
  assert.equal((await h.submit(sent)).status, 200);
  const after = await h.stored();
  const again = await h.submit(sent);
  assert.deepEqual([again.status, again.body.replayed, again.body.round.status], [200, true, 'STOPPED'], again.text);
  const other = await h.submit({ ...sent, requestKey: key() });
  assert.deepEqual([other.status, other.body.error], [409, 'ROUND_NOT_AWAITING_AUTHOR'], other.text);
  await h.grant({ email: 'author2@example.test' }, 'AUTHOR');
  const stolen = await h.submit(sent, h.sessions.other);
  assert.deepEqual([stolen.status, stolen.body.error], [409, 'ROUND_NOT_AWAITING_AUTHOR'], stolen.text);
  assert.deepEqual(await h.stored(), after);
  assert.equal((await h.stopped()).length, 2, 'told once, not again');
});

test('verification submit / two submits at once: one wins, and the notices go once', async t => {
  const same = await awaiting(t);
  const sent = await same.answer();
  const both = await Promise.all([same.submit(sent), same.submit(sent)]);
  assert.deepEqual(both.map(r => [r.status, !!r.body.replayed]).sort(), [[200, false], [200, true]], JSON.stringify(both.map(r => r.body)));
  assert.equal((await same.stopped()).length, 2);

  const h = await awaiting(t);
  const first = await h.answer();
  const two = await Promise.all([h.submit(first), h.submit({ ...first, requestKey: key() })]);
  assert.deepEqual(two.map(r => r.status).sort(), [200, 409], JSON.stringify(two.map(r => r.body)));
  assert.equal((await h.stopped()).length, 2);
  assert.equal((await h.stored()).items, 3);
});

test('verification submit / the read offers it to an Author, only while the round waits for one and the application is in use', async t => {
  const h = await awaiting(t);
  const offered = async session => (await h.read(session)).body.canSubmit;
  assert.equal(await offered(h.session), true);
  for (const session of [h.sessions.authority, h.sessions.viewer]) assert.equal(await offered(session), false);
  await h.workflow.archiveApplication(h.appId, { reason: 'Paused for the test.' }, author);
  assert.equal(await offered(h.session), false);
});

test('verification submit / once submitted, it is offered no more', async t => {
  const h = await awaiting(t);
  assert.equal((await h.submit(await h.answer())).status, 200);
  assert.equal((await h.read()).body.canSubmit, false);
});

test('verification submit / a large round\'s answer is accepted whole', async t => {
  const pinned = Array.from({ length: 500 }, (_, i) => ({ ...PINNED[0], label: `P${i + 1}`, policyObligationId: `FIN-001.${i + 1}` }));
  const h = await awaiting(t, { save: h => saved(h, { policies: pinned }) });
  const added = [];
  for (const o of [h.o, h.b, h.c]) for (const p of pinned.slice(1)) added.push({ obligationId: o.id, policyLabel: p.label });
  const body = await h.answer({ added });
  assert.ok(JSON.stringify(body).length > 100_000);
  const res = await h.submit(body);
  assert.equal(res.status, 200, res.text.slice(0, 300));
  assert.equal(res.body.round.status, 'PASSED');
  assert.equal(res.body.round.proposals.length, 1 + 3 * 499);
});

test('verification submit / carried links can pass 2500, so up to 10000 decisions are read; more are refused', async t => {
  const h = await awaiting(t);
  const good = await h.answer();
  const many = n => Array.from({ length: n }, () => ({ proposalId: randomUUID(), action: 'CONFIRM' }));
  for (const [decisions, code] of [[many(10000), 'PROPOSAL_UNKNOWN'], [many(10001), 'INVALID_FIELD']]) {
    const refused = await h.submit({ ...good, decisions });
    assert.deepEqual([refused.status, refused.body.error], [400, code], refused.text.slice(0, 300));
  }
  assert.deepEqual(await h.stored(), NOTHING);
});

test('verification submit / a round of a frozen set that no longer matches its digest is never submitted', async t => {
  const h = await awaiting(t);
  const forgedId = randomUUID(), roundId = randomUUID(), digest = 'sha256:' + '1'.repeat(64), at = new Date().toISOString();
  await h.sql(`INSERT INTO frozen_obligation_sets (id, evaluation_id, version, change_id, revision_id, head_sha, index_versions, body, digest, approved_by, rationale, approved_at)
    VALUES ($1, $2, 2, $3, $4, $5, '{}', $6, $7, 'authority@example.test', 'A body that was changed.', $8)`,
  [forgedId, h.evaluationId, h.set.changeId, h.set.revisionId, '1'.repeat(40), JSON.stringify({ ...h.set.body, rationale: 'changed' }), digest, at]);
  await h.sql(`INSERT INTO policy_mapping_rounds (id, frozen_set_id, frozen_set_digest, round, policies_repository, policies_ref, policies_commit, status, request_key, started_by, started_at)
    VALUES ($1, $2, $3, 1, 'acme/policies', 'FROZEN_SET', $4, 'RUNNING', 'forgedround1', 'author@example.test', $5)`, [roundId, forgedId, digest, 'a'.repeat(40), at]);
  await h.sql("UPDATE policy_mapping_rounds SET status = 'AWAITING_AUTHOR', note = 'Read by hand.' WHERE id = $1", [roundId]);
  const refused = await h.call(`/api/policy-mapping-rounds/${roundId}/submit`, { method: 'POST', session: h.session,
    data: { requestKey: key(), proposalsDigest: 'sha256:' + '0'.repeat(64), decisions: [], added: [] } });
  assert.deepEqual([refused.status, refused.body.error], [409, 'SET_INTEGRITY_FAILED'], refused.text);
});
