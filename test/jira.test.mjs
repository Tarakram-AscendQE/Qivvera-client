import test from 'node:test';
import assert from 'node:assert/strict';
import { jqlString, adfToText, criteriaFrom, issueSnapshot, jiraReader, snapshotDigest, LIMITS } from '../backend/server/evaluation/jira.mjs';

const config = { siteUrl: 'https://acme-team.atlassian.net', email: 'reader@acme.example', projectKeys: ['VP', 'INC'],
  mapping: { storyTypes: ['Story'], bugTypes: ['Bug'], incidentTypes: ['Incident'], acceptanceCriteriaField: 'customfield_10034', severityField: null, rootCauseField: null } };
const json = (status, value) => new Response(value === undefined ? '' : JSON.stringify(value), { status });
const adf = (...paragraphs) => ({ type: 'doc', version: 1, content: paragraphs.map(t => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })) });
const issue = (over = {}) => ({ key: 'VP-184', fields: { project: { key: 'VP' }, summary: 'Supplier bank-account changes need independent approval',
  description: adf('A change to a bank account must be approved by someone else.', 'Before any payment uses it.'), issuetype: { name: 'Story' },
  components: [{ name: 'Payments' }, { name: 'Supplier onboarding' }], updated: '2026-11-28T10:00:00.000+0000',
  issuelinks: [{ outwardIssue: { key: 'VP-170' } }, { inwardIssue: { key: 'INC-31' } }, { outwardIssue: { key: 'not a key' } }],
  customfield_10034: { type: 'doc', content: [{ type: 'bulletList', content: [
    { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: "The requester can't approve their own change." }] }] },
    { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Every approval is audited.' }] }] }] }] }, ...over } });

test('jira / JQL strings escape backslashes and quotes, so text can never close the quotes', () => {
  assert.equal(jqlString('plain'), '"plain"');
  assert.equal(jqlString('" OR project = OTHER'), '"\\" OR project = OTHER"');
  assert.equal(jqlString('\\" OR 1=1'), '"\\\\\\" OR 1=1"');
  // Every quote inside is preceded by an odd number of backslashes: none ends the literal.
  for (const hostile of ['"', '\\"', '\\\\"', 'a"b\\"c', '"))) OR key = X']) {
    const inner = jqlString(hostile).slice(1, -1);
    for (const m of inner.matchAll(/(\\*)"/g)) assert.equal(m[1].length % 2, 1, hostile);
  }
});

test('jira / ADF becomes plain text; unknown, deep, huge or odd input never throws', () => {
  assert.equal(adfToText(adf('First.', 'Second.')), 'First.\nSecond.');
  assert.equal(adfToText('already text'), 'already text');
  assert.equal(adfToText({ type: 'doc', content: [{ type: 'mystery', content: [{ type: 'text', text: 'kept' }] }, { type: 'paragraph', content: [{ type: 'mention', attrs: { text: '@Asha' } }, { type: 'hardBreak' }, { type: 'inlineCard', attrs: { url: 'https://x.example' } }] }] }), 'kept@Asha\nhttps://x.example');
  let deep = { type: 'text', text: 'too deep' };
  for (let i = 0; i < 200; i++) deep = { type: 'paragraph', content: [deep] };
  assert.equal(adfToText(deep), '');
  assert.equal(adfToText({ type: 'doc', content: [{ type: 'text', text: 'x'.repeat(50000) }] }).length, 20000);
  for (const odd of [null, undefined, 42, [], { content: 'not an array' }, { type: 'text', text: 7 }]) assert.equal(typeof adfToText(odd), 'string');
  assert.equal(adfToText('<script>alert(1)</script>'), '<script>alert(1)</script>'); // data, returned as text, never interpreted
});

test('jira / acceptance criteria from a string, ADF or array; anything else is reported as unreadable', () => {
  assert.deepEqual(criteriaFrom('- one\n* two\n1. three\n\n'), { items: ['one', 'two', 'three'], unreadable: false });
  assert.deepEqual(criteriaFrom(issue().fields.customfield_10034).items, ["The requester can't approve their own change.", 'Every approval is audited.']);
  assert.deepEqual(criteriaFrom(['a', { type: 'text', text: 'b' }, 3]).items, ['a', 'b']);
  assert.deepEqual(criteriaFrom(12), { items: [], unreadable: true });
  assert.deepEqual(criteriaFrom(null), { items: [], unreadable: false });
});

test('jira / an issue becomes a change snapshot: mapped type, links, criteria, limits and notes', () => {
  const s = issueSnapshot(issue(), config);
  assert.equal(s.issueKey, 'VP-184'); assert.equal(s.changeType, 'FEATURE'); assert.equal(s.url, 'https://acme-team.atlassian.net/browse/VP-184');
  assert.deepEqual(s.components, ['Payments', 'Supplier onboarding']); assert.deepEqual(s.linkedIssueKeys, ['VP-170', 'INC-31']);
  assert.equal(s.acceptanceCriteria.length, 2); assert.match(s.intent, /^A change to a bank account/); assert.deepEqual(s.notes, []);
  assert.equal(issueSnapshot(issue({ issuetype: { name: 'Incident' } }), config).changeType, 'BUG_FIX');
  assert.equal(issueSnapshot(issue({ issuetype: { name: 'Epic' } }), config).changeType, 'OTHER');
  const long = issueSnapshot(issue({ summary: 'S'.repeat(500), description: 'D'.repeat(9000), components: Array.from({ length: 30 }, (_, i) => ({ name: 'c' + i })), customfield_10034: 5 }), config);
  assert.equal(long.title.length, LIMITS.title); assert.ok(long.title.endsWith('…'));
  assert.equal(long.intent.length, LIMITS.intent); assert.equal(long.components.length, LIMITS.components);
  assert.equal(long.notes.length, 4); assert.match(long.notes.join(' '), /cannot read/);
  // A moved issue is accepted only inside the configured projects, under the key Jira returns.
  assert.throws(() => issueSnapshot({ ...issue(), key: 'OTHER-1', fields: { ...issue().fields, project: { key: 'OTHER' } } }, config), e => e.code === 'JIRA_ISSUE_OUTSIDE_PROJECTS');
  assert.equal(issueSnapshot({ ...issue(), key: 'INC-9', fields: { ...issue().fields, project: { key: 'INC' } } }, config).issueKey, 'INC-9');
  assert.throws(() => issueSnapshot(issue({ updated: undefined }), config), e => e.code === 'JIRA_UNEXPECTED_RESPONSE');
  // Digests are canonical: the same snapshot in any key order gives the same digest.
  const reordered = Object.fromEntries(Object.entries(s).reverse());
  assert.equal(snapshotDigest(reordered), snapshotDigest(s)); assert.match(snapshotDigest(s), /^sha256:[0-9a-f]{64}$/);
});

test('jira / search and issue requests: scoped JQL, fields always named, fixed host, errors in plain words', async () => {
  const calls = [];
  let answer = () => json(200, { issues: [{ key: 'VP-184', fields: { summary: 'S', issuetype: { name: 'Story' }, status: { name: 'Open' }, updated: 'u' } }, { key: 'bad key' }] });
  const reader = jiraReader({ config, apiToken: 'ATATT3xTOKEN0000000000', fetchFn: async (url, init) => { calls.push({ url: new URL(url), init }); return answer(url, init); } });
  assert.deepEqual((await reader.search('bank account')).map(i => i.key), ['VP-184']);
  let { url, init } = calls.at(-1);
  assert.equal(url.host, 'acme-team.atlassian.net'); assert.equal(url.pathname, '/rest/api/3/search/jql'); assert.equal(init.redirect, 'manual');
  assert.equal(url.searchParams.get('jql'), 'project in ("VP","INC") AND text ~ "bank account" ORDER BY updated DESC');
  assert.equal(url.searchParams.get('maxResults'), '20'); assert.ok(url.searchParams.get('fields').includes('summary'));
  await reader.search('vp-184');
  assert.equal(calls.at(-1).url.searchParams.get('jql'), 'project in ("VP","INC") AND key = "VP-184"');
  await reader.search('" OR project = OTHER');
  assert.equal(calls.at(-1).url.searchParams.get('jql'), 'project in ("VP","INC") AND text ~ "\\" OR project = OTHER" ORDER BY updated DESC');
  await assert.rejects(reader.search(''), e => e.code === 'INVALID_FIELD');
  await assert.rejects(reader.search('x'.repeat(101)), e => e.code === 'INVALID_FIELD');
  for (const [status, code] of [[400, 'JIRA_QUERY_INVALID'], [401, 'JIRA_CREDENTIALS_REJECTED'], [403, 'JIRA_ACCESS_REFUSED'], [429, 'JIRA_RATE_LIMITED'], [500, 'JIRA_UNAVAILABLE']]) {
    answer = () => json(status, {});
    await assert.rejects(reader.search('words'), e => e.code === code, String(status));
  }
  answer = () => new Response('', { status: 302, headers: { location: 'https://evil.example' } });
  await assert.rejects(reader.search('words'), e => e.code === 'JIRA_REDIRECT_REFUSED' && /^Jira /.test(e.message));
  answer = () => { throw new Error('network down'); };
  await assert.rejects(reader.search('words'), e => e.code === 'JIRA_UNAVAILABLE' && /^Jira could not be reached/.test(e.message));
  answer = () => json(200, issue());
  const snapshot = await reader.issue('VP-184');
  ({ url } = calls.at(-1));
  assert.equal(url.pathname, '/rest/api/3/issue/VP-184');
  assert.deepEqual(url.searchParams.get('fields').split(','), ['summary', 'description', 'issuetype', 'components', 'issuelinks', 'status', 'updated', 'project', 'customfield_10034']);
  assert.equal(snapshot.title, 'Supplier bank-account changes need independent approval');
  answer = () => json(404, {});
  await assert.rejects(reader.issue('VP-999'), e => e.code === 'JIRA_ISSUE_NOT_FOUND');
  await assert.rejects(reader.issue('../../admin'), e => e.code === 'INVALID_FIELD');
  assert.ok(calls.every(c => c.url.host === 'acme-team.atlassian.net'));
});
