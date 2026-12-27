/**
 * Verification of a frozen set, step 1 (spec/verification-workflow/SPEC-policy-mapping.md, Task 4): what the agents service
 * posts back for a round. Node checks every rule again; one wrong item refuses the whole save; save and fail work once, on a
 * RUNNING round, with the service token only. The cross-tenant negative is in evaluation-http.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { author } from './evaluation-http-fixture.mjs';
import { POLICIES_COMMIT, MODEL, PINNED, frozen, running, saved, suggestion, internal } from './policy-mapping-fixture.mjs';

const stored = async h => Object.fromEntries(await Promise.all(['policy_mapping_policies', 'policy_mapping_proposals', 'suggested_policies']
  .map(async table => [table, (await h.sql(`SELECT count(*)::int AS n FROM ${table} WHERE round_id = $1`, [h.roundId]))[0].n])));
const NOTHING = { policy_mapping_policies: 0, policy_mapping_proposals: 0, suggested_policies: 0 };
const notices = (h, s) => h.notes(s).then(n => n.notifications.filter(x => x.kind.startsWith('VERIFICATION_')));

test('verification results / a save stores the pinned list and the links, moves the round to AWAITING_AUTHOR and tells the starter, once', async t => {
  const h = await running(t);
  const done = await h.save(saved(h));
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(done.body, { status: 'AWAITING_AUTHOR', policies: 3, proposals: 1, suggestions: 0 });
  const [round] = (await h.read()).body.rounds;
  assert.deepEqual([round.status, round.model, round.note, round.policiesCommit, round.finishedAt], ['AWAITING_AUTHOR', MODEL, null, POLICIES_COMMIT, null]);
  assert.deepEqual(round.policies.map(p => [p.label, p.policyObligationId, p.statement, p.commitSha]), PINNED.map(p => [p.label, p.policyObligationId, p.statement, POLICIES_COMMIT]));
  const [link] = round.proposals;
  assert.deepEqual([link.obligationId, link.obligationVersion, link.policyLabel, link.proposedBy, link.policy.policyObligationId, link.quote],
    [h.o.id, h.o.version, 'P1', 'agent.policy_analyst', 'FIN-001.1', 'who requested a bank account change cannot approve it']);
  assert.deepEqual([round.decisions, round.items, round.suggestions], [[], [], []], 'nothing is decided by saving');
  // The Author who started it is told, once, with a link to the frozen set; nobody else is.
  const [note] = await notices(h, h.session);
  assert.deepEqual([note.kind, note.ref], ['VERIFICATION_LINKS_READY', h.set.id]);
  assert.equal(note.message, 'Verification round 1 for pull request #6 is ready. 1 proposed policy link is waiting for you to confirm.');
  assert.deepEqual([(await notices(h, h.sessions.authority)).length, (await notices(h, h.sessions.viewer)).length], [0, 0]);
  // Once: a second save, or a fail after the save, is refused and changes nothing.
  const again = await h.save(saved(h));
  assert.deepEqual([again.status, again.body.error], [409, 'ROUND_NOT_RUNNING']);
  const late = await h.fail({ tenant: 'test', code: 'ANSWER_INVALID', message: 'The answer could not be used.' });
  assert.deepEqual([late.status, late.body.error], [409, 'ROUND_NOT_RUNNING']);
  assert.deepEqual(await stored(h), { policy_mapping_policies: 3, policy_mapping_proposals: 1, suggested_policies: 0 });
  assert.equal((await notices(h, h.session)).length, 1);
});

test('verification results / a save keeps each rule\'s verifier, check and severity; a save without them leaves them not recorded', async t => {
  const h = await running(t);
  const named = [{ verifier: 'playwright', check: 'V1/self-approval', severity: 'critical' }, { verifier: '', check: '', severity: '' }, {}];
  const done = await h.save(saved(h, { policies: PINNED.map((p, i) => ({ ...p, ...named[i] })) }));
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(await h.sql('SELECT verifier, check_name, severity FROM policy_mapping_policies ORDER BY label'), [
    { verifier: 'playwright', check_name: 'V1/self-approval', severity: 'critical' },
    { verifier: '', check_name: '', severity: '' },                       // the policy names none
    { verifier: null, check_name: null, severity: null }]);              // never recorded
});

test('verification results / a save that breaks any rule is refused whole: nothing is stored and the round keeps RUNNING', async t => {
  const h = await running(t);
  const refused = async (data, status, error, label) => {
    const r = await h.save(data);
    assert.deepEqual([r.status, r.body?.error], [status, error], `${label}: ${r.text}`);
  };
  const link = over => saved(h, { proposals: [{ ...saved(h).proposals[0], ...over }] });
  const pin = (i, over) => PINNED.map((p, n) => (n === i ? { ...p, ...over } : p));
  await refused(link({ policyLabel: 'P9' }), 400, 'POLICY_LABEL_UNKNOWN', 'a label outside the pinned list');
  await refused(link({ quote: 'Who requested a bank account change cannot approve it' }), 400, 'QUOTE_NOT_EXACT', 'case counts');
  await refused(link({ quote: 'who requested a bank  account change' }), 400, 'QUOTE_NOT_EXACT', 'inner spaces count');
  await refused(link({ quote: 'who requested a bank account change cannot approve it' + '\u0301' }), 400, 'QUOTE_NOT_EXACT', 'Unicode counts');
  await refused(link({ obligationId: randomUUID() }), 400, 'OBLIGATION_UNKNOWN', 'an obligation outside the set');
  await refused(link({ obligationVersion: h.o.version + 1 }), 409, 'OBLIGATION_VERSION_MISMATCH', 'another version of the obligation');
  await refused(saved(h, { proposals: [saved(h).proposals[0], saved(h).proposals[0]] }), 400, 'PROPOSAL_DUPLICATED', 'the same link twice');
  const six = [...PINNED, ...PINNED.map((p, i) => ({ ...p, label: `P${i + 4}`, policyObligationId: `${p.policyObligationId}x` }))];
  await refused(saved(h, { policies: six, proposals: six.map(p => ({ ...saved(h).proposals[0], policyLabel: p.label, quote: p.statement })) }), 400, 'INVALID_FIELD',
    'at most 5 links per obligation');
  await refused(saved(h, { policies: pin(2, { policyId: 'SUGGESTED-1' }) }), 400, 'POLICY_ID_RESERVED', 'a suggestion\'s placeholder pinned as a policy');
  await refused(saved(h, { policies: pin(2, { policyObligationId: 'SUGGESTED-1.1' }) }), 400, 'POLICY_ID_RESERVED', 'a suggestion\'s placeholder pinned as an obligation');
  await refused(saved(h, { policies: pin(1, { policyObligationId: 'FIN-001.1' }) }), 400, 'POLICY_OBLIGATION_DUPLICATED', 'the same policy obligation pinned twice');
  await refused(saved(h, { policies: pin(1, { label: 'P7' }) }), 400, 'INVALID_FIELD', 'labels out of order');
  await refused(saved(h, { commit: 'f'.repeat(40), policies: PINNED.map(p => ({ ...p, commitSha: 'f'.repeat(40) })) }), 409, 'COMMIT_MISMATCH', 'another commit than round 1 names');
  await refused(saved(h, { policies: pin(0, { commitSha: 'f'.repeat(40) }) }), 409, 'COMMIT_MISMATCH', 'one row from another commit');
  await refused(saved(h, { policies: pin(0, { check: 'c'.repeat(201) }) }), 400, 'INVALID_FIELD', 'a check name too long to be whole');
  await refused(saved(h, { model: 'openai/gpt-x' }), 409, 'MODEL_NOT_CONFIRMED', 'a model the Author did not confirm');
  await refused(saved(h, { proposals: [], suggestions: [suggestion(h, { reasons: [{ text: 'x', factIds: [randomUUID()] }] })] }), 400, 'FACT_UNKNOWN', 'a fact not behind it');
  await refused(saved(h, { suggestions: [suggestion(h)] }), 400, 'SUGGESTION_WITH_LINKS', 'links and a suggestion for one obligation');
  await refused(saved(h, { proposals: [], suggestions: [suggestion(h, { label: 'SUGGESTED-2' })] }), 400, 'INVALID_FIELD', 'suggestions numbered from 1');
  await refused(saved(h, { proposals: [], suggestions: [suggestion(h, { shownSeverity: 'HIGH' })] }), 400, 'INVALID_FIELD', 'severity as the repository writes it');
  await refused(saved(h, { proposals: [], suggestions: [suggestion(h), suggestion(h, { label: 'SUGGESTED-2' })] }), 400, 'SUGGESTION_DUPLICATED', 'two suggestions for one obligation');
  await refused(saved(h, { decisions: [] }), 400, 'UNKNOWN_FIELD', 'a decision is the Author\'s, never the agents\'');
  await refused(link({ proposedBy: author.email }), 400, 'UNKNOWN_FIELD', 'who proposed it is the server\'s to write');
  await refused(saved(h, { model: null, note: 'No model.' }), 400, 'INVALID_FIELD', 'links with no model');
  await refused(saved(h, { model: null, note: null, proposals: [] }), 400, 'INVALID_FIELD', 'no model and no sentence why');
  await refused(saved(h, { tenant: 'beta' }), 409, 'TENANT_MISMATCH', 'another tenant');
  assert.deepEqual(await stored(h), NOTHING);
  assert.deepEqual([(await h.rounds())[0].status, (await notices(h, h.session)).length], ['RUNNING', 0]);
  // The same round still takes one valid save.
  assert.equal((await h.save(saved(h))).status, 200);
});

test('verification results / an obligation with no policy gets a suggestion, stored apart from links with its reasons and copy-ready text unchanged', async t => {
  const h = await running(t);
  const wanted = suggestion(h);
  const done = await h.save(saved(h, { proposals: [], suggestions: [wanted] }));
  assert.deepEqual([done.status, done.body.suggestions, done.body.proposals], [200, 1, 0], done.text);
  const [round] = (await h.read(h.sessions.viewer)).body.rounds;
  const [s] = round.suggestions;
  assert.deepEqual([s.label, s.obligationId, s.title, s.rule, s.shownSeverity, s.reasons, s.yamlText],
    ['SUGGESTED-1', h.o.id, wanted.title, wanted.rule, 'high', [{ text: wanted.reasons[0].text, factIds: [h.fact] }], wanted.yamlText]);
  assert.deepEqual(round.proposals, []);
  assert.equal((await notices(h, h.session))[0].message,
    'Verification round 1 for pull request #6 is ready. 1 obligation has no matching policy; a policy is suggested for it.');
});

test('verification results / a round the Author did not confirm for AI takes no model, no links and no suggestions, only the pinned list and why', async t => {
  const h = await running(t, { aiConfirmed: false });
  const refused = await h.save(saved(h));
  assert.deepEqual([refused.status, refused.body.error], [409, 'MODEL_NOT_CONFIRMED']);
  const smuggled = await h.save(saved(h, { model: null, note: 'No model was used.' }));
  assert.deepEqual([smuggled.status, smuggled.body.error], [400, 'INVALID_FIELD'], 'links with no model are refused');
  const done = await h.save(saved(h, { model: null, note: 'Nothing was sent to a model: the Author chose to link by hand.', proposals: [] }));
  assert.deepEqual([done.status, done.body], [200, { status: 'AWAITING_AUTHOR', policies: 3, proposals: 0, suggestions: 0 }], done.text);
  const [round] = (await h.read()).body.rounds;
  assert.deepEqual([round.model, round.note, round.aiConfirmed, round.policies.length], [null, 'Nothing was sent to a model: the Author chose to link by hand.', false, 3]);
  assert.equal((await notices(h, h.session))[0].message,
    'Verification round 1 for pull request #6 is ready. Nothing was sent to a model: link the obligations to policies by hand, then submit the round.');
});

test('verification results / a policy file the reader refused fails the round with POLICY_FILES_UNREADABLE, naming the files', async t => {
  const h = await running(t);
  const files = [{ file: 'policies/finance/fin-002.yaml', reason: 'not valid YAML' }, { file: 'policies/security/sec-004.yaml', reason: 'policy id SEC-004 is also in sec-005.yaml' }];
  const done = await h.fail({ tenant: 'test', code: 'POLICY_FILES_UNREADABLE', files });
  assert.deepEqual([done.status, done.body], [200, { status: 'FAILED', failureCode: 'POLICY_FILES_UNREADABLE' }], done.text);
  const [round] = (await h.read()).body.rounds;
  assert.equal(round.status, 'FAILED');
  assert.equal(round.failureMessage, '2 policy files could not be read, so the round stopped: policies/finance/fin-002.yaml (not valid YAML); '
    + 'policies/security/sec-004.yaml (policy id SEC-004 is also in sec-005.yaml). Fix them in the policies repository, then use Check again.');
  assert.equal(typeof round.finishedAt, 'string');
  assert.deepEqual([(await h.fail({ tenant: 'test', code: 'ANSWER_INVALID', message: 'Again.' })).body.error, (await h.save(saved(h))).body.error],
    ['ROUND_NOT_RUNNING', 'ROUND_NOT_RUNNING'], 'an ended round takes nothing more');
  assert.deepEqual(await stored(h), NOTHING);
  // Its starter is told (the user's decision 3a), with the reason, and a link to the frozen set; nobody else is.
  const [note] = await notices(h, h.session);
  assert.deepEqual([note.kind, note.ref], ['VERIFICATION_FAILED', h.set.id]);
  assert.match(note.message, /^Verification round 1 for pull request #6 failed\. 2 policy files could not be read, so the round stopped: policies\/finance\/fin-002\.yaml/);
  assert.deepEqual([(await notices(h, h.session)).length, (await notices(h, h.sessions.authority)).length], [1, 0]);
});

test('verification results / a fail carries a code and a sentence; the server\'s own codes and mixed shapes are refused', async t => {
  const h = await running(t);
  const refused = async (data, error, label) => {
    const r = await h.fail({ tenant: 'test', ...data });
    assert.deepEqual([r.status, r.body.error], [error === 'TENANT_MISMATCH' ? 409 : 400, error], label);
  };
  await refused({ code: 'POLICY_COMMIT_UNKNOWN', message: 'Claimed by the agents.' }, 'INVALID_FIELD', 'written by the server only');
  await refused({ code: 'AGENTS_UNAVAILABLE', message: 'Claimed by the agents.' }, 'INVALID_FIELD', 'written by the server only');
  await refused({ code: 'ROUND_TIMED_OUT', message: 'Claimed by the agents.' }, 'INVALID_FIELD', 'written by the server only');
  await refused({ code: 'bad code', message: 'x' }, 'INVALID_FIELD', 'a code is upper-case');
  await refused({ code: 'ANSWER_INVALID' }, 'INVALID_FIELD', 'a sentence is required');
  await refused({ code: 'ANSWER_INVALID', message: 'x'.repeat(501) }, 'INVALID_FIELD', 'at most 500 characters');
  await refused({ code: 'ANSWER_INVALID', message: 'x', files: [{ file: 'a.yaml', reason: 'r' }] }, 'INVALID_FIELD', 'files only for unreadable files');
  await refused({ code: 'POLICY_FILES_UNREADABLE', message: 'x', files: [{ file: 'a.yaml', reason: 'r' }] }, 'INVALID_FIELD', 'that sentence is the server\'s');
  await refused({ code: 'POLICY_FILES_UNREADABLE', files: [] }, 'INVALID_FIELD', 'at least one file');
  await refused({ code: 'ANSWER_INVALID', message: 'x', status: 'PASSED' }, 'UNKNOWN_FIELD', 'no status from the agents');
  await refused({ code: 'ANSWER_INVALID', message: 'x', tenant: 'beta' }, 'TENANT_MISMATCH', 'another tenant');
  assert.equal((await h.rounds())[0].status, 'RUNNING');
  const done = await h.fail({ tenant: 'test', code: 'ANSWER_INVALID', message: 'The Policy Analyst\'s answer failed the checks three times.' });
  assert.equal(done.status, 200, done.text);
  const [row] = await h.rounds();
  assert.deepEqual([row.status, row.failure_code, row.failure_message], ['FAILED', 'ANSWER_INVALID', 'The Policy Analyst\'s answer failed the checks three times.']);
});

test('verification results / many unreadable files: the sentence names the first ones and counts the rest, within 500 characters', async t => {
  const h = await running(t);
  const files = Array.from({ length: 40 }, (_, i) => ({ file: `policies/area-${i}/${'long-name-'.repeat(20)}${i}.yaml`, reason: 'not valid YAML: mapping values are not allowed here' }));
  assert.equal((await h.fail({ tenant: 'test', code: 'POLICY_FILES_UNREADABLE', files })).status, 200);
  const [row] = await h.rounds();
  assert.ok([...row.failure_message].length <= 500, row.failure_message);
  assert.match(row.failure_message, /^40 policy files could not be read, so the round stopped: policies\/area-0\/.*…/);
  assert.match(row.failure_message, /; and 3[0-9] more\. Fix them in the policies repository, then use Check again\.$/);
});

test('verification results / only the agents service\'s token is accepted; a person\'s session is not', async t => {
  const h = await running(t);
  for (const [label, options] of [['no token', { token: null }], ['a wrong token', { token: 'not-the-token' }], ['a session cookie', { token: null, cookie: h.session.cookie }]]) {
    assert.equal((await h.save(saved(h), options)).status, 401, label);
    assert.equal((await h.fail({ tenant: 'test', code: 'ANSWER_INVALID', message: 'x' }, options)).status, 401, label);
  }
  const asPerson = await h.call(`/internal/policy-mapping-rounds/${h.roundId}/save`, { method: 'POST', session: h.session, data: saved(h) });
  assert.equal(asPerson.status, 401, 'a signed-in person with the CSRF token is still not the agents service');
  const unknown = await internal(h, randomUUID(), 'save', saved(h));
  assert.deepEqual([unknown.status, unknown.body.error], [404, 'ROUND_NOT_FOUND']);
  assert.deepEqual([(await h.rounds())[0].status, await stored(h)], ['RUNNING', NOTHING]);
});

test('verification results / two results at once: the round\'s lock lets one through, and the other is refused', async t => {
  const h = await running(t);
  const results = await Promise.all([h.save(saved(h)), h.fail({ tenant: 'test', code: 'ANSWER_INVALID', message: 'A second, late result.' }), h.save(saved(h))]);
  assert.deepEqual(results.filter(r => r.status === 200).length, 1, results.map(r => r.text).join(' | '));
  assert.deepEqual(results.filter(r => r.status === 409).map(r => r.body.error), ['ROUND_NOT_RUNNING', 'ROUND_NOT_RUNNING']);
  const counts = await stored(h);
  assert.ok(counts.policy_mapping_policies === 0 || counts.policy_mapping_policies === 3, 'all of one save, or none');
});

test('verification results / a Check-again round\'s commit is written once, with its results; round 1 keeps the frozen set\'s', async t => {
  const h = await running(t);
  assert.equal((await h.fail({ tenant: 'test', code: 'ANSWER_INVALID', message: 'Round 1 failed.', commit: POLICIES_COMMIT })).status, 200);
  // Round 2, as Check again will create it (Task 7): at the policies repository's head, no commit yet.
  const head = 'b'.repeat(40), round2 = randomUUID(), consent = randomUUID(), at = new Date().toISOString();
  await h.sql(`INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at) VALUES ($1, $2, 'AGENTS', 'openrouter', $3, $4, $5)`,
    [consent, h.appId, MODEL, author.email, at]);
  await h.sql(`INSERT INTO policy_mapping_rounds (id, frozen_set_id, frozen_set_digest, round, policies_repository, policies_ref, status, request_key, ai_consent_id, started_by, started_at)
    VALUES ($1, $2, $3, 2, 'acme/policies', 'HEAD', 'RUNNING', 'checkagainkey1', $4, 'author@example.test', $5)`, [round2, h.set.id, h.set.digest, consent, at]);
  const done = await internal(h, round2, 'save', saved(h, { commit: head, policies: PINNED.map(p => ({ ...p, commitSha: head })) }));
  assert.equal(done.status, 200, done.text);
  const rows = await h.rounds();
  assert.deepEqual(rows.map(r => [r.round, r.status, r.policies_commit]), [[1, 'FAILED', POLICIES_COMMIT], [2, 'AWAITING_AUTHOR', head]]);
  // A HEAD round that fails records the commit it read, when it got that far.
  const round3 = randomUUID();
  await h.sql("UPDATE policy_mapping_rounds SET status = 'STOPPED', submitted_by = 'author@example.test', submitted_at = $2, submit_request_key = 'resultsubmit1', finished_at = $2 WHERE id = $1", [round2, new Date().toISOString()]);
  await h.sql(`INSERT INTO policy_mapping_rounds (id, frozen_set_id, frozen_set_digest, round, policies_repository, policies_ref, status, request_key, started_by, started_at)
    VALUES ($1, $2, $3, 3, 'acme/policies', 'HEAD', 'RUNNING', 'checkagainkey2', 'author@example.test', $4)`, [round3, h.set.id, h.set.digest, new Date().toISOString()]);
  assert.equal((await internal(h, round3, 'fail', { tenant: 'test', code: 'POLICY_FILES_UNREADABLE', files: [{ file: 'a.yaml', reason: 'not valid YAML' }], commit: 'c'.repeat(40) })).status, 200);
  assert.equal((await h.rounds())[2].policies_commit, 'c'.repeat(40));
});

test('verification results / the starter is told only while they hold a role on the application', async t => {
  const h = await running(t);
  await h.sql('DELETE FROM application_roles WHERE application_id = $1 AND user_id = (SELECT id FROM workspace_users WHERE email = $2)', [h.appId, author.email]);
  assert.equal((await h.save(saved(h))).status, 200);
  assert.equal((await h.sql("SELECT count(*)::int AS n FROM notifications WHERE kind LIKE 'VERIFICATION_%'"))[0].n, 0);
});

test('verification results / a full-size save: 500 pinned policy obligations of 4000 characters each are stored in one save', async t => {
  const h = await running(t);
  const policies = Array.from({ length: 500 }, (_, i) => ({ label: `P${i + 1}`, policyId: `POL-${String(Math.floor(i / 5)).padStart(3, '0')}`,
    policyTitle: 'Large policy '.repeat(30).trim(), policyObligationId: `POL-${String(Math.floor(i / 5)).padStart(3, '0')}.${(i % 5) + 1}`,
    statement: `Obligation ${i}: `.padEnd(4000, 'é'), file: `policies/area-${i}/${'f'.repeat(400)}.yaml`, blobSha: '3c'.repeat(20), commitSha: POLICIES_COMMIT }));
  const body = saved(h, { policies, proposals: [{ ...saved(h).proposals[0], policyLabel: 'P500', quote: policies[499].statement.slice(0, 1000) }],
    note: 'n'.repeat(500) });
  assert.ok(Buffer.byteLength(JSON.stringify(body)) > 4 * 1024 * 1024, 'the body is past 4 MiB');
  const done = await h.save(body);
  assert.deepEqual([done.status, done.body?.policies], [200, 500], done.text.slice(0, 300));
  assert.equal((await h.read()).body.rounds[0].policies[499].statement, policies[499].statement);
});

test('verification results / a round with no answer for 60 minutes is shown timed out; a late result ends it FAILED, tells its starter, and is refused', async t => {
  const h = await frozen(t);
  const round = randomUUID(), late = new Date(Date.now() - 61 * 60 * 1000).toISOString();
  await h.sql(`INSERT INTO policy_mapping_rounds (id, frozen_set_id, frozen_set_digest, round, policies_repository, policies_ref, policies_commit, status, request_key, started_by, started_at)
    VALUES ($1, $2, $3, 1, 'acme/policies', 'FROZEN_SET', $4, 'RUNNING', 'lateroundkey1', 'author@example.test', $5)`, [round, h.set.id, h.set.digest, POLICIES_COMMIT, late]);
  const [shown] = (await h.read()).body.rounds;
  assert.deepEqual([shown.status, shown.timedOut], ['RUNNING', true], 'reading shows it and writes nothing');
  assert.equal((await h.rounds())[0].status, 'RUNNING');
  const refused = await internal(h, round, 'save', saved(h, { model: null, note: 'No model.', proposals: [] }));
  assert.deepEqual([refused.status, refused.body.error], [409, 'ROUND_TIMED_OUT'], refused.text);
  const [row] = await h.rounds();
  assert.deepEqual([row.status, row.failure_code, row.failure_message, typeof row.finished_at], ['FAILED', 'ROUND_TIMED_OUT',
    'The agents service gave no answer for 60 minutes, so the round ended. Use Check again to start a new round.', 'string']);
  assert.equal((await h.sql('SELECT count(*)::int AS n FROM policy_mapping_policies WHERE round_id = $1', [round]))[0].n, 0, 'none of the late result is kept');
  const [note] = await notices(h, h.session);
  assert.deepEqual([note.kind, note.ref], ['VERIFICATION_FAILED', h.set.id]);
  assert.equal((await internal(h, round, 'fail', { tenant: 'test', code: 'ANSWER_INVALID', message: 'Late.' })).body.error, 'ROUND_NOT_RUNNING');
  assert.equal((await h.read()).body.rounds[0].timedOut, false, 'an ended round is not running, so not timed out');
});

test('verification results / a round inside its 60 minutes is not timed out and takes its result', async t => {
  const h = await frozen(t);
  const round = randomUUID(), recent = new Date(Date.now() - 59 * 60 * 1000).toISOString();
  await h.sql(`INSERT INTO policy_mapping_rounds (id, frozen_set_id, frozen_set_digest, round, policies_repository, policies_ref, policies_commit, status, request_key, started_by, started_at)
    VALUES ($1, $2, $3, 1, 'acme/policies', 'FROZEN_SET', $4, 'RUNNING', 'recentroundk1', 'author@example.test', $5)`, [round, h.set.id, h.set.digest, POLICIES_COMMIT, recent]);
  assert.equal((await h.read()).body.rounds[0].timedOut, false);
  const done = await internal(h, round, 'save', saved(h, { model: null, note: 'No model.', proposals: [] }));
  assert.equal(done.status, 200, done.text);
});
