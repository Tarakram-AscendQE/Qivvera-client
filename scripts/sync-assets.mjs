import { mkdirSync, copyFileSync } from 'node:fs';
// Static files for the web root. The app itself (app.js) is written to frontend/public by Vite.
mkdirSync('frontend/public', { recursive: true });
for (const file of ['index.html', 'app.css', 'workflow.css', 'assurance.css', 'resolution.css', 'theme.css', 'logo.svg', 'inter.woff2', 'INTER-LICENSE.txt'])
    copyFileSync(`frontend/static/${file}`, `frontend/public/${file}`);
// The shared Q loader keeps its stylesheet next to its component (frontend/src/shared).
copyFileSync('frontend/src/shared/qivvera-loader.css', 'frontend/public/qivvera-loader.css');
console.log('Static assets synchronised from frontend/static/ to frontend/public/; no runtime secrets copied.');
