"""Settings of the agents service, read once from the environment at start.

Fails closed: a missing or short service token, or a missing backend address, stops the service from starting.
Errors name the missing variables, never their values. Nothing here writes to os.environ.

The agents service has no database (P-32): every PostgreSQL read and write goes through the backend's internal routes
at QIVVERA_BACKEND_URL. A leftover QIVVERA_AGENTS_DATABASE_URL also stops the start, so no database login lingers in
this service's environment.

Real embedding calls send Jira, Xray and API-doc text to OpenAI. Whether customer data may go to external AI is
still open (Q7), so they are off unless QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED is exactly "true"; the OpenAI key is
read only then.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Mapping

MIN_TOKEN_LENGTH = 32
# LangChain/LangSmith would send prompts and tool results to LangSmith, a destination nobody configured.
TRACING_VARIABLES = ('LANGSMITH_TRACING', 'LANGCHAIN_TRACING_V2', 'LANGCHAIN_TRACING', 'LANGSMITH_API_KEY', 'LANGCHAIN_API_KEY',
                     'LANGSMITH_ENDPOINT', 'LANGCHAIN_ENDPOINT', 'LANGSMITH_PROJECT', 'LANGCHAIN_PROJECT')


class ConfigError(RuntimeError):
    """The service cannot start with this configuration."""


@dataclass(frozen=True)
class Settings:
    service_token: str = field(repr=False)
    workdir: Path
    backend_url: str                         # the backend's internal routes: every PostgreSQL read and write (P-32)
    embedding_model: str = 'text-embedding-3-small'
    embeddings_enabled: bool = False
    embeddings_provider: str = 'openai'
    embeddings_api_key: str | None = field(default=None, repr=False)
    agents_enabled: bool = False             # real model calls (OpenRouter); off until Q7 is answered
    speculation_enabled: bool = True         # the Speculator and its Critic (spec Q9: on, because a failure is isolated and visible)

    def secret_values(self) -> tuple[str, ...]:
        """Values that must never appear in a log line or a response."""
        return tuple(v for v in (self.service_token, self.embeddings_api_key) if v)


def load_settings(env: Mapping[str, str]) -> Settings:
    missing = []
    token = env.get('QIVVERA_AGENTS_SERVICE_TOKEN', '')
    if len(token) < MIN_TOKEN_LENGTH:
        missing.append(f'QIVVERA_AGENTS_SERVICE_TOKEN (at least {MIN_TOKEN_LENGTH} characters)')
    if env.get('QIVVERA_AGENTS_DATABASE_URL'):
        missing.append('nothing for QIVVERA_AGENTS_DATABASE_URL (the agents service has no database login any more: P-32; unset it)')
    workdir = Path(env.get('QIVVERA_AGENTS_WORKDIR', '/tmp/qivvera-agents'))
    if not workdir.is_absolute():
        missing.append('QIVVERA_AGENTS_WORKDIR (an absolute path)')
    embeddings_enabled = env.get('QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED') == 'true'
    provider = env.get('QIVVERA_EMBEDDINGS_PROVIDER', 'openai')
    if provider not in ('openai', 'openrouter'):
        missing.append('QIVVERA_EMBEDDINGS_PROVIDER (openai or openrouter)')
    key_name = 'OPENROUTER_API_KEY' if provider == 'openrouter' else 'OPENAI_API_KEY'
    embeddings_api_key = env.get(key_name) if embeddings_enabled else None
    if embeddings_enabled and not embeddings_api_key:
        missing.append(f'{key_name} (required when QIVVERA_EXTERNAL_EMBEDDINGS_ENABLED=true and the provider is {provider})')
    model = env.get('QIVVERA_EMBEDDING_MODEL', 'text-embedding-3-small')
    if model != 'text-embedding-3-small':
        missing.append('QIVVERA_EMBEDDING_MODEL (only text-embedding-3-small, 1536 dimensions, is supported)')
    speculation = env.get('QIVVERA_SPECULATION_ENABLED', 'true')
    if speculation not in ('true', 'false'):
        missing.append('QIVVERA_SPECULATION_ENABLED (true or false; on when not set)')
    tracing = [name for name in TRACING_VARIABLES if env.get(name)]
    if tracing:
        missing.append('nothing for ' + ', '.join(tracing) + ' (tracing would send prompts and tool results to LangSmith; unset them)')
    backend_url = env.get('QIVVERA_BACKEND_URL', '')
    if not re.fullmatch(r'https?://[A-Za-z0-9.-]+(?::[0-9]{1,5})?', backend_url):
        missing.append('QIVVERA_BACKEND_URL (the backend, http(s)://host[:port], no path)')
    if missing:
        raise ConfigError('The agents service cannot start. Set: ' + '; '.join(missing))
    return Settings(service_token=token, workdir=workdir, backend_url=backend_url, embedding_model=model,
                    embeddings_enabled=embeddings_enabled, embeddings_provider=provider, embeddings_api_key=embeddings_api_key,
                    agents_enabled=env.get('QIVVERA_EXTERNAL_AI_ENABLED') == 'true', speculation_enabled=speculation == 'true')
