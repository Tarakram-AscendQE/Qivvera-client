/**
 * Check again (spec/verification-workflow/SPEC-policy-mapping.md, Task 7): after a round ended STOPPED or FAILED, the Author
 * starts the next one at the policies repository's current head. Links confirmed in an earlier round are listed again when
 * the same policy obligation still has the same statement, marked "unchanged since round N", and are decided again: no
 * approval is inherited. Earlier rounds are never changed. The cross-tenant negative is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { author, author2 } from './evaluation-http-fixture.mjs';
import { frozen, running, input, internal, saved, suggestion, key, PINNED, MODEL, POLICIES_COMMIT } from './policy-mapping-fixture.mjs';

const OTHERS = ['Account numbers are masked', 'Bank codes are validated'];
const PERSON = { author: 'author@example.test', authority: 'authority@example.test' };
const HEAD = 'b'.repeat(40);
const ANALYST = 'agent.policy_analyst';

/** The policies at the head: a new policy first, so every earlier label has moved. */
const headPolicies = ({ without = [], reworded = {} } = {}) => [
  { policyId: 'AAA-001', policyTitle: 'Added since round 1', policyObligationId: 'AAA-001.1', statement: 'Bank codes are checked against the register.',
    file: 'policies/finance/aaa-001.yaml', blobSha: '3c'.repeat(20) },
  ...PINNED,
].filter(p => !without.includes(p.policyObligationId)).map((p, i) => ({ ...p, label: `P${i + 1}`, commitSha: HEAD,
  statement: reworded[p.policyObligationId] ?? p.statement }));

const link = (o, policies, id, reason = 'The policy requires it.') => {
  const row = policies.find(p => p.policyObligationId === id);
  return { obligationId: o.id, obligationVersion: o.version, policyLabel: row.label, quote: row.statement.slice(0, 30), reason };
};
const nameOf = (h, id) => (id === h.o.id ? 'o' : id === h.b.id ? 'b' : 'c');
/** A round's links, readably: who, which policy obligation, unchanged since which round. */
const linksOf = (h, round) => round.proposals.map(p => [nameOf(h, p.obligationId), p.policy.policyObligationId, p.unchangedSinceRound]).sort();

/** The calls of a flow that goes through several rounds. */
function calls(h) {
  const again = (data = { requestKey: key(), aiConfirmed: true }, session = h.session, extra = {}) =>
    h.call(`${h.path}/check-again`, { method: 'POST', session, data, ...extra });
  const view = async () => (await h.read()).body;
  const latest = async () => (await view()).rounds.at(-1);
  const save = (roundId, data) => internal(h, roundId, 'save', data);
  const fail = (roundId, data) => internal(h, roundId, 'fail', data);
  /** Submits the latest round: every link confirmed except those `remove` picks, plus `add` by hand. */
  const submit = async ({ remove = () => false, add = [] } = {}) => {
    const round = await latest();
    const res = await h.call(`/api/policy-mapping-rounds/${round.id}/submit`, { method: 'POST', session: h.session, data: {
      requestKey: key(), proposalsDigest: round.proposalsDigest,
      decisions: round.proposals.map(p => ({ proposalId: p.id, action: remove(p) ? 'REMOVE' : 'CONFIRM' })), added: add } });
    assert.equal(res.status, 200, res.text);
    return res.body.round;
  };
  const started = async (data) => {
    const res = await again(data);
    assert.equal(res.status, 202, res.text);
    return res.body.round;
  };
  const stored = async (roundId, over) => {
    const res = await save(roundId, saved(h, { commit: HEAD, policies: headPolicies(), proposals: [], ...over }));
    assert.equal(res.status, 200, res.text);
  };
  const notices = kind => h.sql(`SELECT u.email, n.message, n.ref FROM notifications n JOIN workspace_users u ON u.id = n.user_id
    WHERE n.kind = $1 ORDER BY n.created_at, n.message`, [kind]);
  /** Every row of the given rounds, as stored. */
  const rows = async roundIds => {
    const out = { rounds: await h.sql('SELECT * FROM policy_mapping_rounds WHERE id = ANY($1) ORDER BY id', [roundIds]) };
    for (const table of ['policy_mapping_policies', 'policy_mapping_proposals', 'policy_mapping_decisions', 'policy_mapping_items', 'suggested_policies'])
      out[table] = (await h.sql(`SELECT * FROM ${table} WHERE round_id = ANY($1)`, [roundIds])).map(r => JSON.stringify(r)).sort();
    return out;
  };
  return { ...h, again, view, latest, save, fail, submit, started, stored, notices, rows };
}

