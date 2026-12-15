/**
 * PR evaluation over HTTP (obligation workflow, phase 3): open pull requests with their status, and evaluations
 * pinned to one exact head commit — superseded, replayed, refused when the head moved, cancelled.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, author, author2, viewer, registration } from './evaluation-http-fixture.mjs';
import { json, leaks } from './evaluation-fakes.mjs';

const H1 = '1'.repeat(40), H2 = '2'.repeat(40), BASE = 'b'.repeat(40);
const key = () => randomUUID().replaceAll('-', '');

async function ready(t) {
  const h = await fixture(t), session = await h.login(author);
  const github = { head: H1, state: 'open', baseRepo: 1 };
  const pull = number => ({ number, state: github.state, merged: false, draft: false, title: `PR ${number}`, user: { login: 'dev' }, updated_at: '2026-12-01T10:00:00Z',
    head: { sha: github.head, ref: 'feature/x' }, base: { sha: BASE, ref: 'main', repo: { id: github.baseRepo, full_name: 'acme/app' } } });
  h.setNet({ '*': url => {
    const u = new URL(url);
    if (u.pathname === '/repos/acme/app/pulls' && u.searchParams.get('state') === 'open') return json(200, github.state === 'open' ? [pull(6)] : []);
    if (u.pathname === '/repos/acme/app/pulls/6') return json(200, pull(6));
    if (u.pathname === '/repos/acme/app/pulls/7') return json(200, pull(7));
    if (u.pathname === '/repos/acme/app/pulls/99') return json(404, { message: 'Not Found' });
    return json(599, { message: 'unexpected ' + url });
  } });
  const app = await h.call('/api/registrations', { method: 'POST', session, data: registration() });
  assert.equal(app.status, 201, app.text);
  const appId = app.body.application.id;
  const change = await h.call(`/api/applications/${appId}/changes`, { method: 'POST', session, data: { form: { title: 'Bank-account approval', changeType: 'FEATURE' } } });
  assert.equal(change.status, 201, change.text);
  const githubCalls = () => h.net().calls.filter(c => c.url.includes('/repos/acme/app/pulls')).length;
  const evaluate = (data, s = session) => h.call(`/api/changes/${change.body.change.id}/evaluations`, { method: 'POST', session: s,
    data: { pullNumber: 6, expectedHeadSha: H1, aiConfirmed: true, requestKey: key(), ...data } });
  const grant = async (account, role) => {
    const [row] = await h.sql('SELECT id FROM workspace_users WHERE email = $1', [account.email]);
    await h.sql("INSERT INTO application_roles VALUES ($1, $2, $3, 'operator@example.test', $4)", [appId, row.id, role, new Date().toISOString()]);
  };
  return { ...h, session, appId, changeId: change.body.change.id, github, githubCalls, evaluate, grant };
}

test('runs HTTP / evaluate pins the exact head, records the consent and a revision for that commit, and is at most once', async t => {
  const h = await ready(t);
  const requestKey = key();
  const first = await h.evaluate({ requestKey });
  assert.equal(first.status, 201, first.text);
  assert.deepEqual([first.body.status, first.body.headSha, first.body.baseSha, first.body.pullNumber, first.body.final], ['QUEUED', H1, BASE, 6, false]);
  assert.equal(first.body.llmModel, 'anthropic/claude-sonnet-4.5');
  const [revision] = await h.sql('SELECT source_revision FROM change_revisions WHERE id = $1', [first.body.revisionId]);
  assert.equal(revision.source_revision, H1);
  const [consent] = await h.sql('SELECT c.purpose, c.provider, c.model, c.confirmed_by FROM evaluations e JOIN ai_processing_consents c ON c.id = e.ai_consent_id WHERE e.id = $1', [first.body.id]);
  assert.deepEqual([consent.purpose, consent.provider, consent.model, consent.confirmed_by], ['AGENTS', 'openrouter', 'anthropic/claude-sonnet-4.5', author.email]);
  const replay = await h.evaluate({ requestKey });
  assert.equal(replay.status, 200); assert.equal(replay.body.replayed, true); assert.equal(replay.body.id, first.body.id);
  const busy = await h.evaluate({});
  assert.equal(busy.status, 409); assert.equal(busy.body.error, 'EVALUATION_IN_PROGRESS');
  assert.equal((await h.evaluate({ aiConfirmed: false })).body.error, 'AI_CONFIRMATION_REQUIRED');
  assert.equal((await h.evaluate({ expectedHeadSha: 'abc' })).body.error, 'INVALID_FIELD');
  assert.equal((await h.evaluate({ pullNumber: 99 })).body.error, 'PULL_NOT_FOUND');
  assert.equal((await h.sql("SELECT count(*) AS n FROM evaluations"))[0].n, '1');
  // The same key with other inputs is refused, never answered with the other evaluation.
  const reused = await h.evaluate({ requestKey, expectedHeadSha: H2 });
  assert.equal(reused.status, 409); assert.equal(reused.body.error, 'REQUEST_KEY_REUSED');
  assert.deepEqual(leaks(first.text), []);
});

test('runs HTTP / one pull request per change: another pull request is refused, until the first evaluation is abandoned', async t => {
  const h = await ready(t);
  const first = await h.evaluate({});
  assert.equal(first.status, 201, first.text);
  const other = await h.evaluate({ pullNumber: 7 });
  assert.equal(other.status, 409, other.text); assert.equal(other.body.error, 'CHANGE_HAS_OTHER_PULL');
  assert.match(other.body.message, /already belongs to pull request #6 \(evaluated at 1111111\).*new change for pull request #7/);
  // Refused with nothing left behind: no second evaluation, and no extra revision (the captured one and #6's only).
  assert.equal((await h.sql('SELECT count(*) AS n FROM evaluations'))[0].n, '1');
  assert.equal((await h.sql('SELECT count(*) AS n FROM change_revisions WHERE change_id = $1', [h.changeId]))[0].n, '2');
  // The same pull request at a new commit is still the same change's next version; the other one stays refused.
  h.github.head = H2;
  assert.equal((await h.evaluate({ expectedHeadSha: H2 })).status, 201);
  assert.equal((await h.evaluate({ pullNumber: 7, expectedHeadSha: H2 })).body.error, 'CHANGE_HAS_OTHER_PULL');
});

test('runs HTTP / a cancelled or failed first evaluation leaves the change free for another pull request', async t => {
  const h = await ready(t);
  const first = await h.evaluate({});
  assert.equal((await h.evaluate({ pullNumber: 7 })).body.error, 'CHANGE_HAS_OTHER_PULL');
  assert.equal((await h.call(`/api/evaluations/${first.body.id}/cancel`, { method: 'POST', session: h.session, data: {} })).status, 200);
  const free = await h.evaluate({ pullNumber: 7 });
  assert.equal(free.status, 201, free.text);
});

test('runs HTTP / a commit that belongs to an older revision is refused up front and changes nothing', async t => {
  const h = await ready(t);
  const first = await h.evaluate({});
  assert.equal(first.status, 201, first.text);
  h.github.head = H2;
  const second = await h.evaluate({ expectedHeadSha: H2 });
  assert.equal(second.status, 201, second.text);
  // The pull request goes back to the first commit, which belongs to revision 2 while the change is on revision 3.
  h.github.head = H1;
  const stale = await h.evaluate({ expectedHeadSha: H1 });
  assert.equal(stale.status, 409, stale.text); assert.equal(stale.body.error, 'REVISION_CONFLICT');
  assert.match(stale.body.message, /1111111 belongs to revision 2.*revision 3 \(commit 2222222\)/);
  // Refused before anything was written: the open evaluation is untouched and no new one exists.
  assert.equal((await h.call(`/api/evaluations/${second.body.id}`, { session: h.session })).body.status, 'QUEUED');
  assert.equal((await h.sql('SELECT count(*) AS n FROM evaluations'))[0].n, '2');
});

test('runs HTTP / simultaneous starts: the same key answers one evaluation; different keys create one and refuse the other', async t => {
  const h = await ready(t);
  const requestKey = key();
  const same = await Promise.all([h.evaluate({ requestKey }), h.evaluate({ requestKey })]);
  assert.deepEqual(same.map(r => r.status).sort(), [200, 201], same.map(r => r.text).join('\n'));
  assert.equal(same[0].body.id, same[1].body.id);
  await h.call(`/api/evaluations/${same[0].body.id}/cancel`, { method: 'POST', session: h.session, data: {} });
  const different = await Promise.all([h.evaluate({}), h.evaluate({})]);
  assert.deepEqual(different.map(r => r.status).sort(), [201, 409], different.map(r => r.text).join('\n'));
  // The revision for this commit exists, so both reach the insert: the one-open index decides, in words.
  assert.equal(different.find(r => r.status === 409).body.error, 'EVALUATION_IN_PROGRESS');
  assert.equal((await h.sql("SELECT count(*) AS n FROM evaluations WHERE status = 'QUEUED'"))[0].n, '1');
});

test('runs HTTP / a moved head is refused; evaluating the new head supersedes the open evaluation', async t => {
  const h = await ready(t);
  const first = await h.evaluate({});
  h.github.head = H2;
  const moved = await h.evaluate({});
  assert.equal(moved.status, 409); assert.equal(moved.body.error, 'PR_HEAD_CHANGED'); assert.match(moved.body.message, /2222222/);
  const second = await h.evaluate({ expectedHeadSha: H2 });
  assert.equal(second.status, 201, second.text);
  const old = await h.call(`/api/evaluations/${first.body.id}`, { session: h.session });
  assert.deepEqual([old.body.status, old.body.supersededBy, old.body.final], ['SUPERSEDED', second.body.id, true]);
  const events = await h.call(`/api/evaluations/${first.body.id}/events?after=0`, { session: h.session });
  assert.deepEqual(events.body.events.map(e => e.kind), ['QUEUED', 'SUPERSEDED']);
  // Three revisions: the captured one, H1 and H2; each evaluation keeps its own.
  assert.deepEqual((await h.sql('SELECT source_revision FROM change_revisions WHERE change_id = $1 ORDER BY revision_number', [h.changeId])).map(r => r.source_revision), ['', H1, H2]);
  // Cancelled, then the same commit again: the existing revision is reused, not duplicated.
  assert.equal((await h.call(`/api/evaluations/${second.body.id}/cancel`, { method: 'POST', session: h.session, data: {} })).status, 200);
  const again = await h.evaluate({ expectedHeadSha: H2 });
  assert.equal(again.status, 201, again.text); assert.equal(again.body.revisionId, second.body.revisionId);
  h.github.state = 'closed';
  assert.equal((await h.evaluate({ expectedHeadSha: H2 })).body.error, 'PULL_NOT_OPEN');
  h.github.state = 'open'; h.github.baseRepo = 999;
  assert.equal((await h.evaluate({ expectedHeadSha: H2 })).status, 502);
});

test('runs HTTP / open pull requests show the status for their current head', async t => {
  const h = await ready(t);
  const list = async () => (await h.call(`/api/applications/${h.appId}/pulls`, { session: h.session })).body;
  let body = await list();
  assert.equal(body.repository, 'acme/app');
  assert.deepEqual(body.pulls.map(p => [p.number, p.headSha, p.status]), [[6, H1, 'NEEDS_EVALUATION']]);
  assert.deepEqual(body.changes.map(c => c.title), ['Bank-account approval']);
  const evaluation = (await h.evaluate({})).body;
  body = await list();
  assert.deepEqual([body.pulls[0].status, body.pulls[0].evaluationId], ['IN_PROGRESS', evaluation.id]);
  await h.sql("UPDATE evaluations SET status = 'FROZEN', finished_at = $1, updated_at = $1 WHERE id = $2", [new Date().toISOString(), evaluation.id]);
  assert.equal((await list()).pulls[0].status, 'OBLIGATIONS_FROZEN');
  h.github.head = H2;
  body = await list();
  assert.deepEqual([body.pulls[0].status, body.pulls[0].evaluatedSha], ['NEW_COMMITS', H1]);
});

test('runs HTTP / roles: Viewers read and follow, only Authors evaluate or cancel; no role means no GitHub call', async t => {
  const h = await ready(t);
  const evaluation = (await h.evaluate({})).body;
  await h.grant(viewer, 'VIEWER');
  const v = await h.login(viewer);
  assert.equal((await h.call(`/api/applications/${h.appId}/pulls`, { session: v })).status, 200);
  assert.equal((await h.call(`/api/evaluations/${evaluation.id}`, { session: v })).status, 200);
  assert.equal((await h.call(`/api/evaluations/${evaluation.id}/events?after=0`, { session: v })).status, 200);
  assert.equal((await h.call(`/api/evaluations/${evaluation.id}/cancel`, { method: 'POST', session: v, data: {} })).status, 403);
  assert.equal((await h.evaluate({}, v)).status, 403);
  const before = h.githubCalls(), other = await h.login(author2);
  assert.equal((await h.call(`/api/applications/${h.appId}/pulls`, { session: other })).status, 403);
  assert.equal((await h.evaluate({}, other)).status, 403);
  assert.equal((await h.call(`/api/evaluations/${evaluation.id}`, { session: other })).status, 403);
  assert.equal(h.githubCalls(), before);
  assert.equal((await h.call(`/api/evaluations/${evaluation.id}/events?after=-1`, { session: h.session })).status, 400);
  assert.equal((await h.call(`/api/evaluations/${evaluation.id}/events?since=1`, { session: h.session })).body.error, 'UNSUPPORTED_QUERY');
  assert.equal((await h.call(`/api/evaluations/${randomUUID()}`, { session: h.session })).status, 404);
  const cancelled = await h.call(`/api/evaluations/${evaluation.id}/cancel`, { method: 'POST', session: h.session, data: {} });
  assert.equal(cancelled.body.status, 'CANCELLED');
  assert.equal((await h.call(`/api/evaluations/${evaluation.id}/cancel`, { method: 'POST', session: h.session, data: {} })).body.error, 'EVALUATION_FINAL');
  const events = (await h.call(`/api/evaluations/${evaluation.id}/events?after=1`, { session: h.session })).body;
  assert.deepEqual([events.final, events.events.map(e => e.kind)], [true, ['CANCELLED']]);
});

test('runs HTTP / a failed or interrupted evaluation can be evaluated again at the same commit; a lost run is marked interrupted', async t => {
  const h = await ready(t);
  const first = (await h.evaluate({})).body;
  await h.sql("UPDATE evaluations SET status = 'FAILED', failure_code = 'EXTERNAL_AI_DISABLED', updated_at = $1 WHERE id = $2", [new Date().toISOString(), first.id]);
  assert.deepEqual((await h.call(`/api/applications/${h.appId}/pulls`, { session: h.session })).body.pulls.map(p => [p.status, p.evaluationId, p.changeId]),
    [['EVALUATION_FAILED', first.id, h.changeId]]);
  const again = await h.evaluate({});
  assert.equal(again.status, 201, again.text);
  assert.equal((await h.call(`/api/evaluations/${first.id}`, { session: h.session })).body.status, 'SUPERSEDED');
  assert.equal(again.body.revisionId, first.revisionId, 'the same commit keeps its revision');
  // A running one at the same head is still refused.
  await h.sql("UPDATE evaluations SET status = 'ANALYSING', heartbeat_at = $1, updated_at = $1 WHERE id = $2", [new Date().toISOString(), again.body.id]);
  assert.equal((await h.evaluate({})).body.error, 'EVALUATION_IN_PROGRESS');
  assert.equal((await h.call(`/api/applications/${h.appId}/pulls`, { session: h.session })).body.pulls[0].status, 'IN_PROGRESS');
  // No heartbeat for over 30 minutes: the next read marks it INTERRUPTED, with an event, and it can be replaced.
  await h.sql('UPDATE evaluations SET heartbeat_at = $1 WHERE id = $2', [new Date(Date.now() - 31 * 60 * 1000).toISOString(), again.body.id]);
  const read = (await h.call(`/api/evaluations/${again.body.id}`, { session: h.session })).body;
  assert.deepEqual([read.status, read.failureCode], ['INTERRUPTED', 'HEARTBEAT_LOST']);
  const events = (await h.call(`/api/evaluations/${again.body.id}/events?after=0`, { session: h.session })).body.events.map(e => e.kind);
  assert.deepEqual(events.slice(-1), ['INTERRUPTED']);
  assert.equal((await h.evaluate({})).status, 201);
  // A live one is never marked: a fresh heartbeat stays as it is.
  const live = (await h.call(`/api/applications/${h.appId}/pulls`, { session: h.session })).body.pulls[0];
  await h.sql("UPDATE evaluations SET status = 'ANALYSING', heartbeat_at = $1 WHERE id = $2", [new Date().toISOString(), live.evaluationId]);
  assert.equal((await h.call(`/api/evaluations/${live.evaluationId}`, { session: h.session })).body.status, 'ANALYSING');
});

test('runs HTTP / a deleted change: refused while running; then not offered, not evaluated, and its pull request is free', async t => {
  const h = await ready(t);
  const first = (await h.evaluate({})).body;
  const post = path => h.call(`/api/changes/${h.changeId}/${path}`, { method: 'POST', session: h.session, data: {} });
  const pulls = async () => (await h.call(`/api/applications/${h.appId}/pulls`, { session: h.session })).body;
  const busy = await post('archive');
  assert.equal(busy.status, 409, busy.text); assert.equal(busy.body.error, 'CHANGE_BUSY');
  await h.call(`/api/evaluations/${first.id}/cancel`, { method: 'POST', session: h.session, data: {} });
  assert.equal((await post('archive')).status, 200);
  const hidden = await pulls();
  assert.deepEqual(hidden.changes, []);
  assert.deepEqual([hidden.pulls[0].status, hidden.pulls[0].evaluationId, hidden.pulls[0].changeId], ['NEEDS_EVALUATION', null, undefined]);
  const before = h.githubCalls(), refused = await h.evaluate({});
  assert.equal(refused.status, 409); assert.equal(refused.body.error, 'CHANGE_ARCHIVED');
  assert.equal(h.githubCalls(), before, 'refused before GitHub is asked');
  assert.equal((await h.sql('SELECT count(*) AS n FROM evaluations'))[0].n, '1', 'the earlier evaluation is kept');
  assert.equal((await post('restore')).status, 200);
  assert.equal((await pulls()).pulls[0].changeId, h.changeId);
});

test('runs HTTP / a stopped evaluation at the current head is named in the pull list, so it can be restarted with the same consent', async t => {
  const h = await ready(t);
  const pulls = async (s = h.session) => (await h.call(`/api/applications/${h.appId}/pulls`, { session: s })).body.pulls[0];
  assert.equal((await pulls()).stopped, undefined, 'never evaluated: nothing to restart');
  const first = (await h.evaluate({})).body;
  assert.equal((await pulls()).stopped, undefined, 'a running evaluation is not stopped');
  await h.call(`/api/evaluations/${first.id}/cancel`, { method: 'POST', session: h.session, data: {} });
  const cancelled = await pulls();
  assert.deepEqual([cancelled.status, cancelled.evaluationId, cancelled.changeId], ['NEEDS_EVALUATION', null, h.changeId]);
  assert.deepEqual(cancelled.stopped, { evaluationId: first.id, status: 'CANCELLED', changeId: h.changeId, llmModel: 'anthropic/claude-sonnet-4.5',
    consentedByMe: true, published: false });
  // The consent is the person's own: another Author sees the stopped evaluation but did not confirm it.
  await h.grant(author2, 'AUTHOR');
  assert.equal((await pulls(await h.login(author2))).stopped.consentedByMe, false);
  // Restart is the ordinary evaluate: same commit, same revision, a new evaluation and its own consent record.
  const again = await h.evaluate({});
  assert.equal(again.status, 201, again.text);
  assert.equal(again.body.revisionId, first.revisionId);
  assert.equal((await h.sql('SELECT count(DISTINCT ai_consent_id) AS n FROM evaluations WHERE change_id = $1', [h.changeId]))[0].n, '2');
  assert.equal((await pulls()).stopped, undefined, 'the restarted one is running');
  await h.sql("UPDATE evaluations SET status = 'INTERRUPTED', failure_code = 'HEARTBEAT_LOST', updated_at = $1 WHERE id = $2", [new Date().toISOString(), again.body.id]);
  assert.deepEqual([(await pulls()).status, (await pulls()).stopped.status, (await pulls()).stopped.evaluationId], ['EVALUATION_FAILED', 'INTERRUPTED', again.body.id]);
  // Stopped at an older commit is not a restart of the current one.
  h.github.head = H2;
  assert.equal((await pulls()).stopped, undefined);
});
