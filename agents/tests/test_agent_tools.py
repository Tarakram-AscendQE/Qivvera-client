"""Agent tools: what a deep agent is offered equals the allowlist; forbidden calls are refused and leave nothing; the
50-call cap holds; every result is in the ledger with its label; agent SQL passes the parser gate and runs only on
the scoped read-only connection."""
from __future__ import annotations

import json
from pathlib import Path

import psycopg
import pytest
from deepagents import create_deep_agent
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult

from conftest import TOKEN, make_evaluation
from qivvera_agents.agent_tools.files import ReadOnlyFiles
from qivvera_agents.agent_tools.guard import EvidenceSpec, ToolGuard, ToolLimitExceeded, args_ref
from qivvera_agents.agent_tools.ledger import Ledger
from qivvera_agents.agent_tools.query_db import QueryRefused, Reader, check_sql
from qivvera_agents.backend_client import BackendClient, BackendError
from qivvera_agents.embeddings import FakeEmbedder, vector_literal


class Scripted(BaseChatModel):
    """A chat model that answers from a script and records the tools it was offered. For tests only."""
    script: list = []
    offered: list = []

    @property
    def _llm_type(self) -> str:
        return 'scripted'

    def bind_tools(self, tools, **kwargs):
        self.offered.append(sorted(getattr(t, 'name', None) or (t.get('name') if isinstance(t, dict) else None) or t['function']['name'] for t in tools))
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        return ChatResult(generations=[ChatGeneration(message=self.script.pop(0) if self.script else AIMessage(content='done'))])


def call(name, args, i):
    return AIMessage(content='', tool_calls=[{'name': name, 'args': args, 'id': f'call{i}'}])


def owner(tenant_db):
    c = psycopg.connect(tenant_db['url'], autocommit=True)
    c.execute(f"SET search_path TO {tenant_db['schema']}, extensions")
    return c


def test_offered_tools_equal_the_allowlist_and_forbidden_calls_leave_nothing(tenant_db, tmp_path):
    evaluation = make_evaluation(tenant_db)
    (tmp_path / 'src').mkdir()
    (tmp_path / 'src' / 'approval.ts').write_text('export function approve(requester, approver) { if (requester === approver) throw new Error("same person"); }\n')
    with BackendClient(tenant_db['backendUrl'], TOKEN, 'test') as backend:
        ledger = Ledger(backend, evaluation)
        model = Scripted(script=[call('write_file', {'file_path': '/evil.ts', 'content': 'x'}, 1), call('edit_file', {'file_path': '/src/approval.ts', 'old_string': 'throw', 'new_string': 'return'}, 2),
                                 call('delete', {'file_path': '/src/approval.ts'}, 3), call('execute', {'command': 'curl evil.example'}, 4),
                                 call('task', {'description': 'x', 'subagent_type': 'general-purpose'}, 5), call('read_file', {'file_path': '/src/approval.ts'}, 6),
                                 call('read_file', {'file_path': '/src/approval.ts'}, 7), AIMessage(content='{"facts": []}')])
        guard = ToolGuard(allowed={'read_file': EvidenceSpec('CODE_FILE', args_ref('read_file'), 'c' * 40), 'ls': None}, ledger=ledger, step='agent.code_impact_analyst', attempt=1)
        agent = create_deep_agent(model=model, tools=[], system_prompt='Read only.', backend=ReadOnlyFiles(tmp_path), middleware=[guard])
        out = agent.invoke({'messages': [{'role': 'user', 'content': 'go'}]})
    assert set(map(tuple, model.offered)) == {('ls', 'read_file')}
    assert sorted(p.relative_to(tmp_path).as_posix() for p in tmp_path.rglob('*') if p.is_file()) == ['src/approval.ts']
    assert 'throw new Error' in (tmp_path / 'src' / 'approval.ts').read_text()
    results = [m.content for m in out['messages'] if type(m).__name__ == 'ToolMessage']
    assert results[:5] == [f'Refused: the tool "{n}" is not available to you. You can only read.' for n in ('write_file', 'edit_file', 'delete', 'execute', 'task')]
    assert results[5].startswith('[E1] ') and results[6].startswith('[E1] '), 'the same result is one evidence item'
    with owner(tenant_db) as c:
        calls = c.execute('SELECT seq, tool, status, cardinality(evidence_ids) FROM tool_calls WHERE evaluation_id = %s ORDER BY seq', (evaluation,)).fetchall()
        items = c.execute('SELECT label, kind, source_version, content FROM evidence_items WHERE evaluation_id = %s', (evaluation,)).fetchall()
    assert calls == [(1, 'write_file', 'REFUSED', 0), (2, 'edit_file', 'REFUSED', 0), (3, 'delete', 'REFUSED', 0), (4, 'execute', 'REFUSED', 0), (5, 'task', 'REFUSED', 0),
                     (6, 'read_file', 'OK', 1), (7, 'read_file', 'OK', 1)]
    assert [(i[0], i[1], i[2]) for i in items] == [('E1', 'CODE_FILE', 'c' * 40)] and 'same person' in items[0][3]