/**
 * Round 1, STOPPED. The Analyst linked o to FIN-001.1, and b to FIN-001.2 and SEC-004.1; the Author removed b's SEC-004.1 and
 * added o's SEC-004.1 by hand. c has no policy (a suggestion).
 */
async function stoppedOnce(t) {
  const base = await running(t, { extra: OTHERS });
  const [b, c] = base.others;
  const h = calls({ ...base, b, c });
  const first = await h.save(h.roundId, saved(h, { proposals: [link(h.o, PINNED, 'FIN-001.1'), link(b, PINNED, 'FIN-001.2', 'Round 1 reason.'), link(b, PINNED, 'SEC-004.1')],
    suggestions: [suggestion(h, { obligationId: c.id })] }));
  assert.equal(first.status, 200, first.text);
  const round = await h.submit({ remove: p => p.obligationId === b.id && p.policyLabel === 'P3', add: [{ obligationId: h.o.id, policyLabel: 'P3' }] });
  assert.equal(round.status, 'STOPPED');
  return h;
}

test('check again / after STOPPED: round 2 reads the head, the agents service is asked, and round 1 stays exactly as it was', async t => {
  const h = await stoppedOnce(t);
  const before = await h.rows([h.roundId]);
  assert.equal((await h.view()).canCheckAgain, true);
  const consents = async () => h.sql("SELECT id, model, confirmed_by FROM ai_processing_consents WHERE purpose = 'AGENTS'");
  const had = (await consents()).length;
  const res = await h.again();
  assert.equal(res.status, 202, res.text);
  const round = res.body.round;
  assert.deepEqual([round.round, round.status, round.policiesRef, round.policiesCommit, round.aiConfirmed, round.startedBy],
    [2, 'RUNNING', 'HEAD', null, true, PERSON.author]);
  assert.deepEqual(await h.rows([h.roundId]), before);
  const now = await consents();
  assert.deepEqual([now.length, (await h.rounds())[1].ai_consent_id !== (await h.rounds())[0].ai_consent_id], [had + 1, true], 'AI is confirmed for each round');
  assert.equal(h.requests.length, 2);
  const sent = h.requests[1];
  assert.ok(sent.url.endsWith(`/v1/policy-mapping-rounds/${round.id}/run`), sent.url);
  assert.deepEqual([sent.body.round, sent.body.roundId, sent.body.frozenSetId, sent.body.tenant, sent.body.model], [2, round.id, h.set.id, 'test', MODEL]);
  assert.deepEqual(sent.body.policies, { ...h.requests[0].body.policies, ref: 'HEAD', commit: null });
  assert.deepEqual(sent.body.obligations, h.requests[0].body.obligations, 'the same frozen obligations');
  assert.deepEqual(sent.body.secrets, h.requests[0].body.secrets);
  assert.equal((await h.view()).canCheckAgain, false, 'a round is open');
});

