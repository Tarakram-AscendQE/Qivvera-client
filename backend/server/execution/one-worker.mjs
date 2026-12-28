/**
 * One worker for one folder on this computer. A second one would clean up the first one's containers when it starts.
 * The operating system lets go of the address when the process ends, however it ends; a file left behind by a crash is recognised.
 */
import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

const answers = path => new Promise(done => {
    const socket = connect(path, () => { socket.destroy(); done(true); });
    socket.on('error', () => done(false));
});
const listen = path => new Promise((done, failed) => {
    const server = createServer(socket => socket.destroy());
    server.on('error', failed);
    server.listen(path, () => { server.unref(); done(server); });
});

/** Returns what lets go of the folder again, or null when another worker already works in it. */
export async function onlyWorkerFor(folder) {
    const path = join(tmpdir(), `qivvera-worker-${createHash('sha256').update(`${userInfo().uid}:${folder}`).digest('hex').slice(0, 16)}.sock`);
    for (let again = true; ; again = false) {
        try {
            const server = await listen(path);
            return () => new Promise(done => server.close(done));
        } catch (error) {
            if (error.code !== 'EADDRINUSE') throw error;
            if (!again || await answers(path)) return null;
            await unlink(path).catch(() => {});
        }
    }
}
