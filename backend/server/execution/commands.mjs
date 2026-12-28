/**
 * Starting a program for the execution worker: git and docker, nothing else. Arguments are passed as a list, never through a shell.
 *
 * The output is kept only up to a limit, and the program is stopped when its time is over or `signal` aborts.
 */
import { spawn } from 'node:child_process';

/** Why a run cannot go on, in words for the person who reads the page. `log` is what the program printed. */
export class RunProblem extends Error {
    constructor(message, { log = '' } = {}) { super(message); this.log = log; }
}
/** The run was told to stop: cancelled, its lease lost, or the worker itself stopping. */
export class RunStopped extends Error {}

const KEEP = 64 * 1024;

/** The end of a long output, where the reason usually is. */
export function tail(limit = KEEP) {
    let parts = [], size = 0;
    return {
        add(chunk) {
            parts.push(chunk); size += chunk.length;
            if (size > 4 * limit) { const all = Buffer.concat(parts).subarray(-limit); parts = [all]; size = all.length; }
        },
        text: () => Buffer.concat(parts).subarray(-limit).toString('utf8'),
    };
}

/**
 * Runs one program to its end: { code, timedOut, output, stdout }. `output` is the end of both streams together; `stdout` is kept whole
 * up to `maxStdout`, and more than that is an error. `input` is a stream or text for the program.
 */
export function runCommand(program, args, { env, cwd, input = null, timeoutMs, maxStdout = 1024 * 1024, onOutput, signal } = {}) {
    return new Promise((done, failed) => {
        if (signal?.aborted) return failed(new RunStopped('stopped'));
        const child = spawn(program, args, { env, cwd, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
        const both = tail(), out = [];
        let size = 0, timedOut = false, tooMuch = false;
        const kill = () => child.kill('SIGKILL');
        const timer = timeoutMs ? setTimeout(() => { timedOut = true; kill(); }, timeoutMs) : null;
        signal?.addEventListener('abort', kill, { once: true });
        child.stdout.on('data', chunk => {
            both.add(chunk); onOutput?.(chunk);
            if (tooMuch || !maxStdout) return;
            size += chunk.length;
            if (size > maxStdout) { tooMuch = true; out.length = 0; } else out.push(chunk);
        });
        child.stderr.on('data', chunk => { both.add(chunk); onOutput?.(chunk); });
        if (input !== null) {
            child.stdin.on('error', () => {});       // the program ended before it read everything; its exit code says why
            if (typeof input === 'string' || Buffer.isBuffer(input)) child.stdin.end(input);
            else { input.on('error', kill); input.pipe(child.stdin); }
        }
        const end = settle => { clearTimeout(timer); signal?.removeEventListener('abort', kill); settle(); };
        child.on('error', error => end(() => failed(error)));
        child.on('close', code => end(() => {
            if (signal?.aborted) return failed(new RunStopped('stopped'));
            done({ code, timedOut, tooMuch, output: both.text(), stdout: tooMuch ? null : Buffer.concat(out).toString('utf8') });
        }));
    });
}