test('check again / confirmed links come back marked unchanged since round 1, removed ones do not, and each is decided again', async t => {
  const h = await stoppedOnce(t);
  const round = await h.started();
  const policies = headPolicies();
  await h.stored(round.id, { proposals: [link(h.o, policies, 'FIN-001.1', 'Round 2 reason.'), link(h.c, policies, 'AAA-001.1')] });
  const shown = await h.latest();
  assert.deepEqual([shown.status, shown.policiesCommit], ['AWAITING_AUTHOR', HEAD]);
  assert.deepEqual(linksOf(h, shown), [['b', 'FIN-001.2', 1], ['c', 'AAA-001.1', null], ['o', 'FIN-001.1', 1], ['o', 'SEC-004.1', 1]]);
  const of = (o, id) => shown.proposals.find(p => p.obligationId === o.id && p.policy.policyObligationId === id);
  // Proposed again: this round's quote and reason. Not proposed again: what was recorded when it was first confirmed.
  assert.deepEqual([of(h.o, 'FIN-001.1').reason, of(h.o, 'FIN-001.1').policyLabel], ['Round 2 reason.', 'P2']);
  assert.deepEqual([of(h.b, 'FIN-001.2').reason, of(h.b, 'FIN-001.2').proposedBy, of(h.b, 'FIN-001.2').policyLabel], ['Round 1 reason.', ANALYST, 'P3']);
  assert.deepEqual([of(h.o, 'SEC-004.1').proposedBy, of(h.o, 'SEC-004.1').quote, of(h.o, 'SEC-004.1').policyLabel], [PERSON.author, null, 'P4']);
  assert.equal(of(h.b, 'FIN-001.2').policy.commitSha, HEAD, 'the snapshot is this round\'s');
  assert.deepEqual([shown.decisions, shown.items], [[], []], 'nothing is decided for the Author');
  const ready = (await h.notices('VERIFICATION_LINKS_READY')).at(-1);
  assert.deepEqual([ready.email, ready.message], [PERSON.author,
    'Verification round 2 for pull request #6 is ready. 4 proposed policy links are waiting for you to confirm. 3 of them were confirmed in an earlier round.']);
  const undecided = await h.call(`/api/policy-mapping-rounds/${round.id}/submit`, { method: 'POST', session: h.session, data: {
    requestKey: key(), proposalsDigest: shown.proposalsDigest,
    decisions: shown.proposals.filter(p => p.unchangedSinceRound === null).map(p => ({ proposalId: p.id, action: 'CONFIRM' })), added: [] } });
  assert.deepEqual([undecided.status, undecided.body.error], [400, 'DECISION_MISSING'], undecided.text);
  const passed = await h.submit();
  assert.equal(passed.status, 'PASSED');
  assert.equal((await h.view()).canCheckAgain, false);
  const refused = await h.again();
  assert.deepEqual([refused.status, refused.body.error], [409, 'VERIFICATION_PASSED'], refused.text);
});

test('check again / a reworded policy obligation is not carried over, whoever proposes it again', async t => {
  const h = await stoppedOnce(t);
  const round = await h.started();
  const policies = headPolicies({ reworded: { 'FIN-001.1': 'The person who requested a bank account change  cannot approve it.',
    'FIN-001.2': 'Every approval of a bank account change records the approver and the date.' } });
  await h.stored(round.id, { policies, proposals: [link(h.o, policies, 'FIN-001.1')] });
  assert.deepEqual(linksOf(h, await h.latest()), [['o', 'FIN-001.1', null], ['o', 'SEC-004.1', 1]], 'even one inner space is another statement');
});

test('check again / the number stays the first round that confirmed it, the latest decision wins, and a link that was missing for a round comes back', async t => {
  const h = await stoppedOnce(t);
  const second = await h.started();
  const without = headPolicies({ without: ['SEC-004.1'] });       // round 2's list lacks SEC-004.1
  await h.stored(second.id, { policies: without });
  assert.deepEqual(linksOf(h, await h.latest()), [['b', 'FIN-001.2', 1], ['o', 'FIN-001.1', 1]]);
  assert.equal((await h.submit({ remove: p => p.obligationId === h.b.id })).status, 'STOPPED');
  const third = await h.started({ requestKey: key(), aiConfirmed: false });
  assert.equal(third.round, 3);
  assert.equal(h.requests.at(-1).body.model, null);
  assert.equal(h.requests.at(-1).body.secrets.openrouterApiKey, undefined);
  await h.stored(third.id, { model: null, note: 'The Author started this round without AI.' });
  assert.deepEqual(linksOf(h, await h.latest()), [['o', 'FIN-001.1', 1], ['o', 'SEC-004.1', 1]], 'b\'s was removed in round 2');
  assert.equal((await h.notices('VERIFICATION_LINKS_READY')).at(-1).message,
    'Verification round 3 for pull request #6 is ready. Nothing was sent to a model. 2 links confirmed in an earlier round are listed again for you to confirm; link anything else by hand, then submit the round.');
});

