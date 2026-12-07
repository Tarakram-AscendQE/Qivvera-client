# Qivvera agents service

Python 3.12, FastAPI. Internal only: the Qivvera backend is its only caller, with a service token. Spec:
`spec/obligation-workflow/ARCHITECTURE.md`. Local setup: `docs/local-docker.md` ("The agents service").

```bash
npm run agents:setup   # once: agents/.venv with everything (requirements-all.txt = requirements.txt + requirements-dev.txt)
npm run agents:dev     # run it locally from agents/.venv, restarting on every .py change (reads agents/.env.local)
npm run test:agents    # pytest against a real backend and a throwaway PostgreSQL (and Neo4j for the graph tests)
```

Rules this code keeps (CLAUDE.md, AGENTS.md):
- No token, no start; every `/v1` route checks it in constant time.
- No database (P-32): every PostgreSQL read and write goes through the backend's internal routes (`backend_client.py`),
  which check the tenant and every record. No database URL, login or driver (`psycopg` is a test-only dependency).
  The agents' own SQL is checked here (`pglast`) and run by the backend with the tenant's read-only login.
- Credentials arrive with the request that needs them and live in a `RunSecrets` for that request only: never in
  `os.environ`, logs (`logs.py` redacts them), events or responses.
- Outbound HTTP goes to fixed hosts only, with no redirects, a timeout and a size cap (`outbound.py`).
- Install everything (run and test) with `pip install -r requirements-all.txt` from `agents/`; the Docker image installs
  `requirements.txt` only.
- Dependencies change only by editing `requirements.in` and recompiling with
  `pip-compile --generate-hashes --strip-extras --allow-unsafe`.
