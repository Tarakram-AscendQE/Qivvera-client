import { mkdirSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// Static files for the web root, copied from frontend/static. The app itself (app.js) is written by Vite: to
// frontend/public (committed; served by the backend in one-server mode and by Vercel), or to frontend/dist for a
// separate frontend (P-33, npm run dev; git-ignored). Paths are from this file, so it runs from any folder.
const frontend = fileURLToPath(new URL('..', import.meta.url));
const target = process.argv[2] ?? 'public';
if (!['public', 'dist'].includes(target)) throw new Error('sync-assets: public or dist only.');
mkdirSync(`${frontend}${target}`, { recursive: true });
for (const file of ['index.html', 'app.css', 'workflow.css', 'assurance.css', 'resolution.css', 'theme.css', 'logo.svg', 'inter.woff2', 'INTER-LICENSE.txt'])
    copyFileSync(`${frontend}static/${file}`, `${frontend}${target}/${file}`);
// The Q loader's styles live beside its component (src/shared/QivveraLoader.tsx).
copyFileSync(`${frontend}src/shared/qivvera-loader.css`, `${frontend}${target}/qivvera-loader.css`);
console.log(`Static assets synchronised from frontend/static/ to frontend/${target}/; no runtime secrets copied.`);
