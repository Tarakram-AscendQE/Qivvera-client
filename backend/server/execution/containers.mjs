/**
 * The containers of one test run (spec/verification-workflow/SPEC-execution-worker.md), through the `docker` program.
 *
 * - Everything created here (containers, networks, volumes) has this worker's label and this run's label, and is found and removed only
 *   by them. Nothing else on the computer is ever listed, stopped or removed.
 * - Code from a repository runs without root, without extra rights, and with limits. It gets no folder of this computer: files go in and
 *   come out as streams.
 * - A network is either open (while something is installed) or internal: no way out, neither to the internet nor to this computer.
 */
import { spawn } from 'node:child_process';
import { runCommand, RunProblem } from './commands.mjs';

export const WORKER_LABEL = 'com.qivvera.execution.worker', RUN_LABEL = 'com.qivvera.execution.run';
const USER = '1000:1000';
const ID = /^[A-Za-z0-9-]{8,64}$/;
const DOCKER_MS = 60_000, PULL_MS = 10 * 60_000;
/** What the docker program itself needs to find its engine; nothing else of this process reaches it. */
const FOR_DOCKER = ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY', 'XDG_RUNTIME_DIR'];
const env = Object.fromEntries(FOR_DOCKER.filter(name => process.env[name]).map(name => [name, process.env[name]]));

const docker = (args, options = {}) => runCommand('docker', args, { env, timeoutMs: DOCKER_MS, ...options });
async function must(args, problem, options) {
    const done = await docker(args, options);
    if (done.code !== 0) throw new RunProblem(problem, { log: done.output });
    return done.stdout.trim();
}

/** Whether Docker can be used at all, as a sentence for the operator; null when it can. */
export async function dockerProblem() {
    try {
        const done = await docker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 15_000 });
        return done.code === 0 ? null : 'Docker is not running on this computer.';
    } catch { return 'The docker program was not found on this computer.'; }
}

/** Removes everything with this label, in the order Docker allows. Errors are returned, not thrown: cleaning up goes on. */
async function removeLabelled(label) {
    const problems = [];
    const list = async args => (await docker([...args, '--quiet', '--filter', `label=${label}`])).stdout?.split('\n').filter(Boolean) ?? [];
    for (const [find, remove] of [[['ps', '--all'], ['rm', '--force', '--volumes']], [['network', 'ls'], ['network', 'rm']], [['volume', 'ls'], ['volume', 'rm', '--force']]]) {
        try {
            const found = await list(find);
            if (!found.length) continue;
            const done = await docker([...remove, ...found]);
            if (done.code !== 0) problems.push(done.output.trim());
        } catch (error) { problems.push(error.message); }
    }
    return problems;
}
/** What an earlier process of this same worker left behind. */
export const sweep = workerId => { if (!ID.test(workerId)) throw new Error('INVALID_WORKER_ID'); return removeLabelled(`${WORKER_LABEL}=${workerId}`); };

