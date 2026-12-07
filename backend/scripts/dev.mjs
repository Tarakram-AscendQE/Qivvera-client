/**
 * Local development launcher (P-34: `npm run dev` in backend/). Loads the backend's settings, starts the server, prints
 * the URL once it is ready. Paths are from this file, so it runs from any folder.
 */
import { fileURLToPath } from 'node:url';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

// Node gives each resolved address only 250 ms to connect before trying the next. A remote database
// (for example Neon in the US) can take longer from here, so every address fails together with
// AggregateError [ETIMEDOUT]. Allow 1 s per address for local runs only; hosted runtimes are unchanged.
setDefaultAutoSelectFamilyAttemptTimeout(1000);

// `npm run dev` in backend/ reads backend/.env.local (the API only on port 4000, P-33). The root's one-server
// `npm run dev` reads the root .env.local (QIVVERA_ENV_FILE=.env.local). Paths are from the repository root.
const repo = fileURLToPath(new URL('../../', import.meta.url));
const envFile = process.env.QIVVERA_ENV_FILE ?? 'backend/.env.local';
if (!['.env.local', 'backend/.env.local'].includes(envFile)) { console.error('QIVVERA_ENV_FILE: .env.local or backend/.env.local.'); process.exit(1); }
try { process.loadEnvFile(repo + envFile); }
catch { console.error(`DEV_SETUP_REQUIRED: create ${envFile} (local settings; see ${envFile.replace('.local', '.example')}).`); process.exit(1); }

// No database configured: start a temporary local PostgreSQL in Docker (removed when you stop).
if (!process.env.DATABASE_URL) {
  const { startPostgresContainer } = await import('../../scripts/postgres-container.mjs');
  const container = await startPostgresContainer({ label: 'qivvera-dev', database: 'qivvera' });
  Object.assign(process.env, { DATABASE_URL: container.adminUrl, DATABASE_SSL_MODE: 'disable', QIVVERA_MIGRATE_LOCAL: 'true' });
  // The data (and any GitHub token saved in it) is thrown away on stop, so a throwaway encryption key is enough.
  if (!process.env.QIVVERA_CREDENTIAL_KEY) process.env.QIVVERA_CREDENTIAL_KEY = (await import('node:crypto')).randomBytes(32).toString('base64');
  process.on('exit', container.stop);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
  console.log('  Using a temporary local PostgreSQL (Docker). Its data is removed when you stop.');
}

// With a separate frontend (P-33, npm run dev:backend) PUBLIC_ORIGIN is the app's address, served by another server:
// this one serves the API only, so its own address is checked and both are shown.
const separate = process.env.QIVVERA_SEPARATE_FRONTEND === 'true';
const own = `http://127.0.0.1:${process.env.PORT ?? 3000}`;
const url = separate ? own : (process.env.PUBLIC_ORIGIN || own);
await import('../server/start.mjs');

for (let i = 0; i < 50 && !process.exitCode; i++) {
  try {
    const res = await fetch(`${url}/healthz`);
    if (res.ok) {
      console.log(separate
        ? `\n  Qivvera API is running locally (API only)\n  ➜  API:  ${url}\n  ➜  App:  ${process.env.PUBLIC_ORIGIN} (npm run dev:frontend)\n\n  Press Ctrl+C to stop.\n`
        : `\n  Qivvera is running locally\n  ➜  Local:  ${url}\n\n  Press Ctrl+C to stop.\n`);
      break;
    }
  } catch { /* server not listening yet */ }
  await new Promise(r => setTimeout(r, 200));
}
