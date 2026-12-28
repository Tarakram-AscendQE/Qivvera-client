import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '../server/execution/repositories.mjs';

/** A "GitHub" on disk with one repository, and an empty place for the worker's clones. */
function setUp(t) {
    const base = mkdtempSync(join(tmpdir(), 'qivvera-repositories-')), github = join(base, 'github'), root = join(base, 'worker');
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const work = join(base, 'work'), bare = join(github, 'acme', 'tests.git');
    for (const folder of [work, bare, root]) mkdirSync(folder, { recursive: true });
    const git = (...args) => execFileSync('git', args, { cwd: work, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.test', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.test' } }).trim();
    git('init', '-q', '-b', 'main'); git('init', '-q', '--bare', bare);
    // GitHub lets anyone who may read a repository fetch a commit by its id.
    git('--git-dir', bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const commit = (files, branch = 'main') => {
        for (const [name, content] of Object.entries(files)) { mkdirSync(join(work, name, '..'), { recursive: true }); writeFileSync(join(work, name), content); }
        git('add', '-A'); git('commit', '-q', '-m', 'change'); git('push', '-q', bare, `HEAD:refs/heads/${branch}`);
        return git('rev-parse', 'HEAD');
    };
    return { base, root, commit, git, repositories: createRepositories({ root, origin: github }) };
}
const place = { tenant: 'acme', applicationId: 'app-1', repository: 'acme/tests', repositoryId: 42, branch: 'main', token: 'secret-token' };

test('the test repository is cloned once, fetched again only for a commit it does not have, and holds no token', async t => {
    const { root, commit, repositories } = setUp(t);
    const first = await commit({ 'tests/a.spec.ts': 'one', '.gitattributes': 'tests/a.spec.ts export-ignore\n' });
    const target = join(root, 'run-1', 'tests');
    await repositories.testRepository({ ...place, commit: first, target });
    // A file its author hides from `git archive` is there too: the folder is the commit.
    assert.equal(readFileSync(join(target, 'tests/a.spec.ts'), 'utf8'), 'one');
    assert.equal(existsSync(join(target, '.git')), false);

    const clone = repositories.clonePath(place), created = statSync(join(clone, 'HEAD')).birthtimeMs;
    const second = await commit({ 'tests/a.spec.ts': 'two' });
    await repositories.testRepository({ ...place, commit: second, target: join(root, 'run-2', 'tests') });
    assert.equal(readFileSync(join(root, 'run-2/tests/tests/a.spec.ts'), 'utf8'), 'two');
    assert.equal(statSync(join(clone, 'HEAD')).birthtimeMs, created);
    // The older commit still comes from the clone, also when GitHub cannot be reached.
    const offline = createRepositories({ root, origin: join(root, 'nowhere') });
    await offline.testRepository({ ...place, commit: first, target: join(root, 'run-3', 'tests') });
    assert.equal(readFileSync(join(root, 'run-3/tests/tests/a.spec.ts'), 'utf8'), 'one');

    const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => readFileSync(join(f.parentPath, f.name)));
    for (const secret of ['secret-token', Buffer.from('x-access-token:secret-token').toString('base64')]) assert.ok(files.every(content => !content.includes(secret)));
    assert.equal(statSync(clone).mode & 0o777, 0o700);
});

test('every tenant, application and repository has its own clone, and no name can leave the folder', t => {
    const { root, repositories } = setUp(t);
    const paths = [place, { ...place, tenant: 'other' }, { ...place, applicationId: 'app-2' }, { ...place, repositoryId: 43 }].map(p => repositories.clonePath(p));
    assert.equal(new Set(paths).size, 4);
    assert.ok(paths.every(p => p.startsWith(join(root, 'test-repositories'))));
    for (const bad of [{ tenant: '..' }, { applicationId: 'a/b' }, { repositoryId: '../x' }, { tenant: '' }]) assert.throws(() => repositories.clonePath({ ...place, ...bad }), /no valid place/);
});

test('the application is only its one commit, and nothing of git is left', async t => {
    const { root, commit, repositories } = setUp(t);
    const head = await commit({ 'src/server.ts': 'the pull request' }, 'feature');
    await commit({ 'src/server.ts': 'something newer' }, 'feature');
    const target = join(root, 'run', 'app');
    await repositories.application({ repository: 'acme/tests', commit: head, token: 'secret-token', target });
    assert.equal(readFileSync(join(target, 'src/server.ts'), 'utf8'), 'the pull request');
    assert.deepEqual(readdirSync(join(root, 'run')), ['app']);
});

test('a commit or repository that cannot be read is said in plain words, without the token', async t => {
    const { root, commit, repositories } = setUp(t);
    await commit({ a: '1' });
    const missing = { repository: 'acme/tests', commit: 'f'.repeat(40), token: 'secret-token', target: join(root, 'run', 'app') };
    await assert.rejects(repositories.application(missing), error => /could not be downloaded/.test(error.message) && !`${error.message}${error.log}`.includes('secret-token'));
    assert.deepEqual(readdirSync(join(root, 'run')), []);
    await assert.rejects(repositories.testRepository({ ...place, commit: 'e'.repeat(40), target: join(root, 'run', 'tests') }), /could not be read from GitHub/);
    for (const bad of [{ repository: '--upload-pack=x/y' + '/z' }, { repository: 'acme' }, { commit: 'main' }, { commit: '--help' }]) await assert.rejects(repositories.application({ ...missing, ...bad }), /not valid/);
    await assert.rejects(repositories.testRepository({ ...place, branch: '-x', commit: 'e'.repeat(40), target: join(root, 'x') }), /default branch/);
});

test('a hook or a submodule in a repository is never run or fetched', async t => {
    const { root, commit, repositories, base } = setUp(t);
    const head = await commit({ '.gitmodules': `[submodule "x"]\n\tpath = x\n\turl = ${base}/marker\n`, 'hooks/post-checkout': `#!/bin/sh\ntouch ${base}/ran\n` });
    await repositories.testRepository({ ...place, commit: head, target: join(root, 'run', 'tests') });
    assert.equal(existsSync(join(base, 'ran')), false);
    assert.equal(existsSync(join(root, 'run/tests/x')), false);
});
