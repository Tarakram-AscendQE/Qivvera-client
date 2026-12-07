/**
 * Local development launcher for the Python agents service: reads agents/.env.local, then runs
 * `python -m qivvera_agents` from agents/.venv with QIVVERA_AGENTS_RELOAD=true, so the service restarts whenever
 * a .py file in agents/qivvera_agents changes. Local only; the container never uses this.
 *
 * Only a few shell variables are passed on (below), so other secrets in your shell never reach the agents process.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const agents = fileURLToPath(new URL('../agents/', import.meta.url));
const python = `${agents}.venv/bin/python`;
if (!existsSync(python)) {
  console.error('AGENTS_SETUP_REQUIRED: run `npm run agents:setup` once (it creates agents/.venv).');
  process.exit(1);
}
let settings;
try { settings = parseEnv(readFileSync(`${agents}.env.local`, 'utf8')); }
catch {
  console.error('AGENTS_SETUP_REQUIRED: create agents/.env.local (docs/local-docker.md, "Running the agents service locally").');
  process.exit(1);
}

const PASSED = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM', 'TZ'];
const env = Object.fromEntries(PASSED.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
const child = spawn(python, ['-m', 'qivvera_agents'], { cwd: agents, stdio: 'inherit',
  env: { ...env, ...settings, QIVVERA_AGENTS_RELOAD: 'true' } });

// Ctrl+C reaches the Python process directly (same terminal), so wait for it to stop; pass a SIGTERM on.
process.on('SIGINT', () => {});
process.on('SIGTERM', () => child.kill('SIGTERM'));
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
