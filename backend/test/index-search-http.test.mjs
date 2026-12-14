/**
 * Change capture search over HTTP: the application's own RAG index first (words in the indexed issues, and meaning when
 * the agents service can embed the query), live Jira only as the fallback or when asked for. The agents service is a
 * stand-in on the fake internet; Jira is a stand-in too, answering VP-999 so a Jira answer cannot be mistaken for an index one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, author, viewer, registration, AGENTS } from './evaluation-http-fixture.mjs';
import { json, leaks } from './evaluation-fakes.mjs';

const MODEL = 'text-embedding-3-small', DIM = 1536;
const STAMP = '2026-12-14T05:42:29.666Z';
/** A 1536-number vector with the given [position, value] pairs and zeros elsewhere. */
const vec = (...pairs) => { const v = new Array(DIM).fill(0); for (const [i, x] of pairs) v[i] = x; return v; };
/** A vector whose cosine similarity to vec([0, 1]) is `sim`. */
const near = sim => vec([0, sim], [1, Math.sqrt(1 - sim * sim)]);
const QUERY_VECTOR = vec([0, 1]);

/** `semantic` is the operator's switch for searching by meaning (QIVVERA_INDEX_SEARCH_SEMANTIC): not given = unset (on), false = 'false', a string as written. */
async function ready(t, { agents = false, semantic, embed } = {}) {
  const h = await fixture(t, { agents, env: semantic === undefined ? {} : { QIVVERA_INDEX_SEARCH_SEMANTIC: semantic === true ? 'true' : semantic === false ? 'false' : semantic } }), session = await h.login(author);
  const embedCalls = [];
  h.setNet({ '*': (url, init) => {
    if (url === `${AGENTS.url}/v1/embed-query`) { embedCalls.push({ init, body: JSON.parse(init.body) }); return (embed ?? (() => json(200, { model: MODEL, embedding: QUERY_VECTOR })))(); }
    if (url.startsWith(AGENTS.url + '/v1/')) return json(202, { accepted: true });
    if (new URL(url).pathname === '/rest/api/3/search/jql')
      return json(200, { issues: [{ key: 'VP-999', fields: { summary: 'Live from Jira', issuetype: { name: 'Story' }, status: { name: 'Open' }, updated: '2026-12-14T10:00:00.000+0000' } }] });
    return json(599, { message: 'unexpected ' + url });
  } });
  const res = await h.call('/api/registrations', { method: 'POST', session, data: registration() });
  assert.equal(res.status, 201, res.text);
  const appId = res.body.application.id;
  const jiraCalls = () => h.net().calls.filter(c => c.url.includes('atlassian.net/rest/api/3/search')).length;
  const seed = async (table, rows, app = appId) => {
    for (const r of rows)
      await h.sql(`INSERT INTO ${table} (id, application_id, issue_key, issue_type, issue_updated, summary, status, content, content_digest, embedding, embedding_model, indexed_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::extensions.vector, $11, $12)`,
      [randomUUID(), app, r.key, r.type ?? 'Story', r.updated ?? '2026-12-09T06:00:00.000Z', r.summary, r.status ?? 'To Do', r.content ?? r.summary, '0'.repeat(64),
        `[${(r.embedding ?? vec([5, 1])).join(',')}]`, r.model ?? MODEL, r.indexedAt ?? STAMP]);
  };
  const search = (q, extra = '', who = session) => h.call(`/api/applications/${appId}/jira/issues?q=${encodeURIComponent(q)}${extra}`, { session: who });
  const keys = res => res.body.issues.map(i => i.key);
  return { ...h, session, appId, embedCalls, jiraCalls, seed, search, keys };
}

/** What the index holds for the first application: stories, a bug and an incident. */
async function stock(h) {
  await h.seed('rag_jira_stories', [
    { key: 'VP-9', summary: '[VP-184] Supplier bank-account change', content: 'A second person approves a supplier bank-account change.', updated: '2026-12-09T06:43:14.950Z' },
    { key: 'VP-10', summary: "[VP-185] Scheduled payments when a supplier's bank account changes", content: 'Hold scheduled payments.', updated: '2026-12-09T06:43:15.530Z' },
    { key: 'VP-13', summary: '[VP-190] Dark mode for dashboard', content: 'A dark theme.', updated: '2026-12-09T06:43:17.447Z' },
  ]);
  await h.seed('rag_jira_bugs', [{ key: 'VP-23', type: 'Bug', summary: '[BUG-924] CSV export shows unmasked destination account', content: 'The export prints the full number.' }]);
  await h.seed('rag_jira_incidents', [{ key: 'INC-31', type: 'Incident', status: 'Done', summary: 'Duplicate payout after a scheduler retry', content: 'A payout ran twice.' }]);
}

