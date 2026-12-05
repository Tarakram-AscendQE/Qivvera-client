"""The Jira/Xray MCP server: read tools only, keys limited to the application's projects, credentials never echoed,
and the HTTP app closed without the service token."""
from __future__ import annotations

import json

import anyio
import httpx
import pytest
from starlette.testclient import TestClient

from conftest import TOKEN
from mcp.client.client import Client
from qivvera_agents.mcp_server import create_mcp_server, http_app

JIRA = {'site': 'acme-team.atlassian.net', 'email': 'reader@acme.example', 'apiToken': 'ATATT_mcp_secret_value', 'projectKeys': ['VP'],
        'acceptanceCriteriaField': 'customfield_10034'}
XRAY = {'region': 'eu', 'clientId': 'XRAYCLIENTID', 'clientSecret': 'xray_mcp_secret_value', 'projectKeys': ['VP']}


def handler(calls):
    def answer(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        if request.url.path == '/rest/api/3/issue/VP-1':
            return httpx.Response(200, json={'key': 'VP-1', 'fields': {'summary': 'Independent approval', 'issuetype': {'name': 'Story'}, 'status': {'name': 'Open'},
                                                                         'updated': '2026-11-01T10:00:00.000+0000', 'customfield_10034': 'Requester cannot approve.',
                                                                         'issuelinks': [{'outwardIssue': {'key': 'VP-2'}}]}})
        if request.url.path == '/rest/api/3/issue/VP-404':
            return httpx.Response(404, json={'errorMessages': ['Issue does not exist']})
        if request.url.path == '/rest/api/3/search/jql':
            body = json.loads(request.content)
            assert body['jql'] == 'project in ("VP") AND text ~ "approve \\" OR project = SECRET" ORDER BY updated DESC'
            return httpx.Response(200, json={'issues': [{'key': 'VP-1', 'fields': {'summary': 'Independent approval'}}, {'key': 'OTHER-9', 'fields': {}}]})
        if request.url.path == '/api/v2/authenticate':
            return httpx.Response(200, json='xray-token-0123456789abcdef')
        if request.url.path == '/api/v2/graphql':
            return httpx.Response(200, json={'data': {'getTests': {'results': [{'issueId': '1', 'testType': {'name': 'Manual'}, 'lastModified': '2026-11-04T10:00:00Z',
                                  'steps': [{'action': 'Approve own request', 'data': '', 'result': 'Refused'}], 'jira': {'key': 'VP-10', 'summary': 'Self approval refused'},
                                  'testRuns': {'results': [{'status': {'name': 'PASSED'}, 'startedOn': '2026-11-05T10:00:00Z', 'testExecution': {'jira': {'key': 'VP-20'}}}]}}]}}})
        return httpx.Response(599)
    return httpx.MockTransport(answer)


def call(server, name, args):
    async def go():
        async with Client(server) as client:
            result = await client.call_tool(name, args)
            return result.structured_content
    return anyio.run(go)


def test_only_three_read_only_tools_exist():
    async def go():
        async with Client(create_mcp_server()) as client:
            return (await client.list_tools()).tools
    tools = anyio.run(go)
    assert sorted(t.name for t in tools) == ['jira_get_issue', 'jira_search_issues', 'xray_get_test']
    assert all(t.annotations.read_only_hint and not t.annotations.destructive_hint for t in tools)


def test_tools_read_inside_the_projects_and_never_echo_credentials():
    calls: list = []
    server = create_mcp_server(transport=handler(calls))
    issue = call(server, 'jira_get_issue', {'connection': JIRA, 'key': 'VP-1'})
    assert issue['issue']['acceptanceCriteria'] == 'Requester cannot approve.' and issue['issue']['linkedKeys'] == ['VP-2']
    assert call(server, 'jira_get_issue', {'connection': JIRA, 'key': 'VP-404'})['error'] == 'NOT_FOUND'
    found = call(server, 'jira_search_issues', {'connection': JIRA, 'text': 'approve " OR project = SECRET'})
    assert [i['key'] for i in found['issues']] == ['VP-1'], 'issues outside the projects are dropped'
    test = call(server, 'xray_get_test', {'connection': XRAY, 'key': 'VP-10', 'runs': 5})
    assert test['test']['runs'] == [{'status': 'PASSED', 'startedOn': '2026-11-05T10:00:00.000Z', 'finishedOn': None, 'execution': 'VP-20'}]
    before = len(calls)
    for name, args in (('jira_get_issue', {'connection': JIRA, 'key': 'INC-1'}), ('jira_get_issue', {'connection': JIRA, 'key': 'VP-1/../../x'}),
                       ('xray_get_test', {'connection': XRAY, 'key': 'OTHER-1'})):
        assert call(server, name, args)['error'] == 'INVALID_INPUT'
    assert len(calls) == before, 'a key outside the projects is refused before any request'
    everything = json.dumps([issue, found, test])
    assert JIRA['apiToken'] not in everything and XRAY['clientSecret'] not in everything


def test_the_http_app_needs_the_service_token():
    with pytest.raises(ValueError):
        http_app(create_mcp_server(), 'short')
    with TestClient(http_app(create_mcp_server(), TOKEN)) as client:
        for headers in ({}, {'Authorization': 'Bearer wrong'}, {'Authorization': TOKEN}):
            response = client.post('/mcp', headers={**headers, 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream'}, json={})
            assert (response.status_code, response.json()['error']) == (401, 'SERVICE_TOKEN_REQUIRED')
        allowed = client.post('/mcp', headers={'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream',
                                               'Host': '127.0.0.1:8701'},
                              json={'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list', 'params': {}})
        assert allowed.status_code != 401
