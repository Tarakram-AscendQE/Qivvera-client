/**
 * The separate frontend for local work (P-33, P-34: `npm run dev` in frontend/): the app on http://127.0.0.1:3000,
 * calling the backend's API on http://127.0.0.1:4000 (`npm run dev` in backend/). Builds the app once, rebuilds it whenever frontend/src changes
 * (refresh the page to see a change), and serves it with the backend's strict security headers, which allow API calls
 * to exactly that origin (frontend/vite.config.ts). Everything goes to frontend/dist (git-ignored): the committed
 * frontend/public is never touched.
 *
 * Settings come from frontend/.env.local (see frontend/.env.example), or the shell:
 *   QIVVERA_API_ORIGIN     the backend's origin (default http://127.0.0.1:4000)
 *   QIVVERA_FRONTEND_PORT  this server's port (default 3000)
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, watch } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));   // frontend/
// The frontend's own settings (frontend/.env.local, optional); values given in the shell win.
const envFile = fileURLToPath(new URL('../.env.local', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
const api = process.env.QIVVERA_API_ORIGIN ?? 'http://127.0.0.1:4000';
const port = process.env.QIVVERA_FRONTEND_PORT ?? '3000';
const vite = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));
const config = fileURLToPath(new URL('../vite.config.ts', import.meta.url));
const env = { ...process.env, VITE_QIVVERA_API_ORIGIN: api, QIVVERA_FRONTEND_PORT: port };

// First a clean build (Vite empties frontend/dist), then the static files (index.html, CSS, logo, font) are copied in.
for (const args of [[vite, 'build', '--config', config, '--logLevel', 'warn'], ['scripts/sync-assets.mjs', 'dist']]) {
  const done = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', env });
  if (done.status !== 0) process.exit(done.status ?? 1);
}
const children = [
  spawn(process.execPath, [vite, 'build', '--config', config, '--watch', '--logLevel', 'warn'], { cwd: root, stdio: 'inherit',
    env: { ...env, QIVVERA_FRONTEND_WATCH: 'true' } }),
  spawn(process.execPath, [vite, 'preview', '--config', config], { cwd: root, stdio: 'inherit', env }),
];
// The watch build rebuilds only app.js. Copy the static files (CSS, index.html, logo) again whenever one changes, so a style
// change shows up on the next refresh instead of needing a restart (the cause of new screens appearing unstyled).
let resync;
const copyStatic = () => { clearTimeout(resync); resync = setTimeout(() => spawnSync(process.execPath, ['scripts/sync-assets.mjs', 'dist'], { cwd: root, stdio: 'inherit', env }), 200); };
for (const dir of ['static', 'src/shared']) watch(`${root}${dir}`, copyStatic);
console.log(`\n  Qivvera app:  http://127.0.0.1:${port}\n  It calls the API at ${api} (start it with npm run dev in backend/).\n  Press Ctrl+C to stop.\n`);
// Ctrl+C reaches the children directly (same terminal); a SIGTERM is passed on. When one stops, both stop.
process.on('SIGINT', () => {});
process.on('SIGTERM', () => { for (const child of children) child.kill('SIGTERM'); });
for (const child of children) child.on('exit', code => { for (const other of children) other.kill('SIGTERM'); process.exitCode = code ?? 0; });