test('index search / the index answers first: a label inside a summary, partial words and all three collections, with no Jira call', async t => {
  const h = await ready(t);
  await stock(h);
  // The label "VP-184" is in the summary of VP-9; the Jira key VP-184 does not exist. Jira's key lookup could never find it.
  const label = await h.search('VP-184');
  assert.equal(label.status, 200, label.text);
  assert.deepEqual(h.keys(label), ['VP-9']);
  assert.deepEqual([label.body.source, label.body.semantic, label.body.indexedAt, 'fallback' in label.body], ['INDEX', false, STAMP, false]);
  assert.deepEqual(label.body.issues[0], { key: 'VP-9', summary: '[VP-184] Supplier bank-account change', type: 'Story', status: 'To Do', updated: '2026-12-09T06:43:14.950Z' });
  // The issue's own key comes first; partial words match inside words.
  assert.deepEqual(h.keys(await h.search('vp-9')), ['VP-9']);
  assert.deepEqual(h.keys(await h.search('bank acc')), ['VP-10', 'VP-9'], 'newest first when equally good');
  assert.deepEqual(h.keys(await h.search('csv')), ['VP-23']);
  assert.deepEqual(h.keys(await h.search('PAYOUT')), ['INC-31']);
  assert.deepEqual(h.keys(await h.search('export prints')), ['VP-23'], 'words in the indexed text count too');
  assert.equal(h.jiraCalls(), 0, 'Jira is not asked while the index has the answer');
  assert.equal(h.embedCalls.length, 0, 'no agents service is configured');
  assert.deepEqual(leaks(label.text), []);
});

test('index search / wildcards are only text, and a query the index cannot answer falls back to live Jira', async t => {
  const h = await ready(t);
  await stock(h);
  for (const q of ['%', '_', '\\', '%%']) {
    const res = await h.search(q);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual([res.body.source, res.body.fallback, h.keys(res)], ['JIRA', 'NO_MATCH', ['VP-999']], `"${q}" matches no indexed text`);
  }
  assert.equal(h.jiraCalls(), 4);
  const none = await h.search('zzzz');
  assert.deepEqual([none.body.source, none.body.fallback, 'indexedAt' in none.body], ['JIRA', 'NO_MATCH', false]);
});

test('index search / an application with no index yet goes straight to Jira, saying so', async t => {
  const h = await ready(t);
  const res = await h.search('bank');
  assert.deepEqual([res.status, res.body.source, res.body.fallback, h.keys(res)], [200, 'JIRA', 'NO_INDEX', ['VP-999']]);
  assert.equal(h.jiraCalls(), 1);
});

test('index search / "search Jira directly" skips the index; anything else for source is refused', async t => {
  const h = await ready(t);
  await stock(h);
  const live = await h.search('VP-184', '&source=jira');
  assert.deepEqual([live.status, live.body.source, h.keys(live), 'fallback' in live.body], [200, 'JIRA', ['VP-999'], false]);
  assert.equal(h.jiraCalls(), 1);
  assert.equal(h.embedCalls.length, 0);
  for (const extra of ['&source=index', '&source=', '&source=JIRA&source=jira']) {
    const res = await h.search('VP-184', extra);
    assert.equal(res.status, 400, extra); assert.ok(['INVALID_FIELD', 'UNSUPPORTED_QUERY'].includes(res.body.error), res.text);
  }
  assert.equal((await h.search('a', '&jql=x')).body.error, 'UNSUPPORTED_QUERY');
});

test('index search / one application never sees another application\'s index, and roles are checked before the index is read', async t => {
  const h = await ready(t);
  await stock(h);
  const second = await h.call('/api/registrations', { method: 'POST', session: h.session, data: registration() });
  assert.equal(second.status, 201, second.text);
  await h.seed('rag_jira_stories', [{ key: 'VP-777', summary: '[VP-184] Supplier bank-account change (the other application)' }], second.body.application.id);
  assert.deepEqual(h.keys(await h.search('VP-184')), ['VP-9'], 'only this application\'s rows');
  const there = await h.call(`/api/applications/${second.body.application.id}/jira/issues?q=VP-184`, { session: h.session });
  assert.deepEqual(h.keys(there), ['VP-777']);
  // No role, or only Viewer: refused, and nothing is read or sent.
  const [row] = await h.sql('SELECT id FROM workspace_users WHERE email = $1', [viewer.email]);
  await h.sql("INSERT INTO application_roles VALUES ($1, $2, 'VIEWER', 'operator@example.test', $3)", [h.appId, row.id, STAMP]);
  const before = h.net().calls.length;
  const refused = await h.search('VP-184', '', await h.login(viewer));
  assert.equal(refused.status, 403);
  assert.equal(h.net().calls.length, before);
  assert.equal((await h.call(`/api/applications/${randomUUID()}/jira/issues?q=VP-184`, { session: h.session })).status, 404);
});

