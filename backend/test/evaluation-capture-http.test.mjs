/**
 * Change capture over HTTP (obligation workflow, phase 2): a change from the form, or from a Jira issue through an
 * actor-bound, short-lived preview that is checked against Jira again on confirm.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, author, author2, viewer, registration } from './evaluation-http-fixture.mjs';
import { json, leaks } from './evaluation-fakes.mjs';

const UPDATED = '2026-11-28T10:00:00.000+0000';
const form = (over = {}) => ({ title: 'Supplier bank-account changes need independent approval', intent: 'Approval by someone other than the requester.',
  changeType: 'FEATURE', components: ['Payments'], acceptanceCriteria: ["The requester can't approve their own change."], linkedIssueKeys: ['VP-170'], ...over });

/** A registered application, signed in as its Author, with a Jira stand-in whose issue can change. */
async function registered(t) {
  const h = await fixture(t), session = await h.login(author);
  const jira = { updated: UPDATED, summary: 'Supplier bank-account changes need independent approval' };
  const issue = () => ({ key: 'VP-184', fields: { project: { key: 'VP' }, summary: jira.summary, issuetype: { name: 'Story' }, components: [{ name: 'Payments' }],
    description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Approval by someone other than the requester.' }] }] },
    issuelinks: [{ outwardIssue: { key: 'VP-170' } }], updated: jira.updated, customfield_10034: '- The requester cannot approve.\n- Every approval is audited.' } });
  h.setNet({ '*': url => {
    const u = new URL(url);
    if (u.pathname === '/rest/api/3/search/jql') return json(200, { issues: [{ key: 'VP-184', fields: { summary: jira.summary, issuetype: { name: 'Story' }, status: { name: 'Open' }, updated: jira.updated } }] });
    if (u.pathname === '/rest/api/3/issue/VP-184') return json(200, issue());
    return json(599, { message: 'unexpected ' + url });
  } });
  const res = await h.call('/api/registrations', { method: 'POST', session, data: registration() });
  assert.equal(res.status, 201, res.text);
  const appId = res.body.application.id;
  const jiraCalls = () => h.net().calls.filter(c => c.url.includes('atlassian.net/rest/api/3/search') || c.url.includes('atlassian.net/rest/api/3/issue')).length;
  const changes = async () => Number((await h.sql('SELECT count(*) AS n FROM changes WHERE application_id = $1', [appId]))[0].n);
  const grant = async (account, role) => {
    const [row] = await h.sql('SELECT id FROM workspace_users WHERE email = $1', [account.email]);
    await h.sql("INSERT INTO application_roles VALUES ($1, $2, $3, 'operator@example.test', $4)", [appId, row.id, role, new Date().toISOString()]);
  };
  return { ...h, session, appId, jira, jiraCalls, changes, grant, base: `/api/applications/${appId}` };
}

test('capture HTTP / from the form: one change with its details; roles, archive and input checked before anything else', async t => {
  const h = await registered(t);
  const created = await h.call(`${h.base}/changes`, { method: 'POST', session: h.session, data: { form: form() } });
  assert.equal(created.status, 201, created.text);
  const changeId = created.body.change.id;
  const [details] = await h.sql('SELECT change_type, components, acceptance_criteria, linked_issue_keys, origin, created_by FROM change_details WHERE change_id = $1', [changeId]);
  assert.deepEqual([details.change_type, JSON.parse(details.components), JSON.parse(details.linked_issue_keys), details.origin, details.created_by],
    ['FEATURE', ['Payments'], ['VP-170'], 'FORM', author.email]);
  assert.equal(created.body.change.title, form().title);
  for (const [data, code] of [[{ form: form({ changeType: 'MAGIC' }) }, 'INVALID_FIELD'], [{ form: form({ linkedIssueKeys: ['not-a-key'] }) }, 'INVALID_FIELD'],
    [{ form: form({ title: '' }) }, 'INVALID_FIELD'], [{ form: form({ extra: 1 }) }, 'UNKNOWN_FIELD'], [{}, 'INVALID_INPUT'],
    [{ form: form(), previewId: '00000000-0000-4000-8000-000000000000' }, 'INVALID_INPUT'], [{ form: form({ acceptanceCriteria: Array(31).fill('x') }) }, 'INVALID_FIELD']]) {
    const res = await h.call(`${h.base}/changes`, { method: 'POST', session: h.session, data });
    assert.equal(res.status, 400, JSON.stringify(data).slice(0, 60)); assert.equal(res.body.error, code);
  }
  // No role, or only Viewer: refused before validation and before any Jira call.
  const before = h.jiraCalls();
  await h.grant(viewer, 'VIEWER');
  for (const account of [author2, viewer]) {
    const s = await h.login(account);
    assert.equal((await h.call(`${h.base}/changes`, { method: 'POST', session: s, data: { form: { bad: true } } })).status, 403);
    assert.equal((await h.call(`${h.base}/jira/issues?q=bank`, { session: s })).status, 403);
    assert.equal((await h.call(`${h.base}/changes/jira-preview`, { method: 'POST', session: s, data: { issueKey: 'VP-184' } })).status, 403);
  }
  assert.equal(h.jiraCalls(), before);
  await h.workflow.archiveApplication(h.appId, { reason: 'test' }, author);
  const archived = await h.call(`${h.base}/changes`, { method: 'POST', session: h.session, data: { form: form() } });
  assert.equal(archived.status, 409); assert.equal(archived.body.error, 'APPLICATION_ARCHIVED');
  assert.equal(await h.changes(), 1);
});

