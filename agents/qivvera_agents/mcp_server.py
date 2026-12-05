"""Qivvera's Jira/Xray MCP server (P-22): read tools only. Unlike myDiya's jira_xray_mcp it has no create-issue,
comment or any other write tool.

Every tool takes the application's `connection` (site, email, API token, project keys; Xray region, client id and
secret). The agents service adds it to each call; the model sees only the wrapping tool and never the credentials.
Every key is checked against the application's own Jira projects before anything is read, and every call goes to a
fixed host (outbound.py).

Run on its own: `python -m qivvera_agents.mcp_server` (service token required, like the agents service). The HTTP app
refuses any request without the token before the MCP layer sees it.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import sys
from typing import Any

from mcp.server.mcpserver import MCPServer
from mcp_types import ToolAnnotations
from pydantic import BaseModel, Field
from starlette.responses import JSONResponse

from .config import MIN_TOKEN_LENGTH
from .outbound import UpstreamError
from .sources import JiraConfig, JiraSource, XraySource

READ_ONLY = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=True)


class JiraConnection(BaseModel):
    site: str = Field(max_length=100)
    email: str = Field(max_length=254)
    apiToken: str = Field(min_length=1, max_length=500, repr=False)
    projectKeys: list[str] = Field(min_length=1, max_length=10)
    storyTypes: list[str] = ['Story']
    bugTypes: list[str] = ['Bug']
    incidentTypes: list[str] = ['Incident']
    acceptanceCriteriaField: str | None = None


class XrayConnection(BaseModel):
    region: str = Field(max_length=10)
    clientId: str = Field(max_length=200, repr=False)
    clientSecret: str = Field(min_length=1, max_length=500, repr=False)
    projectKeys: list[str] = Field(min_length=1, max_length=10)


def _jira(connection: JiraConnection, transport) -> JiraSource:
    config = JiraConfig(connection.site, connection.email, connection.projectKeys, connection.storyTypes, connection.bugTypes,
                        connection.incidentTypes, connection.acceptanceCriteriaField)
    return JiraSource(config, connection.apiToken, transport=transport)


def _safely(work) -> dict[str, Any]:
    """Errors come back as data with a code and words, never as a stack trace or a request echo."""
    try:
        return work()
    except UpstreamError as error:
        return {'error': error.code, 'message': str(error)}
    except ValueError as error:
        return {'error': 'INVALID_INPUT', 'message': str(error)[:300]}


def create_mcp_server(*, transport=None) -> MCPServer:
    """`transport` replaces the network in tests only."""
    server = MCPServer('qivvera-jira-xray', instructions='Read-only Jira and Xray Cloud tools for one application\'s projects.')

    @server.tool(annotations=READ_ONLY, description='Read one Jira issue of the application\'s projects: type, status, summary, '
                                                    'description, acceptance criteria, components and linked issues.')
    def jira_get_issue(connection: JiraConnection, key: str) -> dict[str, Any]:
        def work():
            source = _jira(connection, transport)
            try:
                issue = source.get_issue(key)
            finally:
                source.close()
            return {'issue': issue} if issue else {'error': 'NOT_FOUND', 'message': f'{key} was not found.'}
        return _safely(work)

    @server.tool(annotations=READ_ONLY, description='Search the application\'s Jira projects for issues whose text matches (plain words, not JQL).')
    def jira_search_issues(connection: JiraConnection, text: str, limit: int = 20) -> dict[str, Any]:
        def work():
            source = _jira(connection, transport)
            try:
                return {'issues': source.search(text, limit)}
            finally:
                source.close()
        return _safely(work)

    @server.tool(annotations=READ_ONLY, description='Read one Xray test of the application\'s projects with its steps; set runs (1-20) to add its latest runs.')
    def xray_get_test(connection: XrayConnection, key: str, runs: int = 0) -> dict[str, Any]:
        def work():
            source = XraySource(connection.region, connection.clientId, connection.clientSecret, transport=transport)
            try:
                test = source.get_test(key, connection.projectKeys, runs=runs)
            finally:
                source.close()
            return {'test': test} if test else {'error': 'NOT_FOUND', 'message': f'{key} is not an Xray test.'}
        return _safely(work)

    return server


def http_app(server: MCPServer, token: str, *, allowed_hosts: list[str] | None = None):
    """The streamable-HTTP app behind a service-token check (constant time; fails closed)."""
    if len(token) < MIN_TOKEN_LENGTH:
        raise ValueError('A service token of at least 32 characters is required.')
    from mcp.server.transport_security import TransportSecuritySettings
    security = TransportSecuritySettings(enable_dns_rebinding_protection=True, allowed_hosts=allowed_hosts or ['127.0.0.1:*', 'localhost:*'],
                                         allowed_origins=[])
    inner = server.streamable_http_app(stateless_http=True, json_response=True, transport_security=security)
    expected = hashlib.sha256(token.encode()).digest()

    async def app(scope, receive, send):
        if scope['type'] == 'http':
            headers = dict(scope.get('headers') or [])
            supplied = headers.get(b'authorization', b'')
            supplied = supplied[7:] if supplied.startswith(b'Bearer ') else b''
            if not supplied or not hmac.compare_digest(hashlib.sha256(supplied).digest(), expected):
                await JSONResponse({'error': 'SERVICE_TOKEN_REQUIRED', 'message': 'A valid service token is required.'}, status_code=401)(scope, receive, send)
                return
        await inner(scope, receive, send)
    return app


def main() -> int:
    import uvicorn
    token = os.environ.get('QIVVERA_AGENTS_SERVICE_TOKEN', '')
    if len(token) < MIN_TOKEN_LENGTH:
        print('The MCP server cannot start. Set: QIVVERA_AGENTS_SERVICE_TOKEN (at least 32 characters)', file=sys.stderr)
        return 2
    hosts = [h for h in os.environ.get('QIVVERA_MCP_ALLOWED_HOSTS', '').split(',') if h] or None
    uvicorn.run(http_app(create_mcp_server(), token, allowed_hosts=hosts), host=os.environ.get('QIVVERA_MCP_HOST', '127.0.0.1'),
                port=int(os.environ.get('QIVVERA_MCP_PORT', '8701')), access_log=False, server_header=False, proxy_headers=False)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
