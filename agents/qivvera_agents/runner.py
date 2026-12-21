"""The evaluation workflow (spec §3, P-16): a fixed LangGraph graph, no orchestrator agent.

  start → index → agent.change_analyst → three lenses in parallel → agent.obligation_writer → validate → agent.speculation_critic → publish
  (the Critic is not critical: if it fails or is switched off the evaluation still publishes, with no idea shown to anyone)

- Each step is saved as attempts in evaluation_steps (at most 3: the first try and 2 retries, P-24) with its output,
  tokens and tool calls; the timeline gets an event per start and end. A resume skips every step whose latest
  attempt is DONE and reuses its saved output (D5).
- Between steps (and before every attempt) the runner checks the evaluation: cancelled, superseded or frozen means
  stop now (EvaluationGone). A heartbeat is written at every step boundary.
- Every agent works through ToolGuard (allowlist, 50 calls, evidence ledger). Facts are kept only with exact quotes.
- Every deep agent has the read-only file tools over the pull request's checkout (P-37). For the change, business
  and policy analysts code never says what is required: such a requirement or constraint citing only code is dropped.
- A lens whose source is not configured (no Jira, no policies, no API description) is recorded SKIPPED and not run.
- A retry is told why the attempt before it was rejected. With no facts the Writer is not called.
- Every PostgreSQL read and write goes through the backend (P-32): the run holds no database connection.
- Speculation (spec/obligation-workflow/SPEC-speculated-obligations.md): one deep agent, the Critic (the lenses' read-only tools), raises ideas that
  nothing supports, looks into each and keeps or drops it; code checks the result (speculation.py) and saves it once. Nothing the Critic reads
  becomes a fact: the backend does not find its evidence by label and refuses a citation of it. A step that fails 3 times or is switched off is
  recorded and the run carries on to publish; an idea nobody validated is never saved as kept.
"""
from __future__ import annotations

import json
import logging
import operator
import threading
from contextlib import ExitStack
from dataclasses import dataclass, field
from pathlib import Path
from typing import Annotated, Callable, TypedDict

from deepagents import create_deep_agent
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import HumanMessage, SystemMessage
from langgraph.graph import END, START, StateGraph
from neo4j import Driver

from . import prompts, spec_files, speculation
from .agent_tools.files import ReadOnlyFiles, checkout, remove_checkout
from .agent_tools.guard import ToolGuard, ToolLimitExceeded
from .agent_tools.ledger import Ledger
from .agent_tools.query_db import QueryRefused, Reader
from .agent_tools.toolkit import FILE_TOOLS, RunContext, build_tools
from .backend_client import BackendClient
from .codegraph.store import base_graph, overlay_graph
from .embeddings import Embedder
from .github import GitHubReader
from .indexing import IndexRequest, run_index
from .outputs import (ChangeOut, CriticIdeas, CriticOut, FactOut, LensOut, OutputInvalid, WriterOut, check_citations, normalized, parse)
from .outbound import UpstreamError
from .progress import EvaluationGone, Progress