test('capture HTTP / Jira search: scoped to the projects, hostile text stays quoted, bad queries refused', async t => {
  const h = await registered(t);
  const found = await h.call(`${h.base}/jira/issues?q=bank%20account`, { session: h.session });
  assert.equal(found.status, 200, found.text); assert.deepEqual(found.body.issues.map(i => i.key), ['VP-184']);
  const hostile = await h.call(`${h.base}/jira/issues?q=${encodeURIComponent('" OR project = OTHER')}`, { session: h.session });
  assert.equal(hostile.status, 200);
  const jql = new URL(h.net().calls.at(-1).url).searchParams.get('jql');
  assert.equal(jql, 'project in ("VP","INC") AND text ~ "\\" OR project = OTHER" ORDER BY updated DESC');
  assert.equal((await h.call(`${h.base}/jira/issues?q=`, { session: h.session })).body.error, 'INVALID_FIELD');
  assert.equal((await h.call(`${h.base}/jira/issues?q=a&jql=x`, { session: h.session })).body.error, 'UNSUPPORTED_QUERY');
  assert.deepEqual(leaks(found.text), []);
});

test('capture HTTP / Jira preview then confirm: one change, revalidated, actor-bound, single use and replayable', async t => {
  const h = await registered(t);
  const preview = await h.call(`${h.base}/changes/jira-preview`, { method: 'POST', session: h.session, data: { issueKey: 'vp-184' } });
  assert.equal(preview.status, 201, preview.text);
  assert.equal(preview.body.preview.issueKey, 'VP-184'); assert.equal(preview.body.preview.changeType, 'FEATURE');
  assert.deepEqual(preview.body.preview.acceptanceCriteria, ['The requester cannot approve.', 'Every approval is audited.']);
  assert.deepEqual(preview.body.preview.linkedIssueKeys, ['VP-170']);
  const previewId = preview.body.previewId;
  // Another Author of the same application cannot confirm it.
  await h.grant(author2, 'AUTHOR');
  const other = await h.call(`${h.base}/changes`, { method: 'POST', session: await h.login(author2), data: { previewId } });
  assert.equal(other.status, 404); assert.equal(other.body.error, 'PREVIEW_NOT_FOUND');
  const confirmed = await h.call(`${h.base}/changes`, { method: 'POST', session: h.session, data: { previewId } });
  assert.equal(confirmed.status, 201, confirmed.text);
  const changeId = confirmed.body.change.id;
  assert.equal(confirmed.body.change.title, 'Supplier bank-account changes need independent approval');
  const [imported] = await h.sql('SELECT issue_key, issue_updated, imported_by, snapshot_digest FROM change_jira_imports WHERE change_id = $1', [changeId]);
  assert.deepEqual([imported.issue_key, imported.issue_updated, imported.imported_by], ['VP-184', UPDATED, author.email]);
  assert.match(imported.snapshot_digest, /^sha256:/);
  assert.equal((await h.sql('SELECT origin FROM change_details WHERE change_id = $1', [changeId]))[0].origin, 'JIRA');
  assert.ok((await h.sql('SELECT used_at FROM jira_import_previews WHERE id = $1', [previewId]))[0].used_at);
  // Confirming again returns the same change, never a second one.
  const again = await h.call(`${h.base}/changes`, { method: 'POST', session: h.session, data: { previewId } });
  assert.equal(again.status, 200); assert.equal(again.body.replayed, true); assert.equal(again.body.change.id, changeId);
  assert.equal(await h.changes(), 1);
});

test('capture HTTP / a preview that expired, belongs elsewhere, or whose issue changed in Jira is refused and creates nothing', async t => {
  const h = await registered(t);
  const preview = async () => (await h.call(`${h.base}/changes/jira-preview`, { method: 'POST', session: h.session, data: { issueKey: 'VP-184' } })).body.previewId;
  const confirm = previewId => h.call(`${h.base}/changes`, { method: 'POST', session: h.session, data: { previewId } });
  const expired = await preview();
  await h.sql('UPDATE jira_import_previews SET expires_at = 1 WHERE id = $1', [expired]);
  assert.equal((await confirm(expired)).body.error, 'PREVIEW_EXPIRED');
  const edited = await preview();
  h.jira.updated = '2026-11-29T09:00:00.000+0000'; h.jira.summary = 'Changed after the preview';
  const refused = await confirm(edited);
  assert.equal(refused.status, 409); assert.equal(refused.body.error, 'JIRA_ISSUE_CHANGED');
  assert.equal((await confirm('00000000-0000-4000-8000-000000000000')).status, 404);
  assert.equal((await h.call(`${h.base}/changes/jira-preview`, { method: 'POST', session: h.session, data: { issueKey: 'not a key' } })).body.error, 'INVALID_FIELD');
  assert.equal(await h.changes(), 0);
  // A preview from another application cannot be used here.
  const second = await h.call('/api/registrations', { method: 'POST', session: h.session, data: registration() });
  const elsewhere = await h.call(`/api/applications/${second.body.application.id}/changes/jira-preview`, { method: 'POST', session: h.session, data: { issueKey: 'VP-184' } });
  assert.equal((await confirm(elsewhere.body.previewId)).body.error, 'PREVIEW_NOT_FOUND');
});

test('capture HTTP / the same preview confirmed twice at once creates exactly one change', async t => {
  const h = await registered(t);
  const previewId = (await h.call(`${h.base}/changes/jira-preview`, { method: 'POST', session: h.session, data: { issueKey: 'VP-184' } })).body.previewId;
  const both = await Promise.all([1, 2].map(() => h.call(`${h.base}/changes`, { method: 'POST', session: h.session, data: { previewId } })));
  assert.deepEqual(both.map(r => r.status).sort(), [200, 201]);
  assert.equal(both[0].body.change.id, both[1].body.change.id);
  assert.equal(await h.changes(), 1);
  assert.equal(Number((await h.sql('SELECT count(*) AS n FROM change_jira_imports'))[0].n), 1);
});