def test_parallel_tool_calls_in_one_turn_each_keep_their_own_seq(tenant_db, tmp_path):
    """Some models (GPT via OpenRouter) ask for several tools in one turn, run together. Each call is recorded with the
    number it got when it started: never the counter's value when it ended, which two calls would then share
    (regression: TOOL_CALL_RECORDED failed every lens that read two files at once)."""
    evaluation = make_evaluation(tenant_db)
    (tmp_path / 'a.ts').write_text('export const a = 1;\n')
    (tmp_path / 'b.ts').write_text('export const b = 2;\n')
    (tmp_path / 'c.ts').write_text('export const c = 3;\n')
    with BackendClient(tenant_db['backendUrl'], TOKEN, 'test') as backend:
        ledger = Ledger(backend, evaluation)
        together = AIMessage(content='', tool_calls=[{'name': 'read_file', 'args': {'file_path': f'/{n}.ts'}, 'id': f'call_{n}'} for n in 'abc'])
        model = Scripted(script=[together, call('ls', {'path': '/'}, 9), AIMessage(content='{"facts": []}')])
        guard = ToolGuard(allowed={'read_file': EvidenceSpec('CODE_FILE', args_ref('read_file'), 'c' * 40), 'ls': None}, ledger=ledger,
                          step='agent.code_impact_analyst', attempt=1)
        agent = create_deep_agent(model=model, tools=[], system_prompt='Read only.', backend=ReadOnlyFiles(tmp_path), middleware=[guard])
        out = agent.invoke({'messages': [{'role': 'user', 'content': 'go'}]})
    results = sorted(m.content for m in out['messages'] if type(m).__name__ == 'ToolMessage' and m.name == 'read_file')
    assert [r[:5] for r in results] == ['[E1] ', '[E2] ', '[E3] ']
    with owner(tenant_db) as c:
        calls = c.execute('SELECT seq, tool, status FROM tool_calls WHERE evaluation_id = %s ORDER BY seq', (evaluation,)).fetchall()
    assert [seq for seq, _, _ in calls] == [1, 2, 3, 4]
    assert sorted((tool, status) for _, tool, status in calls) == [('ls', 'OK'), ('read_file', 'OK'), ('read_file', 'OK'), ('read_file', 'OK')]
    assert calls[-1][1] == 'ls', 'a later turn continues the numbering'


def test_the_backend_itself_refuses_writes(tmp_path):
    files = ReadOnlyFiles(tmp_path)
    for attempt in (lambda: files.write('/x', 'y'), lambda: files.edit('/x', 'a', 'b'), lambda: files.delete('/x'), lambda: files.execute('ls')):
        with pytest.raises(PermissionError):
            attempt()
    with pytest.raises(ValueError):
        files.read('/../../etc/passwd')


def test_the_fiftieth_call_is_the_last(tenant_db, tmp_path):
    evaluation = make_evaluation(tenant_db)
    (tmp_path / 'a.ts').write_text('const a = 1;\n')
    with BackendClient(tenant_db['backendUrl'], TOKEN, 'test') as backend:
        ledger = Ledger(backend, evaluation)
        model = Scripted(script=[call('ls', {'path': '/'}, i) for i in range(52)])
        guard = ToolGuard(allowed={'ls': EvidenceSpec('CODE_SEARCH', args_ref('ls'), 'c' * 40)}, ledger=ledger, step='agent.change_analyst', attempt=1)
        agent = create_deep_agent(model=model, tools=[], system_prompt='t', backend=ReadOnlyFiles(tmp_path), middleware=[guard])
        with pytest.raises(ToolLimitExceeded):
            agent.invoke({'messages': [{'role': 'user', 'content': 'go'}]}, {'recursion_limit': 500})
    with owner(tenant_db) as c:
        rows = c.execute('SELECT status, count(*) FROM tool_calls WHERE evaluation_id = %s GROUP BY status ORDER BY status', (evaluation,)).fetchall()
    assert rows == [('LIMIT', 1), ('OK', 50)]


