"""Outbound HTTP to fixed hosts only, as the backend's fixedHostRequester does.

- The host is one of a fixed list (GitHub, a Jira Cloud site, Xray Cloud, OpenRouter, OpenAI), always HTTPS.
- Redirects are refused, never followed. Proxy variables and .netrc are ignored (trust_env=False).
- Every call has a timeout, and a response larger than the cap is refused while it is read.
- Paths are checked: no scheme, no '..', no backslash or control character; query values go separately.
Errors carry a code and a message in words, never the request headers.
"""
from __future__ import annotations

import json
import re
from typing import Any, Mapping

import httpx

JIRA_SITE = re.compile(r'^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$')
FIXED_HOSTS = frozenset({
    'api.github.com', 'openrouter.ai', 'api.openai.com',
    'xray.cloud.getxray.app', 'us.xray.cloud.getxray.app', 'eu.xray.cloud.getxray.app', 'au.xray.cloud.getxray.app',
})
SAFE_PATH = re.compile(r'^/[A-Za-z0-9._~!$&\'()*+,;=:@%/-]*$')
DEFAULT_MAX_BYTES = 1_048_576


class UpstreamError(Exception):
    def __init__(self, code: str, message: str, status: int | None = None):
        super().__init__(message)
        self.code, self.status = code, status


def allowed_host(host: str) -> bool:
    return host in FIXED_HOSTS or bool(JIRA_SITE.fullmatch(host))


def checked_path(path: str) -> str:
    if not SAFE_PATH.fullmatch(path) or path.startswith('//') or any(part == '..' for part in path.split('/')):
        raise ValueError('Refused an unsafe request path.')
    return path


class FixedHostClient:
    def __init__(self, host: str, *, service: str, headers: Mapping[str, str] | None = None, timeout: float = 15.0,
                 max_bytes: int = DEFAULT_MAX_BYTES, transport: httpx.BaseTransport | None = None):
        if not allowed_host(host):
            raise ValueError(f'{service}: {host!r} is not an allowed host.')
        self.host, self.service, self.max_bytes = host, service, max_bytes
        self._client = httpx.Client(base_url=f'https://{host}', headers=dict(headers or {}), timeout=timeout,
                                    follow_redirects=False, trust_env=False, transport=transport)

    def close(self) -> None:
        self._client.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def request(self, method: str, path: str, *, params: Mapping[str, Any] | None = None, json_body: Any = None,
                missing_ok: bool = False, raw: bool = False) -> Any:
        """JSON (or text, or bytes with raw=True); None for a 404 when missing_ok. Raises UpstreamError otherwise."""
        try:
            with self._client.stream(method, checked_path(path), params=params, json=json_body) as response:
                if response.url.host != self.host:
                    raise UpstreamError('UPSTREAM_HOST_CHANGED', f'{self.service} answered from another host.')
                if 300 <= response.status_code < 400:
                    raise UpstreamError('REDIRECT_REFUSED', f'{self.service} answered with a redirect, which is never followed.', response.status_code)
                body = bytearray()
                for chunk in response.iter_bytes():
                    body += chunk
                    if len(body) > self.max_bytes:
                        raise UpstreamError('RESPONSE_TOO_LARGE', f'{self.service} sent more than {self.max_bytes} bytes.')
                status, content_type = response.status_code, response.headers.get('content-type', '')
        except httpx.TimeoutException as error:
            raise UpstreamError('UPSTREAM_TIMEOUT', f'{self.service} did not answer in time.') from error
        except httpx.HTTPError as error:
            raise UpstreamError('UPSTREAM_UNREACHABLE', f'{self.service} could not be reached.') from error
        if status == 404 and missing_ok:
            return None
        if status >= 400:
            raise UpstreamError(f'UPSTREAM_HTTP_{status}', f'{self.service} answered {status}.', status)
        if raw:
            return bytes(body)
        if 'json' in content_type:
            try:
                return json.loads(body)
            except ValueError as error:
                raise UpstreamError('UPSTREAM_INVALID_JSON', f'{self.service} sent unreadable JSON.') from error
        return body.decode('utf-8', errors='replace')