export function createContainers({ workerId, runId, signal }) {
    if (!ID.test(workerId) || !ID.test(runId)) throw new Error('INVALID_RUN_ID');
    const labels = ['--label', `${WORKER_LABEL}=${workerId}`, '--label', `${RUN_LABEL}=${runId}`], name = role => `qivvera-${runId}-${role}`;

    function options({ role, network, shareNetworkOf, alias, volumes = {}, values = {}, workdir, memory, tmpfs = [], user = USER, capabilities = [] }) {
        return ['--name', name(role), ...labels, '--init', '--cap-drop', 'ALL', ...capabilities.flatMap(c => ['--cap-add', c]), '--security-opt', 'no-new-privileges',
            '--pids-limit', '512', '--memory', memory, '--memory-swap', memory, '--cpus', '4', '--shm-size', '512m', '--log-driver', 'json-file', '--log-opt', 'max-size=5m', '--log-opt', 'max-file=1', '--log-opt', 'compress=false',
            '--network', shareNetworkOf ? `container:${name(shareNetworkOf)}` : network ? name(network) : 'none', ...(alias ? ['--network-alias', alias] : []),
            ...(user ? ['--user', user] : []), ...(workdir ? ['--workdir', workdir] : []), ...tmpfs.flatMap(t => ['--tmpfs', t]),
            ...Object.entries(volumes).flatMap(([volume, at]) => ['--volume', `${name(volume)}:${at}`]),
            ...Object.entries(values).flatMap(([key, value]) => ['--env', `${key}=${value}`])];
    }

    return {
        /** Makes sure the image is here. Returns its exact identity, for the record. */
        async image(reference) {
            const inspect = () => docker(['image', 'inspect', '--format', '{{if .RepoDigests}}{{index .RepoDigests 0}}{{else}}{{.Id}}{{end}}', reference], { signal });
            let found = await inspect();
            if (found.code !== 0) {
                await must(['pull', '--quiet', reference], `The image ${reference} could not be downloaded.`, { signal, timeoutMs: PULL_MS });
                found = await inspect();
            }
            return found.stdout.trim();
        },
        network: (role, { internal }) => must(['network', 'create', ...labels, ...(internal ? ['--internal'] : []), name(role)], 'A network for the run could not be created.', { signal }),
        volume: role => must(['volume', 'create', ...labels, name(role)], 'Storage for the run could not be created.', { signal }),

        /** Copies a folder into a volume, owned by the user that later runs the code. Links are copied as links. */
        async fill(volume, folder, image) {
            const pack = spawn('tar', ['--create', '--file', '-', '--directory', folder, '.'], { env: { PATH: process.env.PATH, LANG: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] });
            const packed = new Promise((done, failed) => pack.on('error', failed).on('close', done));
            packed.catch(() => {});
            await must(['run', '--rm', '--interactive', ...options({ role: `fill-${volume}`, volumes: { [volume]: '/to' }, memory: '256m', user: '0:0', capabilities: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER'] }),
                image, 'sh', '-c', `tar -xf - -C /to --no-same-owner && chown -R ${USER} /to`], 'The code could not be copied into the container.', { signal, input: pack.stdout, timeoutMs: 5 * 60_000 });
            if (await packed !== 0) throw new RunProblem('The code could not be read for the container.');
        },

        /** Runs one command to its end in a new container: { code, timedOut, output }. */
        async once({ image, command, timeoutMs, onOutput, ...rest }) {
            try { return await docker(['run', '--rm', ...options(rest), image, ...command], { signal, timeoutMs, onOutput, maxStdout: 0 }); }
            // The docker program was stopped, not the container: that takes its own command.
            finally { await docker(['rm', '--force', '--volumes', name(rest.role)]); }
        },
        /** Starts a container that keeps running. */
        start: ({ image, command = [], ...rest }) => must(['run', '--detach', ...options(rest), image, ...command], 'A container could not be started.', { signal }),
        /** Runs a command inside a running container. */
        inside: (role, command, timeoutMs = 15_000) => docker(['exec', name(role), ...command], { signal, timeoutMs }),
        isRunning: async role => (await docker(['inspect', '--format', '{{.State.Running}}', name(role)], { signal })).stdout.trim() === 'true',
        /** The end of what a container printed. */
        printed: async role => (await docker(['logs', '--tail', '200', name(role)], { signal })).output,
        /** One file of a volume, or null when it is not there or larger than `limit`. */
        async read(volume, file, image, limit = 1024 * 1024) {
            const done = await docker(['run', '--rm', ...options({ role: `read-${volume}`, volumes: { [volume]: '/from:ro' }, memory: '128m' }), image, 'cat', `/from/${file}`], { signal, maxStdout: limit });
            return done.code === 0 ? done.stdout : null;
        },
        remove: () => removeLabelled(`${RUN_LABEL}=${runId}`),
    };
}