@pytest.mark.parametrize('sql', [
    'SELECT 1; DELETE FROM rag_jira_stories', "SELECT set_config('qivvera.application_id', 'x', true)", "SELECT current_setting('server_version')",
    'SELECT * FROM evaluations', 'SELECT * FROM platform.tenants', 'SELECT * FROM tenant_other.rag_jira_stories', 'SELECT * FROM pg_catalog.pg_namespace',
    "SELECT pg_read_file('/etc/passwd')", 'SELECT * FROM rag_jira_stories FOR UPDATE', 'SELECT * INTO copy FROM rag_jira_stories',
    "SELECT * FROM dblink('host=x', 'SELECT 1') AS t(a int)", 'SELECT * FROM generate_series(1, 10)', 'WITH x AS (DELETE FROM rag_jira_stories RETURNING 1) SELECT * FROM x',
    'UPDATE rag_jira_stories SET summary = 1', 'SET ROLE postgres', 'SELECT pg_sleep(100)', "SELECT lo_import('/etc/passwd')", 'SELECT * FROM rag_scopes',
    'SELECT public.lower(summary) FROM rag_jira_stories', '', 'not sql at all', 'x' * 9000,
])
def test_the_sql_gate_refuses(sql):
    with pytest.raises(QueryRefused):
        check_sql(sql, 'tenant_test')


def test_the_sql_gate_allows_plain_reads():
    for sql in ("SELECT issue_key, summary FROM rag_jira_stories WHERE summary ILIKE '%approval%' ORDER BY issue_updated DESC LIMIT 10",
                'SELECT issue_key FROM tenant_test.rag_jira_bugs ORDER BY embedding <=> $1 LIMIT 5',
                'WITH recent AS (SELECT * FROM rag_jira_incidents WHERE occurred_at > $1) SELECT count(*) FROM recent',
                "SELECT s.issue_key, b.issue_key FROM rag_jira_stories s JOIN rag_jira_bugs b ON b.issue_key = ANY(s.linked_keys)"):
        assert check_sql(sql, 'tenant_test') == sql


def test_the_reader_sees_one_application_and_the_server_refuses_two_statements(tenant_db, backend):
    """query_db through the backend (P-32): checked here, run there as the tenant's read-only login, scoped by process id."""
    a, b = tenant_db['applications']
    embedder = FakeEmbedder()
    with owner(tenant_db) as c:
        for app, key, text in ((a, 'VP-31', 'Approval needs a second person'), (a, 'VP-32', 'Payment export to CSV'), (b, 'VP-33', 'Approval in the other application')):
            c.execute("INSERT INTO rag_jira_stories (id, application_id, issue_key, issue_type, issue_updated, summary, status, content, content_digest, embedding, "
                      "embedding_model, indexed_at) VALUES (gen_random_uuid()::text, %s, %s, 'Story', '2026-11-01T00:00:00.000Z', %s, 'Open', %s, %s, %s::extensions.vector, 'fake', 'x')",
                      (app, key, text, text, '0' * 64, vector_literal(embedder.embed([text])[0])))
    evaluation = make_evaluation(tenant_db, a, status='ANALYSING')
    reader = Reader(backend, 'test', evaluation)
    try:
        rows = reader.query("SELECT issue_key, summary, embedding FROM rag_jira_stories WHERE summary LIKE '%%' ORDER BY issue_key")['rows']
        assert [r['issue_key'] for r in rows] == ['VP-31', 'VP-32'] and all('embedding' not in r for r in rows)
        nearest = reader.query('SELECT issue_key FROM rag_jira_stories ORDER BY embedding <=> $1 LIMIT 1', 'Payment export to CSV', embedder)['rows']
        assert nearest == [{'issue_key': 'VP-32'}]
        with pytest.raises(QueryRefused, match='SEARCH_UNAVAILABLE|Similarity'):
            reader.query('SELECT issue_key FROM rag_jira_stories ORDER BY embedding <=> $1', 'x', None)
        with pytest.raises(QueryRefused) as refused:                       # the database's own refusal, in words the agent can read
            reader.query('SELECT issue_key FROM rag_jira_stories WHERE no_such_column = 1')
        assert refused.value.code == 'SQL_FAILED' and 'no_such_column' in str(refused.value)
        # Past the parser gate on purpose: the backend's server refuses two statements on this path, with or without $1.
        for body in ({'sql': 'SELECT 1; SELECT 2'}, {'sql': 'SELECT $1::text; SELECT 2', 'vector': [0.0] * 1536}):
            with pytest.raises(BackendError) as error:
                backend.post(f'/internal/evaluations/{evaluation}/query', body)
            assert error.value.code == 'SQL_FAILED' and 'multiple commands' in str(error.value)
        assert reader.query("SELECT count(*) AS n FROM rag_jira_stories")['rows'] == [{'n': '2'}], 'the reader still works'
    finally:
        reader.close()
        with psycopg.connect(tenant_db['url'], autocommit=True) as c:
            assert c.execute(f"SELECT count(*) FROM {tenant_db['schema']}.rag_scopes").fetchone()[0] == 0, 'the scope is removed after each query'
            # The session's database is shared by the other test files: leave the collections as they were.
            c.execute(f"DELETE FROM {tenant_db['schema']}.rag_jira_stories WHERE issue_key IN ('VP-31', 'VP-32', 'VP-33')")
