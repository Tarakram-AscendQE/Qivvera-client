/**
 * The two repositories of a test run (spec/verification-workflow/SPEC-execution-worker.md).
 *
 * - Test repository: one bare clone per tenant, application and repository, kept between runs. New commits are fetched when a run needs them.
 * - Development repository: only the asked commit, without history, into the run's folder. Nothing of it is kept.
 *
 * Both are checked out into plain folders without any git data. Git checks a commit's content against its id, so the folder is
 * that commit. The token reaches git only through its environment, for the one fetch: it is never in an address, an argument or a
 * file. Git's own settings on this computer are ignored, no hook or submodule is followed, and a redirect is refused.
 */
import { mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runCommand, RunProblem } from './commands.mjs';

const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,254}$/;
const PART = /^[A-Za-z0-9_-]{1,80}$/;
const FETCH_MS = 5 * 60_000, LOCAL_MS = 2 * 60_000;

/** `origin` is only changed by tests, which fetch from a folder. */
export function createRepositories({ root, origin = 'https://github.com' }) {
    const address = repository => `${origin}/${repository}.git`;
    const local = !origin.startsWith('https://');

    function environment(token, extra = {}) {
        const settings = [
            ['http.followRedirects', 'false'], ['credential.helper', ''], ['core.hooksPath', '/dev/null'], ['submodule.recurse', 'false'],
            ['protocol.allow', 'never'], [local ? 'protocol.file.allow' : 'protocol.https.allow', 'always'], ['transfer.fsckObjects', 'true'],
            ['gc.autoDetach', 'false'], ['advice.detachedHead', 'false'], ['init.defaultBranch', 'main'],
            ...(token ? [[`http.${origin}/.extraHeader`, `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]] : []),
        ];
        return { PATH: process.env.PATH, HOME: root, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: String(settings.length),
            ...Object.fromEntries(settings.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])), ...extra };
    }
    /** What git said never leaves with a token in it, whatever git decided to print. */
    const scrubbed = (text, token) => (token ? [token, Buffer.from(`x-access-token:${token}`).toString('base64')].reduce((t, secret) => t.replaceAll(secret, '***'), text) : text);

    async function git(args, { token = null, env, timeoutMs = LOCAL_MS, signal, problem }) {
        const done = await runCommand('git', args, { env: environment(token, env), cwd: root, timeoutMs, signal });
        if (done.timedOut) throw new RunProblem(`${problem} It took too long.`);
        if (done.code !== 0) throw new RunProblem(problem, { log: scrubbed(done.output, token) });
        return done.stdout.trim();
    }
    const has = async (folder, commit, signal) => {
        const done = await runCommand('git', ['--git-dir', folder, 'cat-file', '-e', `${commit}^{commit}`], { env: environment(null), cwd: root, timeoutMs: LOCAL_MS, signal });
        return done.code === 0;
    };

    /** The files of one commit, as a plain folder. The list of files is kept beside the folder, so that runs never share it. */
    async function checkOut(folder, commit, target, signal) {
        await mkdir(target, { recursive: true, mode: 0o700 });
        const index = `${target}.index`, env = { GIT_INDEX_FILE: index }, at = ['--git-dir', folder, '--work-tree', target], problem = 'The files of the commit could not be written.';
        try {
            await git([...at, 'read-tree', commit], { env, signal, problem });
            await git([...at, 'checkout-index', '--all', '--force'], { env, signal, problem });
        } finally { await rm(index, { force: true }); }
        return target;
    }
    function checked({ repository, commit }) {
        if (!REPOSITORY.test(repository ?? '') || !SHA.test(commit ?? '')) throw new RunProblem('The repository or its commit is not valid.');
    }

    return {
        clonePath({ tenant, applicationId, repositoryId }) {
            const parts = [tenant, applicationId, String(repositoryId)];
            if (!parts.every(p => PART.test(p))) throw new RunProblem('The test repository has no valid place on this server.');
            return join(resolve(root), 'test-repositories', parts[0], parts[1], `${parts[2]}.git`);
        },

        /** The kept clone, with this commit in it, checked out into `target`. */
        async testRepository({ tenant, applicationId, repository, repositoryId, branch, commit, token, target, signal }) {
            checked({ repository, commit });
            if (!BRANCH.test(branch ?? '') || branch.includes('..')) throw new RunProblem('The test repository has no usable default branch.');
            const folder = this.clonePath({ tenant, applicationId, repositoryId }), problem = `The test repository ${repository} could not be read from GitHub.`;
            if (!existsSync(join(folder, 'HEAD'))) {
                await mkdir(folder, { recursive: true, mode: 0o700 });
                await git(['init', '--quiet', '--bare', folder], { signal, problem: 'The clone of the test repository could not be created.' });
            }
            const fetch = what => git(['--git-dir', folder, 'fetch', '--quiet', '--no-tags', address(repository), what], { token, signal, problem, timeoutMs: FETCH_MS });
            if (!await has(folder, commit, signal)) await fetch(`+refs/heads/${branch}:refs/heads/${branch}`);
            if (!await has(folder, commit, signal)) await fetch(`${commit}:refs/qivvera/commits/${commit}`);
            return checkOut(folder, commit, target, signal);
        },

        /** This one commit of the application, checked out into `target`. The git data it came in is deleted at once. */
        async application({ repository, commit, token, target, signal }) {
            checked({ repository, commit });
            const folder = `${target}.git`, problem = `The commit ${commit.slice(0, 7)} of ${repository} could not be downloaded from GitHub.`;
            try {
                await mkdir(folder, { recursive: true, mode: 0o700 });
                await git(['init', '--quiet', '--bare', folder], { signal, problem });
                await git(['--git-dir', folder, 'fetch', '--quiet', '--no-tags', '--depth', '1', address(repository), `${commit}:refs/qivvera/commit`], { token, signal, problem, timeoutMs: FETCH_MS });
                return await checkOut(folder, commit, target, signal);
            } finally { await rm(folder, { recursive: true, force: true }); }
        },
    };
}
