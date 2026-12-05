"""Settings of the agents service, read once from the environment at start.

Fails closed: a missing or short service token, or a missing database URL, stops the service from starting.
Errors name the missing variables, never their values. Nothing here writes to os.environ.

Real embedding calls send Jira, Xray and API-doc text to OpenAI. Whether customer data may go to external AI is
still open (Q7), so they are off unless QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED is exactly "true"; the OpenAI key is
read only then.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Mapping

MIN_TOKEN_LENGTH = 32


class ConfigError(RuntimeError):
    """The service cannot start with this configuration."""


@dataclass(frozen=True)
class Settings:
    service_token: str = field(repr=False)
    database_url: str = field(repr=False)
    workdir: Path
    embedding_model: str = 'text-embedding-3-small'
    embeddings_enabled: bool = False
    openai_api_key: str | None = field(default=None, repr=False)

    def secret_values(self) -> tuple[str, ...]:
        """Values that must never appear in a log line or a response."""
        return tuple(v for v in (self.service_token, self.database_url, self.openai_api_key) if v)


def load_settings(env: Mapping[str, str]) -> Settings:
    missing = []
    token = env.get('QIVVERA_AGENTS_SERVICE_TOKEN', '')
    if len(token) < MIN_TOKEN_LENGTH:
        missing.append(f'QIVVERA_AGENTS_SERVICE_TOKEN (at least {MIN_TOKEN_LENGTH} characters)')
    database_url = env.get('QIVVERA_AGENTS_DATABASE_URL', '')
    if not database_url.startswith(('postgresql://', 'postgres://')):
        missing.append('QIVVERA_AGENTS_DATABASE_URL (a postgresql:// URL for the agents login)')
    workdir = Path(env.get('QIVVERA_AGENTS_WORKDIR', '/tmp/qivvera-agents'))
    if not workdir.is_absolute():
        missing.append('QIVVERA_AGENTS_WORKDIR (an absolute path)')
    embeddings_enabled = env.get('QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED') == 'true'
    openai_api_key = env.get('OPENAI_API_KEY') if embeddings_enabled else None
    if embeddings_enabled and not openai_api_key:
        missing.append('OPENAI_API_KEY (required when QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED=true)')
    model = env.get('QIVVERA_EMBEDDING_MODEL', 'text-embedding-3-small')
    if model != 'text-embedding-3-small':
        missing.append('QIVVERA_EMBEDDING_MODEL (only text-embedding-3-small, 1536 dimensions, is supported)')
    if missing:
        raise ConfigError('The agents service cannot start. Set: ' + '; '.join(missing))
    return Settings(service_token=token, database_url=database_url, workdir=workdir, embedding_model=model,
                    embeddings_enabled=embeddings_enabled, openai_api_key=openai_api_key)
