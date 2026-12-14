/**
 * "Delete change": the change leaves lists and counts and refuses every write, nothing is erased, and it can be
 * restored. It is refused while something is still working on the change.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { openWorkflowRepository } from '../server/workflow-repository.mjs';
import { createApplicationServer } from '../dist/server.js';
import { hashPassword } from '../server/auth.mjs';
import { testDatabase } from './postgres-test-database.mjs';
import { setup as assuranceSetup } from './assurance-helpers.mjs';

const author = { email: 'author@example.test', roles: ['AUTHOR'] };
const authority = { email: 'policy@example.test', roles: ['POLICY_AUTHORITY'] };
const viewer = { email: 'viewer@example.test', roles: ['VIEWER'] };
const code = (expected, status) => error => error.code === expected && error.status === status;

async function setup(t) {
    const repo = await openWorkflowRepository({ ...await testDatabase(), migrate: true });
    t.after(() => repo.close());
    const app = await repo.createApplication({ name: 'Delete a change ' + randomUUID().slice(0, 8) }, author);
    const change = await repo.createChange({ applicationId: app.id, title: 'Created by mistake', intent: 'Wrong application.', sourceRevision: 'a'.repeat(40) }, author);
    const obligation = await repo.addObligation(change.id, { revisionId: change.revision.id, statement: 'Kept after deleting.', sourceReference: 'Policy',
        sourceVersion: '1', criticality: 'HIGH' }, author);
    return { repo, app, change, obligation };
}

test('change delete / hidden and read-only, every record kept, restored with everything', async t => {
    const { repo, change, obligation } = await setup(t);
    const before = await repo.getChange(change.id);
    assert.deepEqual([before.archived, before.archivedAt, before.archivedBy], [false, null, null]);
    const deleted = await repo.archiveChange(change.id, { reason: 'Made by mistake' }, author);
    assert.deepEqual([deleted.archived, deleted.archivedBy, deleted.obligations.length], [true, author.email, 1]);
    assert.equal((await repo.listChanges()).find(c => c.id === change.id).archived, true, 'still listed by the API, marked deleted');

    const action = { revisionId: change.revision.id, version: obligation.version, rationale: 'Approved business requirement for this.' };
    const refused = code('CHANGE_ARCHIVED', 409);
    await assert.rejects(repo.addObligation(change.id, { revisionId: change.revision.id, statement: 'New', sourceReference: 'Policy', sourceVersion: '1', criticality: 'LOW' }, author), refused);
    await assert.rejects(repo.editObligation(obligation.id, { revisionId: change.revision.id, version: obligation.version, statement: 'Edited', sourceReference: 'Policy', sourceVersion: '1', criticality: 'HIGH' }, author), refused);
    await assert.rejects(repo.transitionObligation(obligation.id, { ...action, action: 'SUBMIT' }, author), refused);
    await assert.rejects(repo.createRevision(change.id, { expectedRevisionId: change.revision.id, sourceRevision: 'b'.repeat(40), intent: 'Next', reason: 'A newer commit.', copyObligations: false }, author), refused);
    assert.equal((await repo.getChange(change.id)).revisions.length, 1);

    const entry = (await repo.listActivity()).find(a => a.action === 'CHANGE_ARCHIVED');
    assert.deepEqual([entry.entityId, entry.actor], [change.id, author.email]);
    assert.match(entry.detail, /Deleted Created by mistake: Made by mistake/);

    const restored = await repo.restoreChange(change.id, {}, authority);
    assert.equal(restored.archived, false);
    assert.ok(await repo.transitionObligation(obligation.id, { ...action, action: 'SUBMIT' }, author), 'usable again');
});

test('change delete / only Authors and Policy Authorities; repeats and bad input are refused', async t => {
    const { repo, change } = await setup(t);
    await assert.rejects(repo.archiveChange(change.id, {}, viewer), code('FORBIDDEN', 403));
    await assert.rejects(repo.archiveChange(change.id, {}, null), e => e.code === 'AUTH_REQUIRED');
    await assert.rejects(repo.archiveChange(randomUUID(), {}, author), code('CHANGE_NOT_FOUND', 404));
    await assert.rejects(repo.restoreChange(change.id, {}, author), code('CHANGE_NOT_ARCHIVED', 409));
    await assert.rejects(repo.archiveChange(change.id, { reason: 'x', extra: 1 }, author), e => e.status === 400);
    await assert.rejects(repo.archiveChange(change.id, { reason: 'x'.repeat(501) }, author), e => e.code === 'INVALID_FIELD');
    assert.equal((await repo.getChange(change.id)).archived, false);
    await repo.archiveChange(change.id, {}, authority);
    await assert.rejects(repo.archiveChange(change.id, {}, author), code('CHANGE_ALREADY_ARCHIVED', 409));
    await assert.rejects(repo.restoreChange(change.id, {}, viewer), code('FORBIDDEN', 403));
});

test('change delete / refused while a check is queued; afterwards no new plan or check until restored', async t => {
    const h = await assuranceSetup(t);
    const plan = await h.plan();
    const run = await h.queue(plan);
    await assert.rejects(h.workflow.archiveChange(h.change.id, {}, author), code('CHANGE_BUSY', 409));
    assert.equal((await h.workflow.getChange(h.change.id)).archived, false);
    await h.service.cancel(run.id, author);
    await h.workflow.archiveChange(h.change.id, {}, author);
    await assert.rejects(h.queue(plan), code('CHANGE_ARCHIVED', 409));
    await assert.rejects(h.plan(), code('CHANGE_ARCHIVED', 409));
    assert.ok((await h.service.getContext(h.change.id, h.change.revision.id)).plan, 'its history is still readable');
});

test('change delete HTTP / session, origin and CSRF are required; counts leave a deleted change out', async t => {
    const { repo, app, change } = await setup(t);
    const password = randomUUID() + randomUUID(), origin = 'http://127.0.0.1:3031';
    const server = createApplicationServer({ repository: repo, publicOrigin: origin, accounts: [author, viewer].map(a => ({ ...a, passwordHash: hashPassword(password) })) });
    server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(r => server.close(r)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const login = async email => { const r = await fetch(base + '/api/session', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) }); return { cookie: r.headers.get('set-cookie').split(';')[0], csrf: (await r.json()).csrfToken }; };
    const post = (path, s, extra = {}) => fetch(base + path, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...(s ? { Cookie: s.cookie, 'X-CSRF-Token': s.csrf } : {}), ...extra }, body: '{}' });
    const path = `/api/changes/${change.id}/archive`;
    assert.equal((await post(path)).status, 401);
    const viewerSession = await login(viewer.email);
    assert.equal((await post(path, viewerSession)).status, 403);
    const session = await login(author.email);
    const workspace = async () => (await fetch(base + '/api/workspace', { headers: { Cookie: session.cookie } })).json();
    assert.equal((await post(path, session, { 'X-CSRF-Token': 'bad' })).status, 403);
    assert.equal((await post(path, session, { Origin: 'https://evil.invalid' })).status, 403);
    assert.equal((await workspace()).applicationSummary.withChanges, 1);
    assert.equal((await post(path, session)).status, 200);
    const after = await workspace();
    assert.equal(after.changes.find(c => c.id === change.id).archived, true);
    assert.equal(after.applicationSummary.withChanges, 0, `${app.name} has no change left in the counts`);
    assert.equal((await post(`/api/changes/${change.id}/restore`, session)).status, 200);
    assert.equal((await workspace()).applicationSummary.withChanges, 1);
});
