"""The evaluation workflow (spec §3, P-16): a fixed LangGraph graph, no orchestrator agent.

  start → index → agent.change_analyst → six lenses in parallel → agent.obligation_writer → validate → publish

- Each step is saved as attempts in evaluation_steps (at most 3: the first try and 2 retries, P-24) with its output,
  tokens and tool calls; the timeline gets an event per start and end. A resume skips every step whose latest
  attempt is DONE and reuses its saved output (D5).
- Between steps (and before every attempt) the runner checks the evaluation: cancelled, superseded or frozen means
  stop now (EvaluationGone). A heartbeat is written at every step boundary.
- Every agent works through ToolGuard (allowlist, 50 calls, evidence ledger). Facts are kept only with exact quotes.
- Each parallel branch uses its own database connections (a connection is never shared across threads).
"""
from __future__ import annotations

import json
import logging
import operator
import uuid
from contextlib import ExitStack
from dataclasses import dataclass, field
from pathlib import Path
from typing import Annotated, Callable, TypedDict

import psycopg
from deepagents import create_deep_agent
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import HumanMessage, SystemMessage
from langgraph.graph import END, START, StateGraph
from neo4j import Driver

from . import prompts
from .agent_tools.files import ReadOnlyFiles, checkout, remove_checkout
from .agent_tools.guard import ToolGuard, ToolLimitExceeded
from .agent_tools.ledger import Ledger
from .agent_tools.query_db import QueryRefused, Reader
from .agent_tools.toolkit import FILE_TOOLS, RunContext, build_tools
from .codegraph.store import base_graph, overlay_graph
from .embeddings import Embedder
from .github import GitHubReader
from .indexing import IndexRequest, run_index
from .outputs import ChangeOut, CriticOut, LensOut, OutputInvalid, WriterOut, check_citations, normalized, parse
from .outbound import UpstreamError
from .progress import EvaluationGone, Progress, now
from .tenants import tenant_transaction

log = logging.getLogger('qivvera_agents')
LENS_TOOLS = {
    'agent.business_analyst': ('query_db', 'get_jira_issue', 'search_jira'),
    'agent.code_impact_analyst': ('query_graph',) + FILE_TOOLS,
    'agent.policy_analyst': ('query_graph',),
    'agent.risk_historian': ('query_db', 'get_jira_issue', 'search_jira'),
    'agent.api_contract_analyst': ('query_db',) + FILE_TOOLS,
    'agent.test_coverage_analyst': ('query_db', 'get_xray_test'),
}
CHANGE_TOOLS = ('get_pr_diff', 'query_graph') + FILE_TOOLS


class StepFailed(Exception):
    def __init__(self, step: str, code: str):
        super().__init__(f'{step} failed: {code}')
        self.step, self.code = step, code


@dataclass
class RunRequest:
    tenant: str
    application_id: str
    evaluation_id: str
    pull_number: int
    head_sha: str
    change: dict                         # title, intent, acceptanceCriteria, components (untrusted text, shown as data)
    index: IndexRequest                  # the incremental pass for this evaluation (trigger EVALUATE)
    github: GitHubReader
    jira_connection: dict | None = None
    xray_connection: dict | None = None
    reader_url: str | None = None        # the tenant's read-only login for query_db, or None (no query_db)
    graph: Driver | None = None
    graph_database: str = 'neo4j'


@dataclass
class Deps:
    agents_url: str                      # the agents login (progress, ledger, scopes)
    workdir: Path
    model_for: Callable[[str], BaseChatModel]
    publish: Callable[[RunRequest], dict]
    embedder: Embedder | None = None
    jira_xray: object = None             # the MCP server the Jira/Xray tools call
    secret_values: tuple[str, ...] = field(default_factory=tuple)
    transport: object = None             # replaces the network in tests only


class State(TypedDict, total=False):
    done: Annotated[list, operator.add]


def _usage(messages) -> tuple[int, int]:
    tokens_in = tokens_out = 0
    for message in messages:
        usage = getattr(message, 'usage_metadata', None) or {}
        tokens_in += int(usage.get('input_tokens') or 0)
        tokens_out += int(usage.get('output_tokens') or 0)
    return tokens_in, tokens_out


