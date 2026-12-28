"""Structured logs that carry tenant, application and evaluation ids, and never a secret or source text.

Every record passes through a filter that replaces each known secret value with [redacted]. Callers log ids and
codes, not payloads; the filter is the safety net for the mistake.
"""
from __future__ import annotations

import json
import logging
import threading
from typing import Iterable

REDACTED = '[redacted]'
_lock = threading.Lock()


def redact(text: str, secrets: Iterable[str]) -> str:
    # Longest first, so a secret that contains another is replaced whole.
    for value in sorted({s for s in secrets if s}, key=len, reverse=True):
        text = text.replace(value, REDACTED)
    return text


class SecretFilter(logging.Filter):
    """Redacts registered secret values from every record. Run secrets are added for a run and removed after."""

    def __init__(self, secrets: Iterable[str] = ()):
        super().__init__()
        self._secrets: dict[int, tuple[str, ...]] = {0: tuple(secrets)}

    def add(self, key: int, secrets: Iterable[str]) -> None:
        with _lock:
            self._secrets[key] = tuple(s for s in secrets if s)

    def remove(self, key: int) -> None:
        with _lock:
            self._secrets.pop(key, None)

    def filter(self, record: logging.LogRecord) -> bool:
        with _lock:
            secrets = [s for group in self._secrets.values() for s in group]
        record.msg = redact(record.getMessage(), secrets)
        record.args = ()
        for name in ('tenant', 'applicationId', 'evaluationId', 'roundId', 'checkId', 'proposalId', 'code'):
            if isinstance(getattr(record, name, None), str):
                setattr(record, name, redact(getattr(record, name), secrets))
        return True


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        entry = {'level': record.levelname.lower(), 'message': record.getMessage(), 'logger': record.name}
        for name in ('tenant', 'applicationId', 'evaluationId', 'roundId', 'checkId', 'proposalId', 'code'):
            if getattr(record, name, None) is not None:
                entry[name] = getattr(record, name)
        return json.dumps(entry, ensure_ascii=False)


def configure(secrets: Iterable[str]) -> SecretFilter:
    """Sets up the 'qivvera_agents' logger with JSON lines on stderr and the secret filter."""
    log = logging.getLogger('qivvera_agents')
    secret_filter = SecretFilter(secrets)
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter())
    handler.addFilter(secret_filter)
    log.handlers[:] = [handler]
    log.setLevel(logging.INFO)
    log.propagate = False
    return secret_filter