test('check again / a suggestion can stand beside a link carried over, and is not counted as a missing policy', async t => {
  const h = await stoppedOnce(t);
  const round = await h.started();
  await h.stored(round.id, { suggestions: [suggestion(h)] });
  const shown = await h.latest();
  assert.deepEqual(shown.suggestions.map(s => s.obligationId), [h.o.id], 'the Author may still remove the carried link');
  assert.equal((await h.notices('VERIFICATION_LINKS_READY')).at(-1).message,
    'Verification round 2 for pull request #6 is ready. 3 proposed policy links are waiting for you to confirm. 3 of them were confirmed in an earlier round.');
});

test('check again / links confirmed against another policies repository are not carried over', async t => {
  const h = await stoppedOnce(t);
  const [{ config }] = await h.sql("SELECT config FROM application_integrations WHERE application_id = $1 AND kind = 'GITHUB_POLICIES'", [h.appId]);
  await h.sql("UPDATE application_integrations SET config = $2 WHERE application_id = $1 AND kind = 'GITHUB_POLICIES'",
    [h.appId, JSON.stringify({ ...JSON.parse(config), repository: 'acme/other-policies' })]);
  const round = await h.started();
  assert.equal(round.policiesRepository, 'acme/other-policies');
  await h.stored(round.id, {});
  assert.deepEqual(linksOf(h, await h.latest()), []);
});

test('check again / after a FAILED round; nothing was confirmed, so nothing is carried', async t => {
  const base = await running(t);
  const h = calls(base);
  assert.equal((await h.fail(h.roundId, { tenant: 'test', code: 'ANSWER_INVALID', message: 'Not valid.' })).status, 200);
  assert.equal((await h.view()).canCheckAgain, true);
  const round = await h.started();
  assert.deepEqual([round.round, round.policiesRef], [2, 'HEAD']);
  await h.stored(round.id, {});
  const shown = await h.latest();
  assert.deepEqual([shown.status, shown.proposals], ['AWAITING_AUTHOR', []]);
});

test('check again / only after a round ended STOPPED or FAILED, by an Author on the application; a refusal writes nothing', async t => {
  const h = calls(await frozen(t));
  const nothing = async () => [(await h.rounds()).length, h.requests.length,
    (await h.sql("SELECT count(*)::int AS n FROM ai_processing_consents WHERE purpose = 'AGENTS'"))[0].n];
  const refused = async (status, code, data, session, extra) => {
    const before = await nothing();
    const res = await h.again(data, session, extra);
    assert.equal(res.status, status, res.text);
    if (code) assert.equal(res.body.error, code, res.text);
    assert.deepEqual(await nothing(), before, code ?? String(status));
  };
  await refused(409, 'VERIFICATION_NOT_STARTED');
  assert.equal((await h.view()).canCheckAgain, false);
  const started = await h.start(input(h));
  await refused(409, 'ROUND_OPEN');
  await h.save(started.body.round.id, saved(h));
  await refused(409, 'ROUND_OPEN');
  await h.submit({ remove: () => true });                                  // STOPPED
  for (const session of [h.sessions.authority, h.sessions.viewer, h.sessions.other]) await refused(403, null, undefined, session);
  assert.equal((await h.read(h.sessions.authority)).body.canCheckAgain, false);
  const anonymous = await h.call(`${h.path}/check-again`, { method: 'POST', data: { requestKey: key(), aiConfirmed: true } });
  assert.equal(anonymous.status, 401);
  await refused(403, null, undefined, h.session, { csrf: 'not-the-token' });
  await refused(403, null, undefined, h.session, { from: 'https://evil.example' });
  await refused(400, 'UNKNOWN_FIELD', { requestKey: key(), aiConfirmed: true, digest: h.set.digest });
  await refused(400, 'UNKNOWN_FIELD', { requestKey: key(), aiConfirmed: true, tenant: 'test' });
  await refused(400, 'INVALID_FIELD', { requestKey: 'short', aiConfirmed: true });
  await refused(400, 'INVALID_FIELD', { requestKey: key() });
  const unknown = await h.call(`/api/frozen-sets/${randomUUID()}/verification/check-again`, { method: 'POST', session: h.session, data: { requestKey: key(), aiConfirmed: true } });
  assert.deepEqual([unknown.status, unknown.body.error], [404, 'FROZEN_SET_NOT_FOUND'], unknown.text);
  await h.workflow.archiveApplication(h.appId, { reason: 'Paused for the test.' }, author);
  await refused(409, 'APPLICATION_ARCHIVED');
  assert.equal((await h.view()).canCheckAgain, false);
});