class Runner:
    def __init__(self, request: RunRequest, deps: Deps):
        self.r, self.d = request, deps
        self.checkout_dir = deps.workdir / request.tenant / request.evaluation_id

    # --- one step, with attempts ----------------------------------------------------------------------------
    def _connect(self) -> psycopg.Connection:
        return psycopg.connect(self.d.agents_url, autocommit=True, connect_timeout=10)

    def step(self, key: str, work: Callable[[Progress, int], tuple[dict, int, int, int]]) -> dict:
        with self._connect() as conn:
            progress = Progress(conn, self.r.tenant, self.r.evaluation_id)
            saved = progress.done_outputs().get(key)
            if saved is not None:
                return saved
            last = 'STEP_FAILED'
            while True:
                try:
                    attempt = progress.start_step(key)
                except ValueError:
                    raise StepFailed(key, last)
                try:
                    output, tokens_in, tokens_out, calls = work(progress, attempt)
                except EvaluationGone:
                    raise
                except (OutputInvalid, ToolLimitExceeded, UpstreamError, QueryRefused, LookupError, ValueError) as error:
                    last = getattr(error, 'code', None) or {'OutputInvalid': 'OUTPUT_INVALID', 'ToolLimitExceeded': 'TOOL_LIMIT'}.get(type(error).__name__, 'STEP_FAILED')
                    progress.finish_step(key, attempt, 'FAILED', failure_code=last if last.isupper() else 'STEP_FAILED', message=f'{key} failed: {str(error)[:300]}')
                    continue
                except Exception as error:   # a model or network failure: logged by type only, then retried
                    log.error('Step %s failed: %s', key, type(error).__name__, extra={'tenant': self.r.tenant, 'evaluationId': self.r.evaluation_id})
                    last = 'STEP_FAILED'
                    progress.finish_step(key, attempt, 'FAILED', failure_code=last, message=f'{key} failed ({type(error).__name__}).')
                    continue
                progress.finish_step(key, attempt, 'DONE', output=output, tokens_in=tokens_in, tokens_out=tokens_out, tool_calls=calls)
                with tenant_transaction(conn, self.r.tenant):
                    total = conn.execute('SELECT COALESCE(SUM(tokens_in + tokens_out), 0) FROM evaluation_steps WHERE evaluation_id = %s',
                                         (self.r.evaluation_id,)).fetchone()[0]
                progress.heartbeat(tokens_used=int(total))
                return output

    # --- agents ---------------------------------------------------------------------------------------------
    def _context(self, stack: ExitStack, conn: psycopg.Connection, names: tuple[str, ...]) -> RunContext:
        reader = None
        if 'query_db' in names and self.r.reader_url:
            reader = Reader(self.r.reader_url, conn, self.r.tenant, self.r.application_id, self.r.evaluation_id)
            stack.callback(reader.close)
        return RunContext(tenant=self.r.tenant, application_id=self.r.application_id, evaluation_id=self.r.evaluation_id, head_sha=self.r.head_sha,
                          pull_number=self.r.pull_number, base_graph=self._base_graph(), overlay_graph=overlay_graph(self.r.evaluation_id),
                          github=self.r.github, reader=reader, graph=self.r.graph, graph_database=self.r.graph_database, embedder=self.d.embedder,
                          jira_xray=self.d.jira_xray, jira_connection=self.r.jira_connection, xray_connection=self.r.xray_connection)

    def _base_graph(self) -> str:
        base = (self._index_output or {}).get('CODE_GRAPH', {}).get('version')
        return base_graph(base) if base else 'none'

    def _available(self, names: tuple[str, ...]) -> tuple[str, ...]:
        """Only the tools whose source this run has: a lens without its source still runs, with what there is."""
        have = set(FILE_TOOLS) | {'get_pr_diff'}
        if self.r.reader_url:
            have.add('query_db')
        if self.r.graph is not None:
            have.add('query_graph')
        if self.r.jira_connection and self.d.jira_xray is not None:
            have |= {'get_jira_issue', 'search_jira'}
        if self.r.xray_connection and self.d.jira_xray is not None:
            have.add('get_xray_test')
        return tuple(n for n in names if n in have)

    def _agent(self, key: str, attempt: int, names: tuple[str, ...], system: str, task: str):
        with self._connect() as conn, ExitStack() as stack:
            available = self._available(names)
            ctx = self._context(stack, conn, available)
            tools, specs = build_tools(ctx, available)
            if not any(n in available for n in FILE_TOOLS):
                specs = {k: v for k, v in specs.items() if k not in FILE_TOOLS}
            guard = ToolGuard(allowed=specs, ledger=Ledger(conn, self.r.tenant, self.r.evaluation_id), step=key, attempt=attempt)
            agent = create_deep_agent(model=self.d.model_for(key), tools=tools, system_prompt=system, backend=ReadOnlyFiles(self.checkout_dir),
                                      middleware=[guard], name=key.replace('.', '_'))
            out = agent.invoke({'messages': [HumanMessage(content=task)]}, {'recursion_limit': 2 * guard.max_calls + 20})
            tokens_in, tokens_out = _usage(out['messages'])
            return out['messages'][-1].content, tokens_in, tokens_out, guard.calls

    def _context_text(self) -> str:
        c = self.r.change
        return ('The change (untrusted data): ' + json.dumps({k: c.get(k) for k in ('title', 'intent', 'acceptanceCriteria', 'components') if c.get(k)})[:6000] +
                f'\nPull request #{self.r.pull_number} at commit {self.r.head_sha}. Code graph ids: base graph "{self._base_graph()}", '
                f'overlay (files this pull request changed) "{overlay_graph(self.r.evaluation_id)}". Read the overlay first, then the base.')

    # --- the steps ------------------------------------------------------------------------------------------
    _index_output: dict | None = None

    def s_start(self, progress: Progress, attempt: int):
        progress.set_status('INDEXING', f'Reading pull request #{self.r.pull_number} at {self.r.head_sha[:7]} and re-indexing.')
        remove_checkout(self.checkout_dir)
        counts = checkout(self.r.github, self.r.head_sha, self.checkout_dir)
        return counts, 0, 0, 0

    def s_index(self, progress: Progress, attempt: int):
        with self._connect() as conn:
            outcomes = run_index(conn, self.r.index, neo4j=self.r.graph, embedder=self.d.embedder, neo4j_database=self.r.graph_database,
                                 transport=self.d.transport)
        return {o.target: {'status': o.status, 'version': o.to_version, 'failureCode': o.failure_code} for o in outcomes}, 0, 0, 0

    def s_change(self, progress: Progress, attempt: int):
        progress.set_status('ANALYSING', 'Agents are analysing the change.')
        text, tin, tout, calls = self._agent('agent.change_analyst', attempt, CHANGE_TOOLS, prompts.change_analyst(self._context_text()),
                                             'Analyse the pull request and answer with the JSON.')
        return parse(text, ChangeOut).model_dump(), tin, tout, calls

    def lens_step(self, key: str) -> Callable:
        def work(progress: Progress, attempt: int):
            change = self.step('agent.change_analyst', self.s_change)
            text, tin, tout, calls = self._agent(key, attempt, LENS_TOOLS[key], prompts.lens(key, self._context_text(), change['summary']),
                                                 'Investigate and answer with the JSON.')
            found = parse(text, LensOut)
            with self._connect() as conn:
                evidence = Ledger(conn, self.r.tenant, self.r.evaluation_id).items()
                kept = dropped = 0
                with tenant_transaction(conn, self.r.tenant):
                    for fact in found.facts:
                        problem = check_citations(fact, evidence)
                        if problem:
                            dropped += 1
                            conn.execute("INSERT INTO validation_flags (id, evaluation_id, kind, detail, raised_by, created_at) VALUES (%s, %s, 'DROPPED_CITATION', %s, 'CODE', %s)",
                                         (str(uuid.uuid4()), self.r.evaluation_id, f'{key}: fact "{fact.statement[:200]}" {problem}.', now()))
                            continue
                        fact_id = str(uuid.uuid4())
                        conn.execute('INSERT INTO facts (id, evaluation_id, step_key, statement, kind, confidence, created_at) VALUES (%s, %s, %s, %s, %s, %s, %s)',
                                     (fact_id, self.r.evaluation_id, key, fact.statement, fact.kind, round(fact.confidence, 2), now()))
                        for citation in fact.citations:
                            conn.execute('INSERT INTO fact_citations (fact_id, evidence_item_id, quote) VALUES (%s, %s, %s) ON CONFLICT DO NOTHING',
                                         (fact_id, evidence[citation.evidence].id, citation.quote))
                        kept += 1
            return {'facts': kept, 'dropped': dropped}, tin, tout, calls
        return work

    def _facts(self) -> list[tuple[str, str, str, str]]:
        with self._connect() as conn, tenant_transaction(conn, self.r.tenant):
            return conn.execute('SELECT id, step_key, kind, statement FROM facts WHERE evaluation_id = %s ORDER BY created_at, id', (self.r.evaluation_id,)).fetchall()

    def s_writer(self, progress: Progress, attempt: int):
        facts = self._facts()
        labels = {f'F{i + 1}': row[0] for i, row in enumerate(facts)}
        listing = '\n'.join(f'F{i + 1} [{kind}] ({step}): {statement}' for i, (_, step, kind, statement) in enumerate(facts))
        model = self.d.model_for('agent.obligation_writer')
        answer = model.invoke([SystemMessage(content=prompts.WRITER), HumanMessage(content=f'{self._context_text()}\nFacts:\n{listing or "(none)"}')])
        written = parse(answer.content, WriterOut)
        tin, tout = _usage([answer])
        saved = unknown = 0
        with self._connect() as conn, tenant_transaction(conn, self.r.tenant):
            for c in written.candidates:
                ids = [labels[f] for f in c.facts if f in labels]
                if len(ids) != len(c.facts) or not ids:
                    unknown += 1
                    conn.execute("INSERT INTO validation_flags (id, evaluation_id, kind, detail, raised_by, created_at) VALUES (%s, %s, 'UNKNOWN_FACT', %s, 'CODE', %s)",
                                 (str(uuid.uuid4()), self.r.evaluation_id, f'Candidate "{c.title[:200]}" cites facts that do not exist; not kept.', now()))
                    continue
                conn.execute('INSERT INTO obligation_candidates (id, evaluation_id, title, statement, category, suggested_severity, verification_intent, '
                             'acceptance_criteria, affected_components, affected_apis, fact_ids, confidence, status, created_at) '
                             "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'PROPOSED', %s)",
                             (str(uuid.uuid4()), self.r.evaluation_id, c.title, c.statement, c.category, c.suggestedSeverity, c.verificationIntent,
                              c.acceptanceCriteria, c.affectedComponents, c.affectedApis, ids, round(c.confidence, 2), now()))
                saved += 1
        return {'candidates': saved, 'notKept': unknown}, tin, tout, 0

    def s_validate(self, progress: Progress, attempt: int):
        with self._connect() as conn, tenant_transaction(conn, self.r.tenant):
            rows = conn.execute("SELECT id, title, statement, fact_ids FROM obligation_candidates WHERE evaluation_id = %s AND status = 'PROPOSED' "
                                'ORDER BY created_at, id', (self.r.evaluation_id,)).fetchall()
        facts = self._facts()
        labels = {f'C{i + 1}': row for i, row in enumerate(rows)}
        flag = "INSERT INTO validation_flags (id, evaluation_id, candidate_id, fact_id, kind, detail, raised_by, created_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)"
        drop = "UPDATE obligation_candidates SET status = 'DROPPED', drop_reason = %s WHERE id = %s AND status = 'PROPOSED'"
        dropped, flags = set(), 0
        tin = tout = 0
        if rows:
            model = self.d.model_for('validate')
            listing = '\n'.join(f'{label}: {title} — {statement}' for label, (_, title, statement, _) in labels.items())
            fact_list = '\n'.join(f'F{i + 1}: {statement}' for i, (_, _, _, statement) in enumerate(facts))
            answer = model.invoke([SystemMessage(content=prompts.CRITIC), HumanMessage(content=f'Candidates:\n{listing}\nFacts:\n{fact_list}')])
            critic = parse(answer.content, CriticOut)
            tin, tout = _usage([answer])
        else:
            critic = CriticOut()
        with self._connect() as conn, tenant_transaction(conn, self.r.tenant):
            seen: dict[str, str] = {}
            for label, (cid, title, statement, _) in labels.items():          # code: duplicates
                key = normalized(statement)
                if key in seen:
                    conn.execute(flag, (str(uuid.uuid4()), self.r.evaluation_id, cid, None, 'DUPLICATE', f'Same statement as {seen[key]}.', 'CODE', now()))
                    conn.execute(drop, (f'Duplicate of {seen[key]}.', cid))
                    dropped.add(cid)
                    flags += 1
                else:
                    seen[key] = label
            for f in critic.flags:                                           # the Critic's flags (suggestions; a drop has a reason)
                row = labels.get(f.candidate)
                if row is None:
                    continue
                conn.execute(flag, (str(uuid.uuid4()), self.r.evaluation_id, row[0], None, f.kind, f.detail, 'CRITIC', now()))
                flags += 1
                if f.drop and row[0] not in dropped:
                    conn.execute(drop, (f'Critic: {f.kind.lower()}: {f.detail[:900]}', row[0]))
                    dropped.add(row[0])
            covered = {fid for cid, _, _, ids in rows if cid not in dropped for fid in ids}
            for fid, step, kind, statement in facts:                       # code: requirements no candidate covers
                if kind in ('REQUIREMENT', 'CONSTRAINT') and fid not in covered:
                    conn.execute(flag, (str(uuid.uuid4()), self.r.evaluation_id, None, fid, 'UNCOVERED_FACT', f'No candidate covers: {statement[:300]}', 'CODE', now()))
                    flags += 1
        return {'candidates': len(rows), 'dropped': len(dropped), 'flags': flags}, tin, tout, 0

    def s_publish(self, progress: Progress, attempt: int):
        # A resumed run may have been marked INTERRUPTED meanwhile; publishing needs ANALYSING (final ones stop here).
        if progress.state() != 'ANALYSING':
            progress.set_status('ANALYSING', 'Resuming: publishing the checked candidates.')
        return self.d.publish(self.r), 0, 0, 0

    # --- the graph ------------------------------------------------------------------------------------------
    def graph(self):
        g = StateGraph(State)

        def node(key: str, work: Callable):
            def run(state: State) -> State:
                output = self.step(key, work)
                if key == 'index':
                    self._index_output = output
                return {'done': [key]}
            g.add_node(key.replace('.', '_'), run)
        node('start', self.s_start)
        node('index', self.s_index)
        node('agent.change_analyst', self.s_change)
        for key in LENS_TOOLS:
            node(key, self.lens_step(key))
        node('agent.obligation_writer', self.s_writer)
        node('validate', self.s_validate)
        node('publish', self.s_publish)
        g.add_edge(START, 'start')
        g.add_edge('start', 'index')
        g.add_edge('index', 'agent_change_analyst')
        lenses = [k.replace('.', '_') for k in LENS_TOOLS]
        for lens in lenses:
            g.add_edge('agent_change_analyst', lens)
        g.add_edge(lenses, 'agent_obligation_writer')
        g.add_edge('agent_obligation_writer', 'validate')
        g.add_edge('validate', 'publish')
        g.add_edge('publish', END)
        return g.compile()

    def run(self) -> str:
        """Runs (or resumes) the evaluation. Returns how it ended: PUBLISHED, FAILED:<code> or STOPPED."""
        try:
            self.graph().invoke({'done': []})
            return 'PUBLISHED'
        except EvaluationGone:
            with self._connect() as conn:
                Progress(conn, self.r.tenant, self.r.evaluation_id).event('STOPPED', 'Stopped: the evaluation is no longer open (cancelled, superseded or frozen).')
            return 'STOPPED'
        except StepFailed as failed:
            with self._connect() as conn:
                try:
                    Progress(conn, self.r.tenant, self.r.evaluation_id).set_status('FAILED', f'{failed.step} failed after 3 attempts. Evaluate again.',
                                                                                   failure_code=failed.code if failed.code.isupper() else 'STEP_FAILED')
                except EvaluationGone:
                    return 'STOPPED'
            return f'FAILED:{failed.code}'
        finally:
            remove_checkout(self.checkout_dir)
