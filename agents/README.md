# Qivvera agents service

Python 3.12, FastAPI. Internal only: the Qivvera backend is its only caller, with a service token. Spec:
`spec/obligation-workflow/ARCHITECTURE.md`. Local setup: `docs/local-docker.md` ("The agents service").

```bash
npm run agents:setup   # once: agents/.venv from hashed pins (requirements.txt, requirements-dev.txt)
npm run test:agents    # pytest, with a throwaway PostgreSQL (and Neo4j for the graph tests) in Docker
```

Rules this code keeps (CLAUDE.md, AGENTS.md):
- No token, no start; every `/v1` route checks it in constant time.
- A tenant is checked against `platform.tenants` (ACTIVE, READY) before any tenant query (`tenants.py`).
- Credentials arrive with the request that needs them and live in a `RunSecrets` for that request only: never in
  `os.environ`, logs (`logs.py` redacts them), events or responses.
- Outbound HTTP goes to fixed hosts only, with no redirects, a timeout and a size cap (`outbound.py`).
- Dependencies change only by editing `requirements.in` and recompiling with
  `pip-compile --generate-hashes --strip-extras --allow-unsafe`.