test('check again / a repeat of the request returns the same round; two at once make one round', async t => {
  const h = await stoppedOnce(t);
  const data = { requestKey: key(), aiConfirmed: true };
  const [a, b] = await Promise.all([h.again(data), h.again(data)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 202], `${a.text} ${b.text}`);
  assert.equal(a.body.round.id, b.body.round.id);
  const replay = await h.again(data);
  assert.deepEqual([replay.status, replay.body.replayed, replay.body.round.id], [200, true, a.body.round.id]);
  assert.deepEqual([(await h.rounds()).length, h.requests.length], [2, 2]);
  await h.grant(author2, 'AUTHOR');
  const stolen = await h.again(data, h.sessions.other);
  assert.deepEqual([stolen.status, stolen.body.error], [409, 'REQUEST_KEY_REUSED'], stolen.text);

  assert.equal((await h.fail(a.body.round.id, { tenant: 'test', code: 'ANSWER_INVALID', message: 'Not valid.' })).status, 200);
  const [c, d] = await Promise.all([h.again(), h.again()]);
  assert.deepEqual([c.status, d.status].sort(), [202, 409], `${c.text} ${d.text}`);
  assert.equal((c.status === 409 ? c : d).body.error, 'ROUND_OPEN');
  assert.deepEqual([(await h.rounds()).length, h.requests.length], [3, 3]);
});

/** A set with round 1 RUNNING since `minutes` ago and no answer. */
async function silent(t, minutes) {
  const h = calls(await frozen(t));
  const round = randomUUID(), at = new Date(Date.now() - minutes * 60 * 1000).toISOString();
  await h.sql(`INSERT INTO policy_mapping_rounds (id, frozen_set_id, frozen_set_digest, round, policies_repository, policies_ref, policies_commit, status, request_key, started_by, started_at)
    VALUES ($1, $2, $3, 1, 'acme/policies', 'FROZEN_SET', $4, 'RUNNING', 'lateroundkey1', $5, $6)`, [round, h.set.id, h.set.digest, POLICIES_COMMIT, PERSON.author, at]);
  return { ...h, silentRound: round };
}

test('check again / a round with no answer for 60 minutes is ended and its starter told, then the next round starts', async t => {
  const h = await silent(t, 61);
  assert.equal((await h.view()).canCheckAgain, true);
  const round = await h.started();
  assert.equal(round.round, 2);
  const [first] = await h.rounds();
  assert.deepEqual([first.status, first.failure_code, !!first.finished_at], ['FAILED', 'ROUND_TIMED_OUT', true]);
  assert.deepEqual(await h.notices('VERIFICATION_FAILED'), [{ email: PERSON.author, ref: h.set.id,
    message: 'Verification round 1 for pull request #6 failed. The agents service gave no answer for 60 minutes, so the round ended. Use Check again to start a new round.' }]);
});

