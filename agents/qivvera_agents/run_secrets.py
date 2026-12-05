"""Credentials for one run, held in request scope only.

The backend decrypts an application's credentials and sends them with the one request that needs them. They live
in a RunSecrets object for that request: never in os.environ, a log line, an event, a checkpoint or a response.
repr() and str() never show a value, so an accidental log of the object leaks nothing.
"""
from __future__ import annotations

from types import MappingProxyType
from typing import Mapping


class RunSecrets:
    __slots__ = ('_values',)

    def __init__(self, values: Mapping[str, str]):
        clean = {}
        for name, value in values.items():
            if not isinstance(name, str) or not isinstance(value, str) or not value:
                raise ValueError('Each credential is a non-empty string.')
            clean[name] = value
        object.__setattr__(self, '_values', MappingProxyType(clean))

    def __setattr__(self, name, value):
        raise AttributeError('RunSecrets is read-only.')

    def get(self, name: str) -> str:
        if name not in self._values:
            raise KeyError(f'Credential {name!r} was not sent for this run.')
        return self._values[name]

    def has(self, name: str) -> bool:
        return name in self._values

    def values(self) -> tuple[str, ...]:
        """For redaction only."""
        return tuple(self._values.values())

    def __repr__(self) -> str:
        return f'RunSecrets(<{len(self._values)} redacted>)'

    __str__ = __repr__
