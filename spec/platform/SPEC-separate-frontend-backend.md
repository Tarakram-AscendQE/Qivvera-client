# Proposal: the frontend and the backend on separate ports

Status: **B chosen by the user and built for local work (2026-12-07), as P-33**: the app on port 3000, the API on
4000, cross-origin, behind `QIVVERA_SEPARATE_FRONTEND` (off by default). AWS hosting is still P-12 (one address through
Amplify) until the architect decides. Asked for by the user: "the frontend and backend run on different ports, not on
a single port", locally and in deployment.

## Today

- One Node process serves both: the built React app (`frontend/public`: `index.html`, `app.js`) and the API, on one
  port (3000 locally). `npm run dev` builds the app first, so a frontend change needs a rebuild and a reload.
- `AGENTS.md`: the app is "built into one frontend/public/app.js that the Node server and Vercel serve". The Vercel
  deployment stays exactly as it is (P-11).
- Already decided for AWS (P-09, P-12, user, 2026-12-01): the frontend goes to **AWS Amplify** and the backend to
  **ECS**: separate servers. "Amplify forwards `/api/*` to the backend, so the page and the API keep one address."

Sign-in depends on the browser seeing one address:

| Protection | Where | What it needs |
|---|---|---|
| Session cookie `HttpOnly; SameSite=Strict` (`__Host-` prefix with HTTPS) | `backend/server/workspace-auth.mjs` | The page and the API on one site |
| Writes must come from `PUBLIC_ORIGIN` (`Origin` header), else 403 `ORIGIN_REJECTED` | `backend/api/common/security.ts` | One known origin |
| CSRF token in `X-CSRF-Token` on every write | `security.ts`, `frontend/src/app/api-client.ts` | Unchanged either way |
| CSP `default-src 'self'; connect-src 'self'` | `security.ts` | The API on the page's own origin |
| The app calls `/api/...` with `credentials: 'same-origin'` | `api-client.ts` | The API on the page's own origin |

## Two ways to separate them

### A. Separate servers and ports, one browser address (P-12 as recorded) — recommended

The frontend and the backend run as separate processes on separate ports. Whatever serves the page forwards `/api/*`
to the backend, so the browser still sees one address.

- **Locally:** `npm run dev:frontend` runs Vite on `127.0.0.1:5173` with instant reload, forwarding `/api` and `/healthz`
  to the backend. `npm run dev:backend` runs the API only on `127.0.0.1:3000`, with `PUBLIC_ORIGIN=http://127.0.0.1:5173`.
- **AWS:** Amplify serves the app and forwards `/api/*` to ECS (P-12). The CSP and the other security headers move to
  Amplify's header settings. The backend reads the client IP from trusted forwarded headers for its sign-in rate
  limits (P-12).
- **Backend:** a new setting `QIVVERA_SERVE_FRONTEND=false` makes it API-only (no web root files). The default stays
  `true`, so Vercel, today's `npm run dev` and the browser suites do not change.
- **Unchanged:** the cookie, the CSRF token, the `Origin` check, the code's `/api/...` paths. No CORS.
- **Cost:** small. About 3 slices (below).

### B. Separate browser origins (cross-origin, CORS)

The page lives at one origin (for example `https://app.example.com`) and calls the API at another
(`https://api.example.com`).

- The backend answers CORS preflights (`OPTIONS`) for an exact allowlist of frontend origins, with credentials. It
  never reflects an arbitrary `Origin`, and never uses `*`. Routing today deliberately sends no automatic `OPTIONS`
  reply, so this is new middleware before every route.
- `PUBLIC_ORIGIN` becomes an allowlist. The app gets an API base URL at build time, and its fetches use
  `credentials: 'include'`.
- **Cookies:** `SameSite=Strict` still works only if both origins are on the same registrable domain (`app.` and
  `api.` of one domain). On different domains (for example Amplify's default `*.amplifyapp.com`), the cookie must
  become `SameSite=None; Secure`. That drops one of the three CSRF defences, leaving only the token and the `Origin`
  check.
- The CSP's `connect-src` must name the API origin, and every browser suite must start two servers.
- **Reverses P-12** and changes `AGENTS.md`'s hosting rule, so it needs the architect and a new recorded decision.
- **Cost:** larger, and every security check above has to be redone and re-tested (`security-and-hardening`).

**Recommendation: A.** It gives separate ports and separate deployments (as P-12 already plans), keeps every
sign-in protection exactly as tested, and changes the least. Choose B only if the API must be called from pages on
other sites.

## If A is approved: slices

1. **API-only backend.** `QIVVERA_SERVE_FRONTEND` (default `true`). Tests: with `false` the web root files are not
   served (404) and every API route, `/healthz` and the internal routes still work; with the default, nothing changes.
2. **Two local commands.** `npm run dev:backend` (API only, `PUBLIC_ORIGIN` set to the Vite address) and
   `npm run dev:frontend` (Vite with `server.proxy` for `/api` and `/healthz`, bound to `127.0.0.1`). `npm run dev`
   stays as it is. Tests: sign-in, a write with CSRF, and a refused write from another origin, all through the Vite
   address.
3. **Docs.** `docs/local-docker.md` and the README. Amplify's `amplify.yml`, its header settings and the
   forwarded-IP rule belong to the AWS hosting spec (P-09, P-12), not to this proposal.

Gates: `npm run check`, every PostgreSQL suite, every native browser suite (they keep using the single-port server).

## Decision needed

- **A or B.** A matches the recorded P-12; B reverses it and needs the architect.
- **With A:** should `npm run dev` start both processes by default, or stay single-port while the two new commands
  are added?