test('index search / meaning: the query is embedded by the agents service, and matching vectors join the word matches', async t => {
  const h = await ready(t, { agents: true });   // the switch is not set: meaning is on
  await h.seed('rag_jira_stories', [
    { key: 'VP-9', summary: 'Supplier bank-account change', embedding: near(0.9), updated: '2026-12-09T06:00:00.000Z' },
    { key: 'VP-10', summary: 'Scheduled payments', embedding: near(0.5), updated: '2026-12-09T07:00:00.000Z' },
    { key: 'VP-13', summary: 'Dark mode for dashboard', embedding: near(0.1) },
    { key: 'VP-14', summary: 'Wire transfer approvals', embedding: near(1), model: 'some-other-embedding-model' },
  ]);
  const res = await h.search('payout approvals');
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(h.keys(res), ['VP-9', 'VP-10'], 'by similarity; below the floor and another model\'s vectors are left out');
  assert.deepEqual([res.body.source, res.body.semantic], ['INDEX', true]);
  assert.equal(h.embedCalls.length, 1);
  const { init, body } = h.embedCalls[0];
  assert.deepEqual(body, { text: 'payout approvals' }, 'only the typed text: no tenant, application, user or key');
  assert.deepEqual([init.method, init.redirect, init.headers.Authorization], ['POST', 'manual', `Bearer ${AGENTS.token}`]);
  assert.ok(init.signal, 'a timeout');
  assert.equal(h.jiraCalls(), 0);
  // A word match ranks above a vector-only match, however similar.
  const mixed = await h.search('dark');
  assert.deepEqual(h.keys(mixed), ['VP-13', 'VP-9', 'VP-10']);
  // "Search Jira directly" never embeds.
  const count = h.embedCalls.length;
  await h.search('dark', '&source=jira');
  assert.equal(h.embedCalls.length, count);
});

test('index search / when meaning is unavailable, the word matches still answer; nothing breaks and nothing leaks', async t => {
  const cases = {
    'the agents service is down': () => json(503, { error: 'DOWN' }),
    'embeddings are switched off': () => json(409, { error: 'EMBEDDINGS_DISABLED', message: 'off' }),
    'the vector is the wrong size': () => json(200, { model: MODEL, embedding: [1, 2, 3] }),
    'the answer is not JSON': () => new Response('<html>', { status: 200 }),
    'the model name is not valid': () => json(200, { model: 'bad model!', embedding: QUERY_VECTOR }),
  };
  for (const [what, embed] of Object.entries(cases)) {
    const h = await ready(t, { agents: true, semantic: true, embed });
    await stock(h);
    const res = await h.search('bank');
    assert.equal(res.status, 200, `${what}: ${res.text}`);
    assert.deepEqual([res.body.source, res.body.semantic, h.keys(res)], ['INDEX', false, ['VP-10', 'VP-9']], what);
    assert.equal(h.embedCalls.length, 1, what);
    assert.deepEqual(leaks(res.text), []);
  }
});

test('index search / the typed text is sent to the embedding model only while the application\'s EMBEDDING consent stands', async t => {
  const h = await ready(t, { agents: true, semantic: true });
  await stock(h);
  await h.search('bank');
  assert.equal(h.embedCalls.length, 1);
  await h.sql("UPDATE ai_processing_consents SET withdrawn_at = $1, withdrawn_by = 'author@example.test' WHERE application_id = $2 AND purpose = 'EMBEDDING'", [STAMP, h.appId]);
  const res = await h.search('bank');
  assert.deepEqual([res.status, res.body.source, res.body.semantic, h.keys(res)], [200, 'INDEX', false, ['VP-10', 'VP-9']]);
  assert.equal(h.embedCalls.length, 1, 'no second request once consent is withdrawn');
});

test('index search / meaning is off when the operator turns it off, even with the agents service and a standing consent', async t => {
  const h = await ready(t, { agents: true, semantic: false });   // consent recorded at registration, agents configured
  await stock(h);
  for (const q of ['bank', 'payout approvals']) {
    const res = await h.search(q);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.source, q === 'bank' ? 'INDEX' : 'JIRA');
    assert.equal(res.body.semantic ?? false, false);
  }
  assert.deepEqual(h.embedCalls, [], 'the typed text went nowhere');
  // Anything but unset or exactly 'true' is off, so a typo never sends text anywhere.
  for (const value of ['FALSE', 'TRUE', 'off', '']) {
    const odd = await ready(t, { agents: true, semantic: value });
    await stock(odd);
    assert.equal((await odd.search('bank')).body.semantic ?? false, false, JSON.stringify(value));
    assert.deepEqual(odd.embedCalls, [], JSON.stringify(value));
  }
});

test('index search / nothing is embedded for an application that has no indexed issues', async t => {
  const h = await ready(t, { agents: true, semantic: true });
  const res = await h.search('payout approvals');
  assert.deepEqual([res.status, res.body.source, res.body.fallback], [200, 'JIRA', 'NO_INDEX']);
  assert.deepEqual(h.embedCalls, []);
});

test('index search / every search of the index is rate-limited, with or without meaning; Jira directly has its own limit', async t => {
  const h = await ready(t);   // no meaning at all: word matches only
  await stock(h);
  for (let i = 0; i < 120; i++) assert.equal((await h.search('bank')).status, 200, `search ${i + 1}`);
  const limited = await h.search('bank');
  assert.deepEqual([limited.status, limited.body.error], [429, 'RATE_LIMITED']);
  assert.match(limited.body.message, /Too many searches/);
  assert.equal((await h.search('bank', '&source=jira')).status, 200, 'searching Jira directly does not use the index bucket');
});