log = logging.getLogger('qivvera_agents')
LENS_TOOLS = {
    'agent.business_analyst': ('query_db', 'get_jira_issue', 'search_jira') + FILE_TOOLS,
    'agent.policy_analyst': ('query_graph',) + FILE_TOOLS,
    'agent.api_contract_analyst': ('query_db',) + FILE_TOOLS,
    # Switched off (P-36): test cases are not an input to obligations. To bring it back, uncomment this and its prompt in prompts.py.
    # 'agent.test_coverage_analyst': ('query_db', 'get_xray_test'),
}
CHANGE_TOOLS = ('get_pr_diff', 'query_graph') + FILE_TOOLS
# The checkout and the diff are the pull request author's code: for these analysts they never establish what is required.
# (The API Contract Analyst is not one: an API description file in the repository is its source.)
# The Critic reads with the lenses' tools (read-only): no diff, no test cases, and never a write.
CRITIC_TOOLS = ('query_db', 'get_jira_issue', 'search_jira', 'query_graph') + FILE_TOOLS
SPECULATION_CRITIC = 'agent.speculation_critic'
MAX_LEADS, MAX_LEAD_CHARS = 30, 500        # the claims the lenses could not quote, as data for the Critic
CODE_IS_CONTEXT = ('agent.change_analyst', 'agent.business_analyst', 'agent.policy_analyst')
CODE_EVIDENCE = ('PR_DIFF', 'CODE_FILE', 'CODE_SEARCH')
DROPPABLE = ('DUPLICATE', 'VAGUE')     # a CONFLICT, QUESTION or NOT_ATOMIC candidate stays for the Policy Authority
# analyst → (the index source that says whether it is connected, the codes that mean it never was, what the timeline says).
# A failed pass may have left older rows, so it never skips; embeddings being off skips only as _missing_source says.
SOURCES = {
    'agent.business_analyst': ('JIRA', ('JIRA_NOT_CONFIGURED',), 'No Jira is connected, so the Business Analyst did not run.'),
    'agent.policy_analyst': ('POLICY_GRAPH', ('POLICIES_NOT_CONFIGURED', 'GRAPH_STORE_NOT_CONFIGURED'),
                             'No policies are connected, so the Policy Analyst did not run.'),
    'agent.api_contract_analyst': ('API_DOCS', ('API_SPEC_PATH_NOT_SET',), 'No API description is connected, so the API Contract Analyst did not run.'),
}
# What the other analysts are told of the Change Analyst's answer.
CHANGE_SHARED = ('summary', 'changedFunctions', 'changedRoutes', 'changedTables', 'components', 'declaredIntent')
# The developer's claims the reviewer is told about, and in what words.
SPEC_GAPS = {'NOT_SEEN': 'the Change Analyst did not find this in the code', 'DIFFERS': 'the Change Analyst saw the code do something different'}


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
    query_db: bool = False               # the tenant has a read-only login, so the backend can run query_db for the agents
    graph: Driver | None = None
    graph_database: str = 'neo4j'


@dataclass
class Deps:
    workdir: Path
    model_for: Callable[[str], BaseChatModel]
    publish: Callable[[RunRequest], dict]
    backend: BackendClient | None = None  # the backend's internal routes (P-32): every PostgreSQL read and write
    embedder: Embedder | None = None
    jira_xray: object = None             # the MCP server the Jira/Xray tools call
    secret_values: tuple[str, ...] = field(default_factory=tuple)
    transport: object = None             # replaces the network in tests only
    speculation: bool = False            # the two speculation steps; the service turns it on from QIVVERA_SPECULATION_ENABLED, a caller that does not say gets none


class State(TypedDict, total=False):
    done: Annotated[list, operator.add]


CHANGE_KINDS = (('changedRoutes', 'ROUTE'), ('changedFunctions', 'FUNCTION'), ('changedTables', 'TABLE'))
CHANGE_NAME_MAX = 300