test('check again / a round inside its 60 minutes is still open', async t => {
  const h = await silent(t, 59);
  assert.equal((await h.view()).canCheckAgain, false);
  const res = await h.again();
  assert.deepEqual([res.status, res.body.error], [409, 'ROUND_OPEN'], res.text);
  // The open round is the reason given, even when something else would also refuse a new one.
  await h.sql("DELETE FROM application_integrations WHERE application_id = $1 AND kind = 'GITHUB_POLICIES'", [h.appId]);
  const still = await h.again();
  assert.deepEqual([still.status, still.body.error], [409, 'ROUND_OPEN'], still.text);
  assert.equal((await h.rounds())[0].status, 'RUNNING');
});

test('check again / when the new round is refused, the timed-out one is left as it was', async t => {
  const h = await silent(t, 61);
  await h.sql("DELETE FROM application_integrations WHERE application_id = $1 AND kind = 'GITHUB_POLICIES'", [h.appId]);
  const res = await h.again();
  assert.deepEqual([res.status, res.body.error], [409, 'POLICIES_NOT_CONFIGURED'], res.text);
  assert.deepEqual([(await h.rounds()).map(r => r.status), await h.notices('VERIFICATION_FAILED')], [['RUNNING'], []]);
});

test('check again / an agents service that cannot be reached ends the round FAILED; Check again works after it', async t => {
  const h = await stoppedOnce(t);
  h.answerWith(() => { throw new TypeError('fetch failed'); });
  const res = await h.again();
  assert.deepEqual([res.status, res.body.round.status, res.body.round.failureCode], [202, 'FAILED', 'AGENTS_UNAVAILABLE'], res.text);
  h.answerWith(() => new Response(JSON.stringify({ accepted: true }), { status: 202 }));
  const next = await h.started();
  assert.deepEqual([next.round, next.status], [3, 'RUNNING']);
  await h.stored(next.id, {});
  assert.deepEqual(linksOf(h, await h.latest()), [['b', 'FIN-001.2', 1], ['o', 'FIN-001.1', 1], ['o', 'SEC-004.1', 1]]);
});

test('check again / a stored frozen set that no longer matches its digest is never checked again', async t => {
  const h = calls(await frozen(t));
  const forged = randomUUID(), digest = 'sha256:' + '1'.repeat(64), at = new Date().toISOString();
  await h.sql(`INSERT INTO frozen_obligation_sets (id, evaluation_id, version, change_id, revision_id, head_sha, index_versions, body, digest, approved_by, rationale, approved_at)
    VALUES ($1, $2, 2, $3, $4, $5, '{}', $6, $7, 'authority@example.test', 'A body that was changed.', $8)`,
  [forged, h.evaluationId, h.set.changeId, h.set.revisionId, '1'.repeat(40), JSON.stringify({ ...h.set.body, rationale: 'changed' }), digest, at]);
  const round = randomUUID();
  await h.sql(`INSERT INTO policy_mapping_rounds (id, frozen_set_id, frozen_set_digest, round, policies_repository, policies_ref, policies_commit, status, request_key, started_by, started_at)
    VALUES ($1, $2, $3, 1, 'acme/policies', 'FROZEN_SET', $4, 'RUNNING', 'forgedround1', $5, $6)`, [round, forged, digest, 'a'.repeat(40), PERSON.author, at]);
  await h.sql("UPDATE policy_mapping_rounds SET status = 'FAILED', failure_code = 'ANSWER_INVALID', failure_message = 'x', finished_at = $2 WHERE id = $1", [round, at]);
  const res = await h.call(`/api/frozen-sets/${forged}/verification/check-again`, { method: 'POST', session: h.session, data: { requestKey: key(), aiConfirmed: true } });
  assert.deepEqual([res.status, res.body.error], [409, 'SET_INTEGRITY_FAILED'], res.text);
  assert.equal(h.requests.length, 0);
});
