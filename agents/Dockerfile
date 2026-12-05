# Qivvera agents service (spec/obligation-workflow/ARCHITECTURE.md §1). Internal only: publish its port on
# 127.0.0.1, never on a public interface. Dependencies are installed from hashed pins only.
FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /srv
COPY requirements.txt .
RUN pip install --require-hashes --no-deps -r requirements.txt
COPY qivvera_agents ./qivvera_agents
RUN useradd --system --uid 10001 --home-dir /nonexistent --shell /usr/sbin/nologin agents \
 && mkdir -p /work && chown agents /work
USER agents
ENV QIVVERA_AGENTS_HOST=0.0.0.0 QIVVERA_AGENTS_PORT=8700 QIVVERA_AGENTS_WORKDIR=/work
EXPOSE 8700
CMD ["python", "-m", "qivvera_agents"]
