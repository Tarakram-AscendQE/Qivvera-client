"""The agents service's only way to PostgreSQL data (P-32): the Qivvera backend's internal routes.

- One fixed address (QIVVERA_BACKEND_URL: http(s)://host[:port], no path, checked in config.py), the service token,
  and the tenant in every body, added last so a body can never name another one. The backend compares it with the
  tenant it serves and refuses a mismatch before any query.
- Redirects are refused, never followed; proxy variables and .netrc are ignored (trust_env=False); every call has a
  timeout and every answer a size cap.
- Errors carry the backend's own code (EVALUATION_FINAL, TENANT_MISMATCH, ...) and a short message: never the token,
  a request body or an answer body. BackendError is an UpstreamError, so a step treats it like any other upstream
  failure (recorded with its code, then retried).

Thread-safe: the parallel lenses of one run share one client.
"""
from __future__ import annotations

import json
import re
from typing import Any

import httpx

from .outbound import UpstreamError

PATH = re.compile(r'/internal(?:/[A-Za-z0-9_-]+)+')
CODE = re.compile(r'[A-Z][A-Z0-9_]{1,60}')
MAX_BYTES = 8 * 1024 * 1024
ROUTES_MISSING = ('ORIGIN_REJECTED', 'NOT_FOUND')


class BackendError(UpstreamError):
    """The backend refused the call or could not answer it. `code` is the backend's error code."""


class BackendClient:
    def __init__(self, base_url: str, token: str, tenant: str, *, timeout: float = 30.0, max_bytes: int = MAX_BYTES,
                 transport: httpx.BaseTransport | None = None):
        self.tenant, self.max_bytes = tenant, max_bytes
        self._client = httpx.Client(base_url=base_url, headers={'Authorization': f'Bearer {token}'}, timeout=timeout,
                                    follow_redirects=False, trust_env=False, transport=transport)

    def close(self) -> None:
        self._client.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def post(self, path: str, body: dict | None = None) -> Any:
        """Sends `body` plus this client's tenant to an internal route; the answer's JSON, or BackendError."""
        if not PATH.fullmatch(path):
            raise ValueError('Not an internal backend path.')
        try:
            with self._client.stream('POST', path, json={**(body or {}), 'tenant': self.tenant}) as response:
                status = response.status_code
                if 300 <= status < 400:
                    raise BackendError('BACKEND_REDIRECT_REFUSED', 'The backend answered with a redirect, which is never followed.', status)
                data = bytearray()
                for chunk in response.iter_bytes():
                    data += chunk
                    if len(data) > self.max_bytes:
                        raise BackendError('BACKEND_RESPONSE_TOO_LARGE', f'The backend sent more than {self.max_bytes} bytes.', status)
        except httpx.TimeoutException as error:
            raise BackendError('BACKEND_TIMEOUT', 'The backend did not answer in time.') from error
        except httpx.HTTPError as error:
            raise BackendError('BACKEND_UNREACHABLE', 'The backend could not be reached.') from error
        try:
            answer = json.loads(data) if data else None
        except ValueError:
            raise BackendError('BACKEND_INVALID_RESPONSE', f'The backend answered {status} with unreadable JSON.', status) from None
        if status >= 400:
            known = isinstance(answer, dict)
            code = answer.get('error') if known and isinstance(answer.get('error'), str) and CODE.fullmatch(answer['error']) else f'BACKEND_HTTP_{status}'
            if code in ROUTES_MISSING:
                # The internal routes exist only when the backend has an agents service configured; otherwise the call falls
                # through to the browser routes (403 ORIGIN_REJECTED, 404 NOT_FOUND). Say so, not the browser's words.
                raise BackendError('BACKEND_ROUTES_MISSING', 'The backend does not serve the agents service\'s routes: set QIVVERA_AGENTS_URL and '
                                   'QIVVERA_AGENTS_SERVICE_TOKEN for it (the same token as here), run a version with P-32, and restart it.', status)
            message = answer.get('message') if known and isinstance(answer.get('message'), str) else f'The backend answered {status}.'
            raise BackendError(code, message[:300], status)
        return answer