def change_items(output: dict | None) -> list[tuple[str, str, str]]:
    """What the Change Analyst said changed, as (label, kind, name) with labels X1, X2 … in a fixed order. A name that is not text,
    is empty, is very long or repeats an earlier one in its list is left out, so a label always stands for one real name."""
    items: list[tuple[str, str, str]] = []
    for key, kind in CHANGE_KINDS:
        seen: set[str] = set()
        values = (output or {}).get(key)
        for name in values if isinstance(values, list) else []:
            if not isinstance(name, str) or not name.strip() or len(name) > CHANGE_NAME_MAX or name in seen:
                continue
            seen.add(name)
            items.append((f'X{len(items) + 1}', kind, name))
    return items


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
        self._checked_out, self._checkout_lock = False, threading.Lock()
        self._rejected: dict[str, str] = {}          # step → why its last attempt was rejected, for the retry
        self._read_paths: dict[str, dict] = {}       # step → evidence label → the file its last attempt read

    # --- one step, with attempts ----------------------------------------------------------------------------
    def step(self, key: str, work: Callable[[Progress, int], tuple[dict, int, int, int]]) -> dict:
        progress = Progress(self.d.backend, self.r.evaluation_id)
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
                if isinstance(error, (OutputInvalid, ToolLimitExceeded)):
                    self._rejected[key] = str(error)[:300]
                progress.finish_step(key, attempt, 'FAILED', failure_code=last if last.isupper() else 'STEP_FAILED', message=f'{key} failed: {str(error)[:300]}')
                continue
            except Exception as error:   # a model or network failure: logged by type only, then retried
                log.error('Step %s failed: %s', key, type(error).__name__, extra={'tenant': self.r.tenant, 'evaluationId': self.r.evaluation_id})
                last = 'STEP_FAILED'
                progress.finish_step(key, attempt, 'FAILED', failure_code=last, message=f'{key} failed ({type(error).__name__}).')
                continue
            progress.finish_step(key, attempt, 'DONE', output=output, tokens_in=tokens_in, tokens_out=tokens_out, tool_calls=calls)
            progress.heartbeat()          # the backend also saves the tokens used so far
            return output

    # --- agents ---------------------------------------------------------------------------------------------
    def _context(self, stack: ExitStack, names: tuple[str, ...]) -> RunContext:
        reader = None
        if 'query_db' in names and self.r.query_db:
            reader = Reader(self.d.backend, self.r.tenant, self.r.evaluation_id)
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
        if self.r.query_db:
            have.add('query_db')
        if self.r.graph is not None:
            have.add('query_graph')
        if self.r.jira_connection and self.d.jira_xray is not None:
            have |= {'get_jira_issue', 'search_jira'}
        if self.r.xray_connection and self.d.jira_xray is not None:
            have.add('get_xray_test')
        return tuple(n for n in names if n in have)

    def _ensure_checkout(self) -> None:
        """A resumed run skips the DONE `start` step, and the run before it deleted the checkout: write it again, once."""
        with self._checkout_lock:
            if not self._checked_out:
                remove_checkout(self.checkout_dir)
                checkout(self.r.github, self.r.head_sha, self.checkout_dir)
                self._checked_out = True

    def _task(self, key: str, ask: str, **data) -> str:
        """The user message: what to do, why the last attempt was rejected, and the outside text as data."""
        rejected = self._rejected.get(key)
        retry = [f'Your previous attempt was rejected: {rejected} Do not repeat that.'] if rejected else []
        return '\n'.join([ask, *retry, *(prompts.data_block(name, value) for name, value in data.items())])

    def _agent(self, key: str, attempt: int, names: tuple[str, ...], system: Callable[[str, tuple[str, ...]], str], task: str):
        self._ensure_checkout()
        with ExitStack() as stack:
            available = self._available(names)
            ctx = self._context(stack, available)
            tools, specs = build_tools(ctx, available)
            guard = ToolGuard(allowed=specs, ledger=Ledger(self.d.backend, self.r.evaluation_id), step=key, attempt=attempt)
            # No memory, skills or subagents: those would load the checkout's own files into the instructions.
            agent = create_deep_agent(model=self.d.model_for(key), tools=tools, system_prompt=system(self._run_text(), available),
                                      backend=ReadOnlyFiles(self.checkout_dir), middleware=[guard], name=key.replace('.', '_'))
            out = agent.invoke({'messages': [HumanMessage(content=task)]}, {'recursion_limit': 2 * guard.max_calls + 20})
            tokens_in, tokens_out = _usage(out['messages'])
            self._read_paths[key] = guard.read_paths
            return out['messages'][-1].content, tokens_in, tokens_out, guard.calls

    def _run_text(self) -> str:
        """The facts of this run that code made, safe in a system prompt."""
        return (f'Pull request #{self.r.pull_number} at commit {self.r.head_sha}. Code graph ids: base graph "{self._base_graph()}", '
                f'overlay (files this pull request changed) "{overlay_graph(self.r.evaluation_id)}".')

    def _change(self) -> dict:
        """The change as its author described it (outside text), cut to a sensible size."""
        c = self.r.change
        found = {k: c.get(k) for k in ('title', 'intent', 'acceptanceCriteria', 'components') if c.get(k)}
        text = json.dumps(found, ensure_ascii=False, default=str)
        return found if len(text) <= 6000 else {'truncated': text[:6000]}

    # --- the steps ------------------------------------------------------------------------------------------
    _index_output: dict | None = None

    def s_start(self, progress: Progress, attempt: int):
        progress.set_status('INDEXING', f'Reading pull request #{self.r.pull_number} at {self.r.head_sha[:7]} and re-indexing.')
        remove_checkout(self.checkout_dir)
        counts = checkout(self.r.github, self.r.head_sha, self.checkout_dir)
        self._checked_out = True
        return counts, 0, 0, 0

    def s_index(self, progress: Progress, attempt: int):
        outcomes = run_index(self.d.backend, self.r.index, neo4j=self.r.graph, embedder=self.d.embedder, neo4j_database=self.r.graph_database,
                             transport=self.d.transport)
        return {o.target: {'status': o.status, 'version': o.to_version, 'failureCode': o.failure_code} for o in outcomes}, 0, 0, 0

    def s_change(self, progress: Progress, attempt: int):
        progress.set_status('ANALYSING', 'Agents are analysing the change.')
        key = 'agent.change_analyst'
        specs = self._specs()
        text, tin, tout, calls = self._agent(key, attempt, CHANGE_TOOLS, lambda run, tools: prompts.change_analyst(run, tools, specs=bool(specs)),
                                             self._task(key, 'Analyse the pull request and answer with the JSON.', change=self._change(),
                                                        **({'specSets': specs} if specs else {})))
        found = parse(text, ChangeOut)
        saved = self._save_facts('agent.change_analyst', found.facts)
        output = {**found.model_dump(exclude={'facts', 'declaredIntent'}), **saved}
        if specs:
            claims, dropped = spec_files.check_declared(found.declaredIntent, specs, self.checkout_dir)
            output |= {'specSets': [{k: s[k] for k in ('folder', 'format', 'match')} for s in specs], 'declaredIntent': claims, 'declaredDropped': dropped}
        return output, tin, tout, calls

    def _specs(self) -> list[dict]:
        """The developer's spec files that belong to this pull request. Without any spec file GitHub is not asked."""
        self._ensure_checkout()
        if not spec_files.spec_paths(self.checkout_dir):
            return []
        try:
            files = self.r.github.pull_files(self.r.pull_number)
        except UpstreamError:           # an extra: it must never be what fails an evaluation
            Progress(self.d.backend, self.r.evaluation_id).event('SPECS_NOT_COMPARED', 'GitHub did not list the changed files, so the developer\'s spec files were not compared.')
            return []
        changed = [p for f in files for p in (f['path'], f.get('previousPath')) if p]
        return spec_files.find_specs(self.checkout_dir, changed)

    def _missing_source(self, key: str) -> str | None:
        """Why this analyst has no source in this run, or None when it has one (or might)."""
        target, not_configured, _ = SOURCES[key]
        code = (self._index_output or {}).get(target, {}).get('failureCode')
        if code in not_configured:
            return code
        # An uploaded or pasted API description is read only through the index; one in the repository is also in the checkout.
        if (key == 'agent.api_contract_analyst' and code == 'EXTERNAL_EMBEDDINGS_DISABLED'
                and not (self.r.index and self.r.index.development.get('apiSpecPath'))):
            return code
        if key == 'agent.policy_analyst' and self.r.graph is None:
            return 'GRAPH_STORE_NOT_CONFIGURED'
        if key == 'agent.business_analyst' and not set(self._available(LENS_TOOLS[key])) - set(FILE_TOOLS):
            return 'JIRA_NOT_CONFIGURED'
        return None

    def _skip(self, key: str, code: str, message: str) -> None:
        """Records a step as not run, with why. A step that did run before keeps what it did."""
        progress = Progress(self.d.backend, self.r.evaluation_id)
        if key in progress.done_outputs():
            return
        try:
            attempt = progress.start_step(key)
        except ValueError:          # three attempts are recorded already (resumed again and again): nothing new to say
            return
        progress.finish_step(key, attempt, 'SKIPPED', failure_code=code, message=message)

    def lens_step(self, key: str) -> Callable:
        def work(progress: Progress, attempt: int):
            change = self.step('agent.change_analyst', self.s_change)
            found = {k: change[k] for k in CHANGE_SHARED if change.get(k)}
            text, tin, tout, calls = self._agent(key, attempt, LENS_TOOLS[key], lambda run, tools: prompts.lens(key, run, tools),
                                                 self._task(key, 'Investigate and answer with the JSON.', change=self._change(), changeAnalyst=found))
            return self._save_facts(key, parse(text, LensOut).facts), tin, tout, calls
        return work

    def _save_facts(self, step: str, facts: list[FactOut]) -> dict:
        """Keeps the facts whose every quote is in this evaluation's evidence; the others are recorded as dropped."""
        evidence = Ledger(self.d.backend, self.r.evaluation_id).items(c.evidence for fact in facts for c in fact.citations)
        kept, dropped = [], []
        read = self._read_paths.get(step, {})

        def from_spec(c) -> bool:
            item = evidence[c.evidence]
            if item.kind == 'CODE_FILE':
                return spec_files.spec_format(read.get(c.evidence, '')) is not None
            return item.kind == 'CODE_SEARCH' and spec_files.quoted_from_spec(item.content, c.quote)

        for fact in facts:
            problem = check_citations(fact, evidence)
            if not problem and any(from_spec(c) for c in fact.citations):
                problem = 'cites the developer\'s own spec file, which is a claim and not a source'
            if (not problem and step in CODE_IS_CONTEXT and fact.kind in ('REQUIREMENT', 'CONSTRAINT')
                    and all(evidence[c.evidence].kind in CODE_EVIDENCE for c in fact.citations)):
                problem = 'states a requirement that rests only on the pull request\'s own code'
            if problem:
                dropped.append(f'{step}: fact "{fact.statement[:200]}" {problem}.')
                continue
            kept.append({'statement': fact.statement, 'kind': fact.kind, 'confidence': round(fact.confidence, 2),
                         'citations': [{'evidenceId': evidence[c.evidence].id, 'quote': c.quote} for c in fact.citations]})
        # The backend checks every citation again before it saves anything (P-32).
        self.d.backend.post(self._path('facts'), {'step': step, 'facts': kept, 'dropped': dropped})
        return {'facts': len(kept), 'dropped': len(dropped)}

    def _path(self, what: str) -> str:
        return f'/internal/evaluations/{self.r.evaluation_id}/{what}'

    def _facts(self) -> list[tuple[str, str, str, str]]:
        return [(f['id'], f['step'], f['kind'], f['statement']) for f in self.d.backend.post(self._path('facts/list'))['facts']]

    def s_writer(self, progress: Progress, attempt: int):
        facts = self._facts()
        if not facts:                            # every candidate must cite a fact: there is nothing to ask a model
            self.d.backend.post(self._path('candidates'), {'candidates': [], 'notKept': []})
            return {'candidates': 0, 'notKept': 0}, 0, 0, 0
        labels = {f'F{i + 1}': row[0] for i, row in enumerate(facts)}
        listing = [{'label': f'F{i + 1}', 'kind': kind, 'foundBy': step, 'statement': statement} for i, (_, step, kind, statement) in enumerate(facts)]
        key = 'agent.obligation_writer'
        model = self.d.model_for(key)
        # The Change Analyst's saved answer is read, never re-run from here. Without named items the Writer is told what it always was.
        items = change_items(Progress(self.d.backend, self.r.evaluation_id).done_outputs().get('agent.change_analyst'))
        names = {label: name for label, _, name in items}
        shown = {'changedItems': [{'label': label, 'kind': kind, 'name': name} for label, kind, name in items]} if items else {}
        answer = model.invoke([SystemMessage(content=prompts.WRITER + (prompts.WRITER_CHANGES if items else '')),
                               HumanMessage(content=self._task(key, 'Write the obligations and answer with the JSON.', change=self._change(), facts=listing, **shown))])
        written = parse(answer.content, WriterOut)
        tin, tout = _usage([answer])
        candidates, not_kept, unknown = [], [], 0
        for c in written.candidates:
            if not c.facts or any(f not in labels for f in c.facts):
                not_kept.append(f'Candidate "{c.title[:200]}" cites facts that do not exist; not kept.')
                continue
            asked = list(dict.fromkeys(str(x).strip().upper() for x in c.changes))      # a label the model made up is dropped and counted
            covers = [names[x] for x in asked if x in names]
            unknown += len(asked) - len(covers)
            candidates.append({'title': c.title, 'statement': c.statement, 'category': c.category, 'suggestedSeverity': c.suggestedSeverity,
                               'verificationIntent': c.verificationIntent, 'acceptanceCriteria': [x[:4000] for x in c.acceptanceCriteria],
                               'affectedComponents': [x[:1000] for x in c.affectedComponents], 'affectedApis': [x[:1000] for x in c.affectedApis],
                               'factIds': list(dict.fromkeys(labels[f] for f in c.facts)), 'confidence': round(c.confidence, 2),
                               **({'covers': covers} if covers else {})})
        self.d.backend.post(self._path('candidates'), {'candidates': candidates, 'notKept': not_kept})
        # changeItemsShown says the Writer was asked about changed items in this run: only then can "named" mean anything (older runs never were).
        return {'candidates': len(candidates), 'notKept': len(not_kept), **({'changeItemsShown': len(items)} if items else {}),
                **({'unknownChanges': unknown} if unknown else {})}, tin, tout, 0

    def s_validate(self, progress: Progress, attempt: int):
        rows = [(c['id'], c['title'], c['statement'], c['factIds']) for c in self.d.backend.post(self._path('candidates/list'))['candidates']]
        facts = self._facts()
        labels = {f'C{i + 1}': row for i, row in enumerate(rows)}
        flags, drops, dropped = [], [], set()
        seen: dict[str, str] = {}
        for label, (cid, title, statement, _) in labels.items():              # code first: exact duplicates
            same = normalized(statement)
            if same in seen:
                flags.append({'candidateId': cid, 'kind': 'DUPLICATE', 'detail': f'Same statement as {seen[same]}.', 'raisedBy': 'CODE'})
                drops.append({'candidateId': cid, 'reason': f'Duplicate of {seen[same]}.'})
                dropped.add(cid)
            else:
                seen[same] = label
        tin = tout = 0
        critic = CriticOut()
        if rows:                                  # the Critic sees what code kept, so it cannot drop the copy that is left
            fact_labels = {fid: f'F{i + 1}' for i, (fid, _, _, _) in enumerate(facts)}
            listing = [{'label': label, 'title': title, 'statement': statement, 'facts': [fact_labels[f] for f in ids if f in fact_labels]}
                       for label, (cid, title, statement, ids) in labels.items() if cid not in dropped]
            fact_list = [{'label': fact_labels[fid], 'kind': kind, 'statement': statement} for fid, _, kind, statement in facts]
            model = self.d.model_for('validate')
            answer = model.invoke([SystemMessage(content=prompts.CRITIC),
                                   HumanMessage(content=self._task('validate', 'Check the candidates and answer with the JSON.',
                                                                   candidates=listing, facts=fact_list))])
            critic = parse(answer.content, CriticOut)
            tin, tout = _usage([answer])
        for f in critic.flags:                                               # the Critic's flags (suggestions; a drop has a reason)
            row = labels.get(f.candidate)
            if row is None:
                continue
            flags.append({'candidateId': row[0], 'kind': f.kind, 'detail': f.detail, 'raisedBy': 'CRITIC'})
            if f.drop and f.kind in DROPPABLE and row[0] not in dropped:
                drops.append({'candidateId': row[0], 'reason': f'Critic: {f.kind.lower()}: {f.detail[:900]}'})
                dropped.add(row[0])
        analyst = Progress(self.d.backend, self.r.evaluation_id).done_outputs().get('agent.change_analyst') or {}
        for claimed in analyst.get('declaredIntent') or []:                 # code: what the author's spec promised and was not seen
            if claimed['status'] in SPEC_GAPS:
                flags.append({'kind': 'QUESTION', 'raisedBy': 'CODE', 'detail': f'Developer\'s spec (a claim, not proof), {claimed["path"]}: '
                              f'"{claimed["quote"]}": {SPEC_GAPS[claimed["status"]]}. {claimed["note"]}'[:2000]})
        covered = {fid for cid, _, _, ids in rows if cid not in dropped for fid in ids}
        for fid, step, kind, statement in facts:                           # code: requirements no candidate covers
            if kind in ('REQUIREMENT', 'CONSTRAINT') and fid not in covered:
                flags.append({'factId': fid, 'kind': 'UNCOVERED_FACT', 'detail': f'No candidate covers: {statement[:300]}', 'raisedBy': 'CODE'})
        self.d.backend.post(self._path('validation'), {'flags': flags, 'drops': drops})   # one transaction
        return {'candidates': len(rows), 'dropped': len(dropped), 'flags': len(flags)}, tin, tout, 0

    # --- speculation: not critical, fail closed -------------------------------------------------------------
    def _survivors(self) -> list[dict]:
        """The obligation candidates that survived validate (still PROPOSED), in the order the Writer wrote them."""
        return self.d.backend.post(self._path('candidates/list'))['candidates']

    def _speculation_inputs(self) -> tuple[dict, list[dict], list[dict]]:
        """What both agents are told about the run: the change analyst's lists, the checked facts (F1 …) and the obligations already written."""
        change = self.step('agent.change_analyst', self.s_change)
        found = {k: change[k] for k in CHANGE_SHARED if change.get(k)}
        facts = [{'label': f'F{i + 1}', 'kind': kind, 'foundBy': step, 'statement': statement} for i, (_, step, kind, statement) in enumerate(self._facts())]
        written = [{'title': c['title'], 'statement': c['statement']} for c in self._survivors()]
        return found, facts, written

    def s_speculation_critic(self, progress: Progress, attempt: int):
        """The Critic: one deep agent that raises ideas nothing supports, looks into each with the read-only tools, and keeps or drops it.
        Code then checks the answer (speculation.py): a copy or an idea naming a fact that is not there is dropped whatever the Critic said."""
        found, facts, written = self._speculation_inputs()
        leads = [lead[:MAX_LEAD_CHARS] for lead in self.d.backend.post(self._path('leads/list'))['leads'][:MAX_LEADS]]
        text, tokens_in, tokens_out, calls = self._agent(SPECULATION_CRITIC, attempt, CRITIC_TOOLS, prompts.speculation_critic, self._task(
            SPECULATION_CRITIC, 'Raise the ideas, look into each one and answer with the JSON.', change=self._change(), changeAnalyst=found,
            facts=facts, obligations=written, leads=leads))
        ideas, verdicts = speculation.split(parse(text, CriticIdeas))
        fact_ids = {f'F{i + 1}': row[0] for i, row in enumerate(self._facts())}
        candidates = {f'C{i + 1}': c['statement'] for i, c in enumerate(self._survivors())}
        screened = speculation.screen(ideas, candidates, fact_ids)
        outcome = speculation.assemble(ideas, screened, [v for v in verdicts if v.idea in screened.survivors], fact_ids)
        # The backend checks it again and saves it once: a repeat (a resumed run) saves nothing and answers what was saved.
        self.d.backend.post(self._path('speculations'), {'speculations': outcome.speculations, 'notKept': outcome.not_kept})
        return {'asked': len(screened.survivors), **outcome.counts}, tokens_in, tokens_out, calls

    def s_speculation(self) -> None:
        """The Critic's step: never a reason for the evaluation not to publish. Whatever happens here, nothing is saved as kept
        unless the Critic looked at it and code checked the Critic's answer."""
        if not self.d.speculation:
            self._skip(SPECULATION_CRITIC, 'SWITCHED_OFF', 'Speculation is switched off for this deployment (QIVVERA_SPECULATION_ENABLED), so no idea was raised.')
            return
        progress = Progress(self.d.backend, self.r.evaluation_id)
        try:
            self.step(SPECULATION_CRITIC, self.s_speculation_critic)
        except StepFailed as failed:
            progress.event('SPECULATION_NOT_VALIDATED', f'{failed.step} failed, so no speculated idea is shown. The evaluation goes on to publish.', step=failed.step)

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
        def analyst(key: str):
            def run(state: State) -> State:
                missing = self._missing_source(key)
                if missing:
                    self._skip(key, missing, SOURCES[key][2])
                else:
                    self.step(key, self.lens_step(key))
                return {'done': [key]}
            g.add_node(key.replace('.', '_'), run)
        for key in LENS_TOOLS:
            analyst(key)
        node('agent.obligation_writer', self.s_writer)
        node('validate', self.s_validate)

        def speculate(state: State) -> State:
            self.s_speculation()
            return {'done': ['speculation']}
        g.add_node('speculation', speculate)
        node('publish', self.s_publish)
        g.add_edge(START, 'start')
        g.add_edge('start', 'index')
        g.add_edge('index', 'agent_change_analyst')
        lenses = [k.replace('.', '_') for k in LENS_TOOLS]
        for lens in lenses:
            g.add_edge('agent_change_analyst', lens)
        g.add_edge(lenses, 'agent_obligation_writer')
        g.add_edge('agent_obligation_writer', 'validate')
        g.add_edge('validate', 'speculation')
        g.add_edge('speculation', 'publish')
        g.add_edge('publish', END)
        return g.compile()

    def run(self) -> str:
        """Runs (or resumes) the evaluation. Returns how it ended: PUBLISHED, FAILED:<code> or STOPPED."""
        try:
            self.graph().invoke({'done': []})
            return 'PUBLISHED'
        except EvaluationGone:
            Progress(self.d.backend, self.r.evaluation_id).event('STOPPED', 'Stopped: the evaluation is no longer open (cancelled, superseded or frozen).')
            return 'STOPPED'
        except StepFailed as failed:
            try:
                Progress(self.d.backend, self.r.evaluation_id).set_status('FAILED', f'{failed.step} failed after 3 attempts. Evaluate again.',
                                                                          failure_code=failed.code if failed.code.isupper() else 'STEP_FAILED')
            except EvaluationGone:
                return 'STOPPED'
            return f'FAILED:{failed.code}'
        finally:
            remove_checkout(self.checkout_dir)
