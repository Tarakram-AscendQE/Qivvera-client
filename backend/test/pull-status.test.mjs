// What the pull request on GitHub is told about a verification result (spec/verification-workflow/SPEC-disposition.md): one commit status and
// one comment, only when the operator turned it on. The words here are pure; the calls are checked against a stand-in for GitHub.
import test from 'node:test';
import assert from 'node:assert/strict';
import { author } from './evaluation-http-fixture.mjs';
import { SECRETS, json, leaks } from './evaluation-fakes.mjs';
import { H1 } from './evaluation-agents-fixture.mjs';
import { ran } from './github-actions-fixture.mjs';
import { PLANNED, ENVIRONMENT, SUGGESTED, approved, brokenRule, evidence, github } from './verification-run-fixture.mjs';
import { MARKER, STATUS_CONTEXT, tellingOf } from '../server/evaluation/pull-status.mjs';
import { loadEvaluationConfig } from '../server/evaluation/service.mjs';

const APP = 'https://api.github.com/repos/acme/app', LINK = 'https://qivvera.example/#/frozen-sets/set-1';
const result = (over = {}, body = {}) => ({ number: 2, staleReason: null, ...over, body: { disposition: 'READY', headline: 'The accepted obligation holds: its approved tests passed.', pins: { headSha: H1 }, items: [], ...body } });
const items = (n, state = 'VIOLATED') => Array.from({ length: n }, (_, i) => ({ title: `Rule ${i + 1}`, state }));

test('pull status / success only for a READY that is current; everything else blocks a required status', () => {
  const state = (over, body) => tellingOf(result(over, body), LINK).status.state;
  assert.equal(state(), 'success');
  assert.equal(state({ staleReason: 'The plan has changed since.' }), 'error');
  assert.equal(state({}, { disposition: 'NOT_READY' }), 'failure');
  assert.equal(state({ staleReason: 'The plan has changed since.' }, { disposition: 'NOT_READY' }), 'failure');
  assert.equal(state({}, { disposition: 'INDETERMINATE' }), 'failure');
  assert.equal(tellingOf(null, LINK).status.state, 'error');
  assert.equal(tellingOf({ number: 2, staleReason: null, body: null }, LINK).status.state, 'error', 'a damaged record says nothing');
});

test('pull status / the words: what is in the way, at most twenty, nothing in them that GitHub would act on', () => {
  const nasty = { title: 'Ping @acme/owners `x` <img src=x> #12\n# big [link](https://evil.example)', state: 'INSUFFICIENT' };
  const { status, comment } = tellingOf(result({}, { disposition: 'NOT_READY', headline: '1 of 3 obligations is broken.', items: [...items(1), nasty, ...items(1, 'SUPPORTED')] }), LINK);
  assert.deepEqual(status, { state: 'failure', description: 'NOT READY. 1 of 3 obligations is broken.', targetUrl: LINK });
  assert.equal(comment.split('\n')[0], MARKER);
  for (const words of ['NOT READY', '1 of 3 obligations is broken.', '`1111111`', `[Open it in Qivvera](${LINK})`, '- Broken: `Rule 1`']) assert.ok(comment.includes(words), words);
  assert.ok(comment.includes("- Not fully tested: `Ping @acme/owners 'x' <img src=x> #12 # big [link](https://evil.example)`"), 'on one line, inside a code span that it cannot close');
  assert.equal(comment.match(/Rule 1/g).length, 1, 'what holds is not listed');
  const many = tellingOf(result({}, { disposition: 'NOT_READY', items: items(23) }), LINK).comment;
  assert.equal(many.match(/- Broken/g).length, 20);
  assert.match(many, /and 3 more/);
  assert.match(tellingOf(result({ staleReason: 'The plan has changed since.' }), LINK).comment, /out of date.*READY.*The plan has changed since\./is);
  assert.ok(tellingOf(result({}, { headline: 'x'.repeat(300) }), null).status.description.length <= 140);
  assert.ok(!('targetUrl' in tellingOf(result(), null).status), 'no link when the server has no public address');
});

test('pull status / off unless the setting is exactly "true"', async t => {
  for (const [value, on] of [[undefined, false], ['yes', false], ['TRUE', false], ['true', true]]) assert.equal(loadEvaluationConfig({ QIVVERA_VERIFICATION_GITHUB_WRITE: value }).githubWrite, on, String(value));
  const h = await approved(t);
  await h.finished([ran(PLANNED), ran(ENVIRONMENT), ran(SUGGESTED)]);
  assert.deepEqual(writes(h), []);
});

/** Everything sent to the development repository that could change something there. */
const writes = h => github(h).filter(c => c.url.startsWith(APP) && c.init.method !== 'GET').map(c => ({ method: c.init.method, url: c.url.slice(APP.length), auth: c.init.headers.Authorization, body: JSON.parse(c.init.body) }));

/** The approved plan with writing on, and a pull request whose comments are kept. */
async function telling(t, { refuse } = {}) {
  const h = await approved(t, { service: { githubWrite: true, publicOrigin: 'https://qivvera.example' } }), comments = [{ id: 1, user: { login: 'someone' }, body: `${MARKER}\nnot ours` }], answer = h.hub.answer;
  h.hub.answer = (url, init) => {
    if (url === 'https://api.github.com/user') return json(200, { login: 'qivvera-bot' });
    if (url === `${APP}/statuses/${H1}`) return refuse ? json(403, {}) : json(201, {});
    if (url.startsWith(`${APP}/issues/6/comments`) && init.method === 'GET') return json(200, comments);
    if (url === `${APP}/issues/6/comments`) { comments.push({ id: 9, user: { login: 'qivvera-bot' }, body: JSON.parse(init.body).body }); return json(201, {}); }
    if (url === `${APP}/issues/comments/9`) { comments.find(c => c.id === 9).body = JSON.parse(init.body).body; return json(200, {}); }
    return answer(url, init);
  };
  return { ...h, comments };
}

