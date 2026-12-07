import { mkdirSync, copyFileSync } from 'node:fs';
// Static files for the web root. The app itself (app.js) is written to frontend/public by Vite, or to frontend/dist
// for a separate frontend (P-33, npm run dev:frontend; that folder is git-ignored).
const target = process.argv[2] ?? 'frontend/public';
if (!['frontend/public', 'frontend/dist'].includes(target)) throw new Error('sync-assets: frontend/public or frontend/dist only.');
mkdirSync(target, { recursive: true });
for (const file of ['index.html', 'app.css', 'workflow.css', 'assurance.css', 'resolution.css', 'theme.css', 'logo.svg', 'inter.woff2', 'INTER-LICENSE.txt'])
    copyFileSync(`frontend/static/${file}`, `${target}/${file}`);
console.log(`Static assets synchronised from frontend/static/ to ${target}/; no runtime secrets copied.`);
