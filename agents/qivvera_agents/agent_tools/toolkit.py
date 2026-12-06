"""The tools each agent may use (spec §3), built for one evaluation and one step attempt.

Agents only ever see these wrappers. Credentials, the tenant, the application and the evaluation are bound by code:
nothing the model writes can choose them. Every result passes through ToolGuard (allowlist, cap, ledger).
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Callable

import anyio
from langchain_core.tools import StructuredTool, ToolException
from neo4j import Driver

from ..embeddings import Embedder
from ..github import GitHubReader
from ..graph_query import GraphQueryError, query_graph
from .guard import EvidenceSpec, args_ref
from .query_db import QueryRefused, Reader

# Deep agents' built-in read tools over the read-only checkout (P-23) and their evidence kinds.
FILE_TOOLS = ('ls', 'read_file', 'glob', 'grep')


@dataclass
class RunContext:
    """What one evaluation's tools are bound to. Built by the runner; never from model output."""
    tenant: str
    application_id: str
    evaluation_id: str
    head_sha: str
    pull_number: int
    base_graph: str
    overlay_graph: str
    github: GitHubReader | None = None
    reader: Reader | None = None
    graph: Driver | None = None
    graph_database: str = 'neo4j'
    embedder: Embedder | None = None
    jira_xray: Any = None                        # an MCP server (in process) or None
    jira_connection: dict | None = None          # with the API token: added by code to each MCP call
    xray_connection: dict | None = None
    versions: dict = field(default_factory=dict)  # index versions per source, for evidence source_version


def _json(value) -> str:
    return json.dumps(value, ensure_ascii=False, default=str)


def _mcp(ctx: RunContext, tool: str, args: dict) -> dict:
    from mcp.client.client import Client

    async def go():
        async with Client(ctx.jira_xray) as client:
            result = await client.call_tool(tool, args)
            return result.structured_content or {}
    return anyio.run(go)


def build_tools(ctx: RunContext, names: tuple[str, ...]) -> tuple[list[StructuredTool], dict[str, EvidenceSpec | None]]:
    """(tools to give the agent, allowlist with evidence specs for ToolGuard). Built-in file tools come from deep
    agents itself; they are allowlisted here so ToolGuard lets them through and labels their results."""
    head = ctx.head_sha
    specs: dict[str, EvidenceSpec | None] = {'write_todos': None}
    tools: list[StructuredTool] = []

    def add(name: str, fn: Callable, description: str, spec: EvidenceSpec):
        # Errors go back to the agent as an error result (it may correct its query), never as a crash.
        tools.append(StructuredTool.from_function(fn, name=name, description=description, handle_tool_error=True))
        specs[name] = spec

    if any(n in names for n in FILE_TOOLS):
        for n in FILE_TOOLS:
            specs[n] = EvidenceSpec('CODE_FILE' if n == 'read_file' else 'CODE_SEARCH', args_ref(n), head,
                                    title=(lambda a, n=n: f"{n} {a.get('file_path') or a.get('path') or a.get('pattern') or ''}".strip()))

    if 'get_pr_diff' in names:
        def get_pr_diff() -> str:
            """The pull request's changed files with their diffs (patches), at the evaluated head commit."""
            return _json({'headSha': head, 'files': ctx.github.pull_files(ctx.pull_number)})
        add('get_pr_diff', get_pr_diff, get_pr_diff.__doc__, EvidenceSpec('PR_DIFF', lambda a: f'pull/{ctx.pull_number}', head, lambda a: f'Diff of pull request #{ctx.pull_number}'))

    if 'query_db' in names:
        def query_db(sql: str, search_text: str | None = None) -> str:
            """Run ONE read-only SELECT over this application's collections: rag_jira_stories, rag_jira_bugs,
            rag_jira_incidents, rag_xray_tests, rag_api_endpoints. With search_text, $1 is its embedding: write
            ORDER BY embedding <=> $1 LIMIT n. At most 200 rows; the embedding column is never returned."""
            try:
                return _json(ctx.reader.query(sql, search_text, ctx.embedder))
            except QueryRefused as error:
                raise ToolException(f'{error.code}: {error}') from error
        add('query_db', query_db, query_db.__doc__,
            EvidenceSpec('RAG_RESULT', args_ref('query_db'), ctx.versions.get('rag', 'current'), lambda a: f"SQL: {str(a.get('sql', ''))[:120]}"))

    if 'query_graph' in names:
        def query_graph_tool(cypher: str) -> str:
            """Run ONE read-only Cypher query on the code and policy graphs. Code nodes have graph = the base graph id
            or the overlay graph id given in your instructions (the overlay holds the files this pull request
            changed); policy nodes have graph = 'policies'. At most 200 records."""
            try:
                return _json(query_graph(ctx.graph, cypher, application_id=ctx.application_id, database=ctx.graph_database))
            except GraphQueryError as error:
                raise ToolException(f'{error.code}: {error}') from error
        add('query_graph', query_graph_tool, query_graph_tool.__doc__,
            EvidenceSpec('GRAPH_RESULT', args_ref('query_graph'), ctx.versions.get('graph', head), lambda a: f"Cypher: {str(a.get('cypher', ''))[:120]}"))

    if 'get_jira_issue' in names:
        def get_jira_issue(key: str) -> str:
            """Read one Jira issue of this application's projects (summary, description, acceptance criteria, links)."""
            return _json(_mcp(ctx, 'jira_get_issue', {'connection': ctx.jira_connection, 'key': key}))
        add('get_jira_issue', get_jira_issue, get_jira_issue.__doc__, EvidenceSpec('JIRA_ISSUE', lambda a: str(a.get('key', ''))[:100], 'live', lambda a: str(a.get('key', ''))))

    if 'search_jira' in names:
        def search_jira(text: str) -> str:
            """Search this application's Jira projects for issues matching plain words (not JQL)."""
            return _json(_mcp(ctx, 'jira_search_issues', {'connection': ctx.jira_connection, 'text': text, 'limit': 20}))
        add('search_jira', search_jira, search_jira.__doc__, EvidenceSpec('JIRA_SEARCH', args_ref('search_jira'), 'live', lambda a: f"Jira search: {str(a.get('text', ''))[:100]}"))

    if 'get_xray_test' in names:
        def get_xray_test(key: str) -> str:
            """Read one Xray test of this application's projects with its steps and its latest runs."""
            return _json(_mcp(ctx, 'xray_get_test', {'connection': ctx.xray_connection, 'key': key, 'runs': 5}))
        add('get_xray_test', get_xray_test, get_xray_test.__doc__, EvidenceSpec('XRAY_TEST', lambda a: str(a.get('key', ''))[:100], 'live', lambda a: str(a.get('key', ''))))

    return tools, specs