test('pull status / each new result is told once, with the development repository\'s token, on the exact commit', async t => {
  const h = await telling(t);
  const { id } = (await h.run()).body.run;
  assert.deepEqual(writes(h), [], 'nothing before there is a result');
  h.hub.started(id, { status: 'completed', conclusion: 'success' });
  h.hub.published(id, evidence(id, [ran(PLANNED, 'failed', [brokenRule]), ran(ENVIRONMENT), ran(SUGGESTED)]));
  await h.sql('UPDATE verification_runs SET checked_at = NULL');
  const answers = await Promise.all([h.sync(id), h.sync(id, h.sessions.viewer), h.sync(id)]);
  const [status, comment, ...more] = writes(h);
  assert.deepEqual([status.url, status.auth, status.body], [`/statuses/${H1}`, `Bearer ${SECRETS.dev}`,
    { state: 'failure', context: STATUS_CONTEXT, description: 'NOT READY. 1 of 1 obligation is broken.', target_url: `https://qivvera.example/#/frozen-sets/${h.set.id}` }]);
  assert.deepEqual([comment.method, comment.url, more.length], ['POST', '/issues/6/comments', 0]);
  assert.ok(comment.body.body.includes(h.o.title) && !comment.body.body.includes('Received: 200') && !comment.body.body.includes(author.email), 'no test output and no person is named');
  assert.deepEqual(answers.map(a => a.notice), [null, null, null]);
  await h.finished([ran(PLANNED), ran(ENVIRONMENT), ran(SUGGESTED)]);
  assert.deepEqual(writes(h).slice(2).map(w => [w.method, w.url]), [['POST', `/statuses/${H1}`], ['PATCH', '/issues/comments/9']], 'its own comment is changed, nobody else\'s');
  assert.deepEqual([h.comments.length, h.comments[0].body.endsWith('not ours')], [2, true]);
  assert.match(h.comments[1].body, /result 2/);
  assert.deepEqual(leaks(JSON.stringify(writes(h).map(w => w.body))), []);
});

test('pull status / a READY that is already out of date is never a success', async t => {
  const h = await telling(t);
  const { id } = (await h.run()).body.run;
  assert.equal((await h.post(`/api/plans/${h.plan.id}/versions`, { requestKey: 'pullstatus0001', digest: h.plan.digest,
    changes: [{ op: 'SET_SUITE', path: SUGGESTED.path, startLine: SUGGESTED.startLine, included: false }] })).status, 201);
  h.hub.started(id, { status: 'completed', conclusion: 'success' });
  h.hub.published(id, evidence(id, [ran(PLANNED), ran(ENVIRONMENT), ran(SUGGESTED)]));
  await h.sync(id);
  assert.deepEqual(writes(h)[0].body.state, 'error');
  assert.match(writes(h)[0].body.description, /^Out of date/);
});

test('pull status / a run whose result could not be made is told as an error, so an earlier success does not stand', async t => {
  const h = await telling(t);
  await h.finished([ran(PLANNED), ran(ENVIRONMENT), ran(SUGGESTED)]);
  assert.equal(writes(h)[0].body.state, 'success');
  const { id } = (await h.run()).body.run;
  h.hub.started(id, { status: 'completed', conclusion: 'success' });
  h.hub.published(id, evidence(id, [ran(PLANNED), ran(ENVIRONMENT), ran(SUGGESTED)]));
  await h.sql('ALTER TABLE verification_plans DISABLE TRIGGER USER');
  await h.sql("UPDATE verification_plans SET body = replace(body, 'RUN', 'GAP') WHERE id = $1", [h.plan.id]);
  await h.sync(id);
  assert.deepEqual(writes(h).slice(2).map(w => w.body.state ?? w.body.body.includes('no result')), ['error', true]);
});

test('pull status / a refusal is shown once and not repeated, and the result stays', async t => {
  const h = await telling(t, { refuse: true });
  const { id } = (await h.run()).body.run;
  h.hub.started(id, { status: 'completed', conclusion: 'success' });
  h.hub.published(id, evidence(id, [ran(PLANNED), ran(ENVIRONMENT), ran(SUGGESTED)]));
  const ended = await h.sync(id);
  assert.match(ended.notice, /could not update the pull request on GitHub.*Commit statuses: read and write on acme\/app/);
  assert.equal(ended.run.status, 'COMPLETED');
  assert.equal((await h.sync(id)).notice, null);
  assert.equal(writes(h).length, 1);
  assert.equal((await h.call(`/api/frozen-sets/${h.set.id}/results`, { session: h.session })).body.latest.body.disposition, 'READY');
});

test('pull status / a trial tells the pull request nothing', async t => {
  const h = await approved(t, { action: 'REMOVE', service: { githubWrite: true } });
  await h.finished([ran(PLANNED), ran(ENVIRONMENT), ran(SUGGESTED)]);
  assert.deepEqual(writes(h), []);
});
