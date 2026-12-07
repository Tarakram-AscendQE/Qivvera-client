import { readFileSync } from 'node:fs';
import { PRODUCT_VERSION } from '../server/release.mjs';
// P-34: three packages (the coordinating root, backend/, frontend/), each checked against its own lock file.
for (const folder of ['../../', '../', '../../frontend/']) {
    const p = JSON.parse(readFileSync(new URL(folder + 'package.json', import.meta.url))), l = JSON.parse(readFileSync(new URL(folder + 'package-lock.json', import.meta.url)));
    if (p.name !== l.name || p.version !== l.version || p.version !== PRODUCT_VERSION || p.version !== l.packages[''].version || !p.private)
        throw new Error('PACKAGE_IDENTITY_MISMATCH');
    for (const group of ['dependencies', 'devDependencies']) {
        if (JSON.stringify(p[group]) !== JSON.stringify(l.packages[''][group]))
            throw new Error('LOCK_ROOT_MISMATCH');
        for (const [name, version] of Object.entries(p[group] ?? {}))
            if (l.packages['node_modules/' + name]?.version !== version)
                throw new Error('DEPENDENCY_VERSION_MISMATCH');
    }
    for (const [key, pkg] of Object.entries(l.packages))
        if (key && (!pkg.integrity || !pkg.resolved))
            throw new Error('DEPENDENCY_IDENTITY_MISSING');
}
console.log('Manifests, pinned versions, and existing registry integrity metadata agree (root, backend, frontend). This is not a fresh install verification.');
