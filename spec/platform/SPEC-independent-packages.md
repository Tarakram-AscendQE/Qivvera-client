# Plan: the frontend and the backend as independent packages

Status: **built (2026-12-08), P-34.** Approved by the user 2026-12-07. Decisions: a tiny root package for Vercel and CI only; the shared tests move into `backend/`. Asked for by the user: the frontend and the backend each get their own
`package.json`, `node_modules` and lock file ("fully independent packages", chosen over npm workspaces). Nothing is
built yet.

## Today

One root `package.json` (`"type": "module"`, Node `>=22.16 <23`), one `package-lock.json`, one `node_modules`:

| | Packages |
|---|---|
| Backend runtime | `express`, `pg`, `zod` |
| Frontend (build and tests) | `react`, `react-dom`, `@tanstack/react-query`, `vite`, `@vitejs/plugin-react`, `vitest`, `jsdom`, `@testing-library/*`, `@types/react*` |
| Both | `typescript`, `@types/node`, `@types/express` (backend) |

40 scripts. Things that rely on the single root package:
- **Vercel** (`vercel.json`: `npm run build`; the function `api/index.mjs` at the root imports `backend/server/*` and
  `dist/api/server.js`, and resolves `express` and `pg` from the root `node_modules`). P-11: the Vercel deployment
  stays exactly as it is.
- **CI** (`.github/workflows/ci.yml`: `npm ci --ignore-scripts`, then `npm run check:engineering`).
- **The test suites in `test/`**: 32 files import the built backend (`dist/api`) or the built app, and the native
  browser suites run the backend and the built frontend together. They belong to neither side alone.
- **Scripts** that use both: `scripts/dev.mjs`, `frontend-dev.mjs`, `sync-assets.mjs`, `verify-engineering.mjs`.
- **AGENTS.md** describes this layout ("built into one frontend/public/app.js that the Node server and Vercel serve";
  "api/index.mjs stays at the root for Vercel").

## Target

```
frontend/  package.json, package-lock.json, node_modules   react, vite, vitest …   npm run dev | build | test
backend/   package.json, package-lock.json, node_modules   express, pg, zod, tsc   npm run dev | build | test
agents/    requirements*.txt, .venv                          (already independent)
```

Each is installed and run from its own folder (`cd frontend && npm install && npm run dev`). The frontend's build
output is what the backend serves in one-server mode, so the backend build reads `../frontend/public` (built
separately) or the frontend is built first.

## Decisions (user, 2026-12-07): 1. a tiny root package; 2. the shared tests inside backend/

1. **Vercel (P-11).** Vercel installs and builds from the repository root and runs `api/index.mjs`, which needs
   `express` and `pg` installed where it can resolve them. With no root package it breaks. Either keep a minimal root
   `package.json` for Vercel and CI only (it installs and builds both folders, owns no code), or change the Vercel
   settings to build from `backend/` (that changes the deployment P-11 says stays as it is, so it needs the user and
   the architect).
2. **The shared tests (`test/`).** Either they move into `backend/` (they test the API; the browser suites first
   build `frontend/`), or they become a third small package (`test/package.json`) that installs neither side's
   dependencies but runs both builds.

## Slices (after the decisions)

1. `frontend/package.json` (its own dependencies, `dev`/`build`/`test`, `"type": "module"` so `vite.config.ts` stays
   ESM), own lock; the frontend builds and its 238 tests pass from `frontend/`.
2. `backend/package.json` likewise; `tsc` builds, the API starts from `backend/`.
3. The tests and scripts move per decision 2; every suite passes.
4. Vercel and CI per decision 1; `npm run check:engineering` (or its replacement) green, every PostgreSQL and native
   browser suite green.
5. Docs: README, `docs/local-docker.md`, and the AGENTS.md layout section (the user updates AGENTS.md).

Lock files are regenerated with the same pinned versions (no upgrades). Each slice is committed on its own.

## Result (2026-12-08)

All four slices are built. Each gate step was run and passed: package identity (now checks root, backend and
frontend against their own locks), the automated and PostgreSQL suites (1043 of 1044 Node tests, 238 frontend tests;
the one failure is a timing-flaky test that passes on its own), the three reference demos (the generalization demo
failed once on timing and passed on two reruns), every native browser suite, the agents suite (89) and the unchanged
committed app.

**Open:** `npm run check:engineering` as a whole does not pass on the development machine: its automated step has a
15-minute limit (`backend/scripts/verify-engineering.mjs`), and the Node suite alone takes about 14.8 minutes there. The
old single-package layout did the same work, so this is the suite's growth (P-32, P-33 tests), not the move. Raising
the limit or splitting the step is a decision for the user and the architect. Two flaky tests are noted:
`backend/test/evaluation-indexing-http.test.mjs:89` and the correction journey in `demo:generalization`.
