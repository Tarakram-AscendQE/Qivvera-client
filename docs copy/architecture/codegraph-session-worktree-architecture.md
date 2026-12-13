# CodeGraph in the session worktree

How myDiya's agents index a session's git worktree with [codegraph](https://github.com/colbymchenry/codegraph), query it through two LangChain tools, and keep the index current. It also covers `bdd_steps`, a third tool that matches BDD steps to their step definitions, which codegraph can't do ([§8](#8-test-frameworks-codegraph-doesnt-model)).

> **Scope and status.** This describes the working tree of branch `feature/gayathri-mysdet-orchestrator` on 2026-10-14, **including uncommitted changes** to `code_graph_tools.py`, the myGenie/myAstra agent builders, mySDET's `repo_provisioning.py` and `git_checkpoint.py`, the git-manager `routes.py`, and `factory.py`. It also covers the new, uncommitted `bdd_steps_tool.py` ([§8](#8-test-frameworks-codegraph-doesnt-model)), which adds the `gherkin-official` and `cucumber-expressions` dependencies to `requirements.txt` and `requirements-lock.txt`. On 2026-10-14 it replaced the broader `explore_tests` layer (BDD, TestNG and Playwright Test analyzers, about 3,900 lines), which was cut back to the one link agents can't work out themselves. Line numbers refer to that tree. The code pins codegraph **1.6.0**, which the development host runs again since 2026-10-12 (it was on **1.6.2** for part of that day). Where the two behave differently, both are described (see [§7](#7-gaps-and-recommendations)).

**In one paragraph:** when the mySDET workflow first needs the repository, it creates a per-session git worktree on the server and, right after creating it, starts indexing it in the background: from a copy of the repository's last index plus a `codegraph sync` when one exists, otherwise with a full `codegraph init`. Each agent stage that searches source code (four myGenie stages, two myAstra specialists) gets two tools, `explore_code_graph` and `read_code_skeleton`. They wrap codegraph's `codegraph_explore` and `codegraph_node` MCP tools. Each stage starts its own `codegraph serve --mcp` process pinned to the worktree. Before that server starts, the index is completed, synced with the files on disk, and the worktree is set up so git ignores `.codegraph/` and re-syncs the index after pulls. Next to those two tools, the same stages get `bdd_steps` when the worktree has `.feature` files (and isn't Karate). It reads the files directly, with no index and no server, and tells the agent which step definition Cucumber runs for a step's text, or that none or several match; then it hands off to `read_code_skeleton`. Other test-framework links (Playwright titles, TestNG data providers, `testng.xml`) are left to the agents' grep and read_file, guided by a short prompt note. myVega never uses either, because its file tools read the user's own machine, not this worktree.

---

## 1. Components and file mapping

Paths are relative to `mydiya-agents/`.

### Worktree provisioning

| Step | File | Symbol |
|---|---|---|
| Provision before a child delegation (`task()`) | [`mainOrchestrator/middleware.py`](../../mydiya-agents/mainOrchestrator/middleware.py#L105) | `_ensure_workspace` (L105), called from `RequirementsGateMiddleware.awrap_tool_call` (L751) |
| Provision before a validation step | [`mainOrchestrator/loop_dispatch.py`](../../mydiya-agents/mainOrchestrator/loop_dispatch.py#L95) | `provision_if_possible` (L95), called from `workflow_middleware.py` L795 |
| myVega copying run artifacts | [`agents/myVega/myvega.py`](../../mydiya-agents/agents/myVega/myvega.py#L3523) | `_copy_run_artifacts` (L3523) |
| Resolve or create the worktree | [`mainOrchestrator/repo_provisioning.py`](../../mydiya-agents/mainOrchestrator/repo_provisioning.py#L136) | `ensure_playwright_project_path` (L136) → `_provision_sync` (L98) |
| **Start indexing** | same file | `start_code_graph_indexing(path)` (L132), right after `create_session_worktree` returns: on every worktree creation or re-sync, whichever agent provisioned it (myVega included) |
| Session identity | same file | `worktree_session_id` (L78): `<session_id_io>_t<sha1(thread_id)[:10]>` |
| Bare clone, then worktree | [`agents/shared/tools/git_manager/git_ops.py`](../../mydiya-agents/agents/shared/tools/git_manager/git_ops.py#L425) | `clone_bare_repo` (L265), `create_session_worktree` (L425) |
| On-disk layout | [`git_manager/config.py`](../../mydiya-agents/agents/shared/tools/git_manager/config.py#L21) / `git_ops.py` | `BASE_DIR` = `agents/scm_workspace` or `GIT_MANAGER_BASE_DIR` (L21); `worktree_path` (L164); `session_branch_name` (L176) |
| myGenie run on its own (not via mySDET) | [`agents/myGenie/src/workflows/orchestrator.py`](../../mydiya-agents/agents/myGenie/src/workflows/orchestrator.py#L2186) | `repo_manager_node` (L2186) calls `start_code_graph_indexing` (L2286). In a mySDET workflow this is a no-op: worktree creation already started it |
| Per-agent testing page (api_gateway) | [`git_manager/routes.py`](../../mydiya-agents/agents/shared/tools/git_manager/routes.py#L109) | `POST /worktree/create` starts indexing too (L141), imported lazily and guarded so the code graph can never fail the route |

A worktree lives at `scm_workspace/worktrees/<project_id>/0/<user_id>/<session_id>_t<thread>`, on branch `<base>-chat_session-<session_id>_t<thread>`, checked out from the bare clone `scm_workspace/repos/<project_id>/0/<repo>.git`.

### Indexing, server and tools: [`agents/shared/utils/code_graph_tools.py`](../../mydiya-agents/agents/shared/utils/code_graph_tools.py)

| Concern | Symbols (line) |
|---|---|
| Background index | `start_code_graph_indexing` (910), `_start_index_run` (677), `_settle_when_done` (736), `_reap_index_runs` (893) |
| Reuse across sessions | `_base_index_dir` (574), `_publish_base_index` (587), `_seed_source` (619) |
| Index readiness | `_ensure_indexed` (438), `_await_index_run` (765), `_settle_index_run`/`_decide_index_run` (786/799), `_index_complete` + marker `mygenie-index-complete` (493/490), `_live_lock_holder` (505) |
| Failure memory | `_repo_identity` (533), `_remembered_failure` (639), `_remember_failure` (663), `_discard_partial_index` (949) |
| Git-side setup | `_prepare_checkout` (1067) = `_exclude_from_git` (969) + `_install_git_hooks` (1021, script `_hook_script` 1006) |
| Freshness | `_sync_index` (1084), which logs `_sync_summary` (1077) |
| MCP server config | `_codegraph_mcp_config` (381), `_codegraph_env` (367), `_catchup_wait_ms` (313) |
| Tools | `build_code_graph_tools` (1135) → `_call` (1195) → `_query` (1163); `explore_code_graph` (1231), `read_code_skeleton` (1284); `_extract_text` (390), `_agent_tool_names` (416), `_explore_map` (422) |
| Cleanup | `close_code_graph_clients` (1507), `_close_client` (1544), `_close_other_clients` (1571), `_force_kill_codegraph` (1477), `_find_codegraph_pids` (1401), `CodeGraphCleanupMiddleware` (1588) |
| Prompt text | `CODE_GRAPH_UNAVAILABLE_NOTE` (250), `TEST_FRAMEWORK_NOTE` (258), `code_graph_prompt_note` (1605) |

The MCP client is [`LazyMcpClient`](../../mydiya-agents/agents/shared/infrastructure/lazy_mcp_client.py#L171) (`get_tools` L200, `invoke_with_recovery` L270, `aclose` L359).

### BDD step matching: [`agents/shared/utils/bdd_steps_tool.py`](../../mydiya-agents/agents/shared/utils/bdd_steps_tool.py)

| Concern | Symbols (line) |
|---|---|
| Tool | `build_bdd_step_tools` (605) → `bdd_steps` (627) → `_answer` (590), which dispatches to `_step_answer` (517) or `_feature_answer` (553); `bdd_steps_prompt_note` (670) |
| Parse cache | `_suite` (456): one `_Suite` (385) per repository, an LRU of 8, shared by every stage's tool set. `_Suite.load` re-lists the checkout (`_list_files`, 358) and re-parses only files whose mtime or size changed |
| Parsing | `_parse_feature` (179, Cucumber's Gherkin parser and pickles); `_parse_java` (245), `_parse_js` (262) for step definitions and parameter types; `_depends_on_karate` (288) |
| Matching | `Matcher` (295): Cucumber Expressions and regexes compiled with `cucumber-expressions`; `_resolution` (495) |

### Which agents get the tools

| Agent | Where the tools are attached | Files root | Server closed by |
|---|---|---|---|
| myGenie `repo_intelligence` | [`repo_intelligence_agent.py`](../../mydiya-agents/agents/myGenie/src/agents/repo_intelligence_agent.py#L195) `_build_tools` (L215–229) | `/workspace/` | `repo_intelligence_node` `finally` ([orchestrator.py](../../mydiya-agents/agents/myGenie/src/workflows/orchestrator.py#L2745) L2745) |
| myGenie `code_generator` | [`code_agent.py`](../../mydiya-agents/agents/myGenie/src/agents/code_agent.py#L739) `build_code_generator_subagent` (L752–764) | `/workspace/` | `code_generator_node` `finally` (L3458) |
| myGenie `repo_task` | [`repo_task_agent.py`](../../mydiya-agents/agents/myGenie/src/agents/repo_task_agent.py#L228) (L250–273) | `/workspace/` | `repo_task_node` `finally` (L2933) |
| myGenie `repair` | [`repair_agent.py`](../../mydiya-agents/agents/myGenie/src/agents/repair_agent.py#L313) (L326–345) | `/workspace/` | `repair_node` `finally` (L3079) |
| myAstra `rca-specialist`, `locator-healer` | [`agent_factory.py`](../../mydiya-agents/agents/myAstraOrchestrator/src/orchestration/agent_factory.py#L73) (L73–79) → `delegation/registry.py` → `rca/agent.py` L40, `locator_healer/agent.py` L47. One tool set shared by both | `/` | `CodeGraphCleanupMiddleware` (agent_factory L135), when the myAstra run finishes |
| myAstra `report-reader`, orchestrator | not attached: they read test reports, which codegraph doesn't index | — | — |
| myVega | **never**: `VegaRemoteBackend` ([myvega.py L3757](../../mydiya-agents/agents/myVega/myvega.py#L3757)) reads the user's own checkout over their CLI, not this worktree | — | — |

Each agent in this table also gets `bdd_steps` when its checkout has `.feature` files and isn't a Karate project ([§8](#8-test-frameworks-codegraph-doesnt-model)).
- **myGenie stages:** `build_bdd_step_tools(repo_path)` runs right after `build_code_graph_tools` in the line ranges above. `TEST_FRAMEWORK_NOTE` and `bdd_steps_prompt_note(tools)` are appended to the stage's prompt, before `CODE_GRAPH_UNAVAILABLE_NOTE`.
- **myAstra:** its result is added to the same `code_graph_tools` list in `agent_factory.py`. rca and locator-healer append `bdd_steps_prompt_note(code_graph_tools, "/")` to their prompts; `code_graph_prompt_note` carries `TEST_FRAMEWORK_NOTE` for them.
- **Nothing to close:** the tool starts no process, so there is no cleanup step for it.

An agent gets the tools only when `code_graph_available(repo_path)` (L324) is true, meaning the checkout is a directory on this server. A CLI-workspace session (`cli-workspace://…`, files on the user's machine) gets none; its prompt gets `CODE_GRAPH_UNAVAILABLE_NOTE` instead. myAstra additionally requires `project_configured(state)` ([workspace.py L61](../../mydiya-agents/agents/myAstraOrchestrator/src/runtime/workspace.py#L61)), because `resolve_workspace` falls back to the server's own working directory (L145) when no project is set, and that must never be indexed.

### How a result reaches the model

`codegraph serve` returns MCP text content → `_extract_text` joins the text blocks (L390) and `_agent_tool_names` rewrites codegraph's own tool names (`codegraph_explore`, `codegraph_node`) to the ones the agents have → the tool returns a string → LangChain wraps it in a `ToolMessage` → [`LiteLLMChatModel._convert_messages`](../../mydiya-agents/agents/shared/llm/factory.py#L199) sends it as `{"role": "tool", "content": <text>}`. Failures never raise into the agent: the tools return `"… failed, fall back to ls/glob/grep: <reason>"` instead (L1281, L1390). `bdd_steps` does the same: `"bdd_steps failed, fall back to grep/read_file: <reason>"`.

---

## 2. Architecture

```mermaid
flowchart LR
  subgraph SDET["mySDET workflow (mainOrchestrator)"]
    RG["RequirementsGateMiddleware._ensure_workspace"]
    LD["loop_dispatch.provision_if_possible"]
  end
  RP["repo_provisioning._provision_sync"]
  subgraph GIT["git_manager.git_ops"]
    BARE["bare clone: repos/PROJECT/0/REPO.git (hooks, info/exclude, failure marker, base index)"]
    WT["session worktree: worktrees/PROJECT/0/USER/SESSION_tTHREAD"]
  end
  subgraph CGT["shared/utils/code_graph_tools.py"]
    START["start_code_graph_indexing"]
    TOOLS["build_code_graph_tools: explore_code_graph, read_code_skeleton"]
    CALL["_call: ensure index, take over, prepare, sync, query"]
  end
  ET["bdd_steps (bdd_steps_tool.py): matches .feature steps to step definitions, reads worktree files, no index"]
  INIT["seed: copy base index + codegraph sync, or codegraph init --yes (background)"]
  SYNC["codegraph sync"]
  SRV["codegraph serve --mcp --path WORKTREE (one per stage)"]
  IDX[("WORKTREE/.codegraph/codegraph.db")]
  subgraph AGENTS["Agents"]
    MG["myGenie: repo_intelligence, code_generator, repo_task, repair"]
    MA["myAstra: rca-specialist, locator-healer"]
  end
  LLM["LiteLLMChatModel"]

  RG --> RP
  LD --> RP
  RP --> BARE
  RP --> WT
  RP --> START
  START --> INIT
  BARE -. "base index" .-> INIT
  INIT --> IDX
  IDX -. "publish on completion" .-> BARE
  BARE -. "post-merge / post-checkout / post-rewrite hooks" .-> SYNC
  SYNC --> IDX
  MG --> TOOLS
  MA --> TOOLS
  TOOLS --> CALL
  CALL --> SYNC
  CALL -- "LazyMcpClient (stdio)" --> SRV
  SRV --> IDX
  SRV -- "file watcher" --> WT
  CALL -- "text result" --> LLM
  MG --> ET
  MA --> ET
  ET -- "lists + parses changed files" --> WT
  ET -- "text result (hands off to read_code_skeleton)" --> LLM
```

---

## 3. End-to-end workflow

1. **Worktree creation.** At the workflow's first delegation (`_ensure_workspace`), or first validation (`provision_if_possible`), `_provision_sync` runs in a worker thread. It calls `clone_bare_repo` (an existing clone is fine), then `create_session_worktree`. That fetches and either creates the worktree with `git worktree add -b <session branch>`, or, if it already exists, merges the latest base branch into it (L470).
2. **Index start.** Right after `create_session_worktree` returns, `_provision_sync` calls `start_code_graph_indexing(path)` (L132), whichever agent's provisioning created the worktree. A delegation to an existing worktree doesn't start it again. `start_code_graph_indexing` never raises and never blocks:
   - It skips non-directories and repositories whose indexing failed within the last `MYGENIE_CODEGRAPH_INDEX_FAILURE_TTL_SECONDS` (default 3600).
   - An already-complete index only gets `_prepare_checkout`.
   - Otherwise `_start_index_run` first runs `_prepare_checkout`: it adds `.codegraph/` to the bare repo's `info/exclude`, and installs the re-sync hooks in the bare repo's `hooks/`, which covers every worktree of that repository.
   - It then starts one background process. If the repository has a base index for the installed codegraph version, the process copies it into `.codegraph/` and runs `codegraph sync`; otherwise it runs `codegraph init --yes <worktree>`.
   - A `_settle_when_done` thread waits for that process, killing it at `MYGENIE_CODEGRAPH_INDEX_TIMEOUT_SECONDS` (default 300). On success it writes `.codegraph/mygenie-index-complete` and publishes the index as the repository's base: always after a full init, after a seed only once the base is older than 24 h. A failed init is recorded in `<bare>.git/mygenie-codegraph-index-failed.json`. A failed seed is not: that worktree falls back to a full init.
3. **Agent build.** The stage builds its agent. If the checkout is on this server:
   - `build_code_graph_tools(worktree, run_id=…)` creates one `LazyMcpClient` (no process yet), registers it under `run_id`, and returns the two tools.
   - `build_bdd_step_tools(worktree)` lists the worktree and parses its `.feature` files and step definitions. It returns `bdd_steps` when there are `.feature` files and the project isn't Karate, otherwise `[]`. The worktree's parse cache is shared with earlier stages' tool sets, so only changed files are parsed again.
4. **First code-graph tool call → `_call`** (L1195), under a per-tool-set `asyncio.Lock`:
   1. A cached index error from earlier in this stage fails fast.
   2. `_ensure_indexed` waits for this process's init, or for another process holding `codegraph.lock`, up to the index timeout. It rebuilds an index without the marker (a crashed or foreign init) and gives up after two inits.
   3. It re-registers the client if a cleanup or takeover closed it.
   4. `_close_other_clients` closes any other server this process started on the same worktree ("one server per checkout").
   5. `_prepare_checkout` runs again, for indexes built elsewhere.
   6. `_sync_index` runs `codegraph sync` (best-effort, never fatal), so files written since the index was built are included **before** the server opens it. It logs what it changed (`codegraph_mcp synced … changes=Synced 2 changed files; Added: 1, Modified: 1 …`).
   7. The first query is then sent while still holding the lock.
5. **Server start.** `LazyMcpClient.get_tools` spawns `codegraph serve --mcp --path <worktree>` over stdio with:
   - `CODEGRAPH_MCP_TOOLS=codegraph_explore,codegraph_node`
   - `CODEGRAPH_NO_DAEMON=1` (direct mode: one process per client, no shared daemon)
   - `CODEGRAPH_CATCHUP_GATE_TIMEOUT_MS=min(20 s, query timeout / 2)`
   - `DO_NOT_TRACK=1`, `CODEGRAPH_NO_UPDATE_CHECK=1`
   - an owner token used to find this exact process for cleanup

   The server resolves its project, starts a file watcher (2,000 ms debounce, `sync/watcher.js` L329 in 1.6.2) and runs a catch-up sync.
6. **Query.** `invoke_with_recovery` calls the MCP tool with a timeout of `MYGENIE_CODEGRAPH_QUERY_TIMEOUT_SECONDS` (default 60). It reconnects and retries once if the session is dead. Later calls skip steps 4.2–4.7 except the cheap `_ensure_indexed` check.
7. **Retrieval and dependency traversal** happen inside codegraph ([§4](#4-tool-internals)); the agent receives plain text. A `bdd_steps` call needs none of steps 4–6:
   - it runs in a worker thread, under the checkout's lock;
   - it re-lists the worktree and re-parses only changed files;
   - it matches with Cucumber's own libraries ([§8](#8-test-frameworks-codegraph-doesnt-model)), so a file written a moment ago is already in the answer.
8. **Code modification.** Agents edit through their file tools. Before `edit_file`, myGenie's prompts require reading the region's current text, with `read_file` *or* `read_code_skeleton` in file mode, which returns the same on-disk lines. They must never copy from explore output, which can skip lines. While the server runs, its watcher indexes those writes.
9. **Validation** is outside codegraph: myGenie `code_generator` runs `validate_code` (syntax); mySDET's loop commits and pushes (`publish_for_validation`); myVega runs the tests on the user's machine; failures go to myAstra and then myGenie `repair`.
10. **Cleanup.**
    - myGenie stage nodes call `close_code_graph_clients(run_id)` in `finally`, on success, failure and HITL interrupt alike. It calls `aclose()`, then force-kills the server found through `/proc` by `--path` plus owner token, because `aclose()` alone does not stop the process when called from a different asyncio task.
    - myAstra closes its servers in `CodeGraphCleanupMiddleware.aafter_agent`.
    - A run paused for a human is reclaimed by the next tool set's takeover (step 4.4) or, if the host dies, by codegraph's own parent-process watchdog.

```mermaid
sequenceDiagram
  autonumber
  participant SDET as mySDET middleware
  participant PROV as repo_provisioning
  participant GIT as git_ops
  participant CGT as code_graph_tools
  participant AG as Agent (LLM)
  participant MCP as LazyMcpClient
  participant SRV as codegraph serve
  participant DB as .codegraph DB

  SDET->>PROV: ensure_playwright_project_path(state)
  PROV->>GIT: clone_bare_repo + create_session_worktree
  PROV->>CGT: start_code_graph_indexing(worktree)
  CGT->>GIT: info/exclude + install hooks
  CGT-->>DB: seed from base + sync, or init (background)
  CGT-->>GIT: marker, then publish base index
  Note over AG: stage builds its tools (no process yet)
  AG->>CGT: explore_code_graph(query)
  CGT->>CGT: _ensure_indexed (wait or rebuild)
  CGT->>CGT: _close_other_clients(worktree)
  CGT->>DB: codegraph sync (logs changes)
  CGT->>MCP: invoke_with_recovery(codegraph_explore)
  MCP->>SRV: spawn serve --mcp --path worktree
  SRV->>DB: open, catch-up sync, watch files
  SRV-->>MCP: markdown text
  MCP-->>AG: tool result text
  AG->>AG: read_file region, edit_file
  SRV->>DB: watcher re-indexes the edit
  Note over SDET: stage ends: close_code_graph_clients(run_id)
```

---

## 4. Tool internals

Both tools are thin wrappers. They add guidance to the schema, normalize arguments, and serialize first use; retrieval itself is codegraph's.

### `explore_code_graph` → `codegraph_explore`

| Wrapper arg | MCP arg | Effect |
|---|---|---|
| `query` | `query` | Symbol names, file names or short code terms ("AddEmployee addEmployee PIM-13.spec.ts"); a natural-language question also works. |
| `max_files` | `maxFiles` (default 12) | Sent only if > 0. Limits how many files' source is included; it does **not** shorten each file. |
| `include_source` | — (wrapper only) | Default true. False runs the same query and drops the verbatim source blocks (`_explore_map`, L422): flow, blast radius and each file's symbol list remain. |
| — | `projectPath` | **Not exposed** ([§5](#5-session-worktree-and-index-lifecycle)). |

It returns markdown with these sections:
- a **Flow** (call path among the matched symbols)
- a **Blast radius** (each symbol's callers and the tests that reach it)
- **Source** grouped by file, verbatim and re-read from disk on each call
- lower-ranked files reduced to signature-only skeletons
- a "Not shown above" list of further symbols

Measured on the 33-file AscendqeHRM test repo, the output was **12–16k characters per call**, whether the query was a question or a list of names, and with `max_files=3`. codegraph caps it at 15,000 characters itself (`MAX_OUTPUT_LENGTH`) and has no setting to lower that. With `include_source=false` the same results came to **2.1–2.6k characters** (80–88% smaller). Use the full form to understand a flow, the map form to survey an area, then `read_code_skeleton` for the symbols that matter.

### `read_code_skeleton` → `codegraph_node`

| Mode | Wrapper args sent | Returns |
|---|---|---|
| FILE | `file` (+ `offset`, `limit`, or `symbols_only`) | The file's on-disk text with line numbers plus "used by N files"; or with `symbols_only`, its symbol map |
| SYMBOL | `symbol` (+ `file`, `line`, `include_code`) | Location, signature, caller/callee trail, and the body if `include_code` |

Normalization (L1360–1384):
- With neither `file` nor `symbol`, it returns an instruction without calling the server.
- Arguments that don't belong to the chosen mode are dropped.
- `offset < 1` becomes 1, because codegraph's offset is 1-based and `read_file`'s is 0-based.
- `limit ≤ 0` is dropped.

Verified behavior on the same test repo (codegraph CLI, identical output to the MCP tool):

| Call | Result |
|---|---|
| `symbol=addEmployee` (unpinned) | 2 definitions (a fixture property in `page.fixture.ts:29` and the method in `Pim13Page.ts:98`), 1,074 chars |
| `symbol=addEmployee, file=Pim13Page.ts` | 1 definition with body and trail (`Calls → openAddEmployee, fill, click`; `Called by ← PIM-13.spec.ts`), 795 chars |
| `file=src/pages/Pim13Page.ts, offset=94, limit=12` | 12 numbered lines + "used by 3 files", 745 chars |
| `file=…Pim13Page.ts, symbols_only` | 32 symbols with lines, 2,573 chars |
| `file=tests/PIM-13.spec.ts, symbols_only` | "0 symbols": spec files have no indexed symbols. Read the spec in file mode, or grep the test's title |
| `file=login.spec.ts` | List of the 2 matching paths (`tests/` and `tests/api/`) instead of a file |
| `file=package.json` | "No indexed file matches"; configs and docs must be read with `read_file` |

### When agents use which

The tool descriptions (as the model sees them; dedented, with myAstra's `/` root substituted, L1391–1396) and the stage prompts give the same rules:
- **`explore_code_graph`:** call it first, once per area, and treat the source it shows as already read.
- **`read_code_skeleton`:** use it for one symbol (`symbol` + `file`), for a file's declarations (`symbols_only`), or *instead of* `read_file` for any source file.
- **`read_file`:** use it for configs, docs, `.feature` files, `testng.xml` and test data.
- **`bdd_steps`:** in a BDD repository, call it with `step=` before writing a new step definition, and reuse the one it finds. For a failing or newly written `.feature`, call it with `feature=<path>:<line>`. It hands off to `read_code_skeleton` for the code.
- **Other test-framework links** (`TEST_FRAMEWORK_NOTE`): find a Playwright test by grepping its title or from the stack trace's line; find a TestNG data provider by grepping `@DataProvider(name = "x")`, or a method named `x`; read `testng.xml` for what runs.
- **Before an edit:** read the region's current text with `read_file` or `read_code_skeleton` file mode (both return the on-disk lines); never copy from explore output.

---

## 5. Session worktree and index lifecycle

**Where the index lives**

| Path | Written by | Purpose |
|---|---|---|
| `<worktree>/.codegraph/codegraph.db` (+ `-wal`, `-shm`) | codegraph | The SQLite index (≈1 MB for 33 files; 126 MB for a 2,094-file repo) |
| `<worktree>/.codegraph/.gitignore` | codegraph | Ignores everything except itself, so on its own it is **not** enough to keep `.codegraph/` out of `git add -A` |
| `<worktree>/.codegraph/mygenie-index-complete` | `_decide_index_run` | "An init of ours finished this index"; anything else is discarded and rebuilt |
| `<worktree>/.codegraph/codegraph.lock`, `writer.pid` | codegraph | Index lock (init/sync); direct-mode writer lock (1.6.2) |
| `<bare>.git/info/exclude` → `.codegraph/` | `_exclude_from_git` | Keeps the index out of every commit path |
| `<bare>.git/hooks/post-merge`, `post-checkout`, `post-rewrite` | `_install_git_hooks` | Background `codegraph sync` after git rewrites the files (only if the marker exists; a foreign hook is left alone) |
| `<bare>.git/mygenie-codegraph-index-failed.json` | `_remember_failure` | Shared across worktrees and restarts; suppresses re-indexing for 1 h |
| `<bare>.git/mygenie-codegraph-base-<version>/` | `_publish_base_index` | The repository's base index: a copy of the last completed index (minus lock, pid and marker files), swapped in atomically; one per installed codegraph version |

**`projectPath` resolution.** The wrapper never sends `projectPath`, so codegraph uses its default project. That comes from `--path <worktree>` via an up-walk to the nearest `.codegraph/` at or above that path (`resolveServerRoot`, codegraph `dist/directory.js` L544). `_ensure_indexed` guarantees `<worktree>/.codegraph/` exists and is complete before any server starts, so the up-walk stops at the worktree. Neither `mydiya-agents/` nor the repository root has a `.codegraph/` today (checked). Exposing `projectPath` would let an agent query any other indexed checkout on the server, including another session's or tenant's, so it is deliberately omitted.

**Reuse across sessions.** Each (session, thread) gets its own worktree, but not its own full index build. The first session to index a repository publishes its index as the repository's base. Every later worktree of that repository is seeded from it: a copy of the base plus `codegraph sync`, which re-parses only files whose content changed. A seed that fails is not recorded as a failure; that worktree runs a full init instead (tested with a sync that exits 1). The same thread re-provisioned reuses its worktree and complete index; `create_session_worktree` merges the base branch in, and the `post-merge` hook syncs it.

**Keeping the index current**

| Event | What updates the index | When |
|---|---|---|
| Agent writes a file while a server runs | codegraph file watcher | After the 2,000 ms debounce |
| Files changed while no server ran (e.g. the previous stage's writes) | `_sync_index` in `_call`, which logs what changed | Before the stage's server starts |
| Pull, merge, branch switch, rebase in the worktree | git hooks → `codegraph sync` in the background | Right after the git command |
| `git stash`, `git reset --hard` (no git hook fires) | `_sync_index` at the next stage start, or the watcher if a server is running | Next stage |
| Server open after a gap | codegraph catch-up sync + gate | **1.6.0:** gates only the server's *first* call. **1.6.2:** gates every call until the reconcile settles (`dist/mcp/tools.js` L1715, L2452). Capped at 20 s |

**Measured costs** (development host, a 2,094-file snapshot of this repository): full `codegraph init` **25.4 s, 2.4 GB peak RSS**. Copying an existing index into a fresh checkout (all mtimes new) and running `codegraph sync`, which is what seeding does: **1.4 s, 0.2 GB**. A sync with one real change: 2.0 s. Sync skips files whose size and mtime match, and re-parses only files whose content hash changed (`dist/extraction/index.js` L3184–3192).

---

## 6. Worked example: a repair run (observed)

LangSmith thread `9ccee1bf-100d-4810-989f-093e9d127bf0`, 2026-10-12 UTC (traces `01a12f0c…`, `01a12f15…`, `01a12f1a…`). It ran **before** today's freshness and provisioning changes, which is why step 3 shows a stale result.

1. **07:39:33** — myGenie `repo_manager_node` (deferred mode) started `codegraph init` on the 33-file worktree. **07:40:52–07:41:19** — `code_generator` (no code-graph tools at the time) wrote `src/pages/Pim13Page.ts` and `tests/PIM-13.spec.ts`; no server was running, so the index did not see them.
2. Validation failed twice: "Employee Id already exists", then "Should not exceed 10 characters". myAstra proposed `` `0333${Date.now().toString().slice(-6)}` ``.
3. **07:51:45** — `repair`, understanding the code:
   - `read_code_skeleton(file="tests/PIM-13.spec.ts", include_code=true, offset=0, limit=120)` returned the current file, 1,380 chars. File mode reads disk, so it was correct.
   - `explore_code_graph("What does tests/PIM-13.spec.ts do for employee ID generation, and how is addEmployee implemented and used elsewhere?")` returned 16,287 chars **from the pre-generation index**. `Pim13Page.ts` was absent, and `page.fixture.ts`'s `Pages` type was at its pre-edit line 23 (24 after sync).
4. **07:51:46** — the agent re-searched what the graph missed: `read_file Pim13Page.ts`, `grep "addEmployee("`, `grep "Date.now"`, `read_file pim.spec.ts`. **07:51:50** — `submit_repair_plan` (verdict `accepted`), then human approval.
5. **07:53:42** — modify: `read_file /workspace/tests/PIM-13.spec.ts` (offset 8, limit 8), then **07:53:44** `edit_file` replacing line 12.
6. **07:54:25** — validate: mySDET published the change; myVega ran `npx playwright test tests/PIM-13.spec.ts` → **1 passed, 0 failed** (20.6 s).

**The same steps under the current code:**
- `code_generator` has the tools, and the index starts as soon as the worktree is created, seeded from the repository's base index when there is one.
- At `repair`'s first call, `_sync_index` adds the two generated files before its server opens.
- Re-running the identical explore on a synced copy put `addEmployee (src/pages/Pim13Page.ts:98) → fill → waitForElement` first, with blast radius `addEmployee — 1 caller; tests: tests/PIM-13.spec.ts` (12.9k chars).
- `read_code_skeleton(symbol="addEmployee", file="Pim13Page.ts")` answers "how is it implemented and who calls it" in 795 chars.
- Under the wrapper's normalization, `include_code` and the 0 offset in step 3's call are now dropped and clamped to 1, respectively.

---

## 7. Gaps and recommendations

### Status of the confirmed gaps

| # | Gap | Status | What changed, and the evidence |
|---|---|---|---|
| C1 | **Version drift**: the host ran 1.6.2; the code and `scripts/install-codegraph.sh` pin 1.6.0 (`_TESTED_CODEGRAPH_VERSION`, L239) | **Fixed** | Host reinstalled to 1.6.0 with the install script. codegraph's update check only prints a notice (`dist/upgrade/update-check.js`); the 1.6.2 install needed an explicit `codegraph upgrade` or installer run (source unknown). Every `codegraph` CLI call in `tests/test_code_graph_tools.py` now uses `_CLI_ENV` (`DO_NOT_TRACK`, `CODEGRAPH_NO_UPDATE_CHECK`), so test runs no longer check for updates or queue telemetry |
| C2 | **No index reuse across sessions** | **Fixed** | Per-repository base index + seeding ([§5](#5-session-worktree-and-index-lifecycle)): measured 25.4 s / 2.4 GB → 1.4 s / 0.2 GB on a 2,094-file repository. Tests: `test_a_new_worktree_is_seeded_from_its_repositorys_base_index`, `test_a_failed_seed_falls_back_to_a_full_index_and_is_not_a_repository_failure`, and the real-binary `test_a_second_worktree_reuses_the_first_ones_index_and_sees_its_own_files` |
| C3 | **REST worktree route didn't index** | **Fixed** | `routes.py` L141. Test: `test_the_git_manager_worktree_route_starts_indexing` |
| C4 | **Sessions that only run myVega build an index nothing reads** | **Accepted by design** | Indexing deliberately starts right after every worktree creation, so the index is ready before whichever agent needs it, including a myAstra hand-off after myVega. With seeding (C2), that costs about a copy plus a sync per session. Tests in `tests/test_repo_provisioning.py` pin it: creation and re-sync index; a delegation to an existing worktree doesn't |
| C5 | **`.codegraph/.gitignore` committed on a session branch** | **Prevented; the existing commit is still open** | `git_checkpoint.ARTIFACT_EXCLUDES` (L64) and `_is_artifact` (L212) now list `/.codegraph/`, a second guard on the exact publish path that committed it. Commit `6b86e91` on `mysdet/automate-the-pim-13-employee-cre-3c63496ac6` (AscendqeHRM) still tracks the file; removing it needs a new commit and a push to that repository |
| C6 | **Stale live answer, cause unknown** | **Mitigated; cause still unknown** | `_sync_index` before every server start (deterministic test) and a serialized first query. Each pre-server sync now logs what it changed, the evidence a recurrence would need. Still not reproduced on 1.6.0: fresh with up to 1,501 changed files, a 1 ms catch-up wait, and parallel first calls |
| C7 | **Double reads before edits** | **Fixed** | myGenie's prompts and `edit_file` description accept `read_code_skeleton` file-mode output as the read before an edit. `deepagents` doesn't enforce read-before-edit in code, and file mode returns the current on-disk lines. Explore output is excluded because it can skip lines |
| C8 | **Large explore payloads** | **Mitigated** | `include_source=false` map mode (80–88% smaller), recommended for surveys in the prompts. codegraph's own tool names in results are rewritten to the agents' names. The default stays full source, codegraph's recommended single-call use, until traces show which works better |
| C9 | **An integration test passed with or without its fix** | **Fixed** | Renamed `test_parallel_first_calls_see_files_written_while_no_server_ran` and documented as a behavior check, not a regression guard. Making it fail without the fix didn't work: codegraph's own catch-up rescued it in 3 of 3 runs, even with a 1 ms wait and 300 extra files. The regression guard is `test_sync_brings_in_files_written_since_the_index_was_built`, which fails without the sync |
| C10 | **Test-framework links invisible to codegraph**: `.feature` files aren't indexed; JS step definitions and Playwright `test()` blocks are 0 symbols; TestNG data providers, dependencies and `testng.xml` are linked by name | **Fixed for BDD step matching; the rest left to the agents** | `bdd_steps` ([§8](#8-test-frameworks-codegraph-doesnt-model)) matches steps to definitions the way Cucumber does: 17 tests in `tests/test_bdd_steps_tool.py`, plus wiring tests in `test_repo_task_agent.py` and `test_mygenie_repair.py`. Playwright titles, TestNG data providers and `testng.xml` are one grep or read away, and myAstra's report parser already gives a failure's file and line, so `TEST_FRAMEWORK_NOTE` tells the agents how to find them instead of a parser doing it |

### Unverified risks

| # | Risk | Why it matters |
|---|---|---|
| U1 | A query within the watcher's 2,000 ms debounce after an edit may miss it | Agent reasons about pre-edit code |
| U2 | Hook-started `codegraph sync` while a 1.6.2 direct-mode server holds the writer lock | Unknown whether sync waits, fails or writes; the server's watcher should cover it either way |
| U3 | "One server per checkout" assumes agents take turns on a worktree (true today: serial delegation in mySDET and myAstra) | Concurrent use would make two tool sets repeatedly close each other's server |
| U4 | `CodeGraphCleanupMiddleware` only implements `aafter_agent` | A synchronous `invoke` of myAstra wouldn't close its server (takeover or watchdog still would) |
| U5 | If a worktree's `.codegraph/` vanished between `_ensure_indexed` and server start, the up-walk would look in parent directories | A parent `.codegraph/` (none today) would make the agent query the wrong codebase |
| U6 | Hooks store the codegraph path resolved at install time (`shutil.which`) | A moved binary silently disables the hook until the next indexing run rewrites it |
| U7 | Two processes publishing a base at once, or a seed copying while a publish swaps it in | A publish can be lost or a seed can fail. A failed seed falls back to a full init, so the cost is time, not correctness |
| U8 | Base drift and disk use | A seeded worktree republishes only when the base is older than 24 h (`MYGENIE_CODEGRAPH_BASE_REFRESH_SECONDS`); an old base on a fast-moving repository makes seeds slower. Each repository keeps one base per codegraph version, about the index's size (1 MB to 126 MB measured) |
| U9 | Seeding runs `sh -c 'mkdir … && cp -a … && exec codegraph sync …'` | Fine on Linux, Docker and macOS; not supported on a Windows host |
| U10 | `bdd_steps` finds step definitions by pattern (Gherkin parsing and matching use Cucumber's own libraries) | A step text built at run time, or a definition in Kotlin or another language, isn't found and shows as UNDEFINED. It ignores glue and step-folder scopes, so two projects defining the same text show as AMBIGUOUS; the output says to check the scope |
| U11 | `bdd_steps` has not run in a real agent session | Its tests pass, but whether code_generator calls `step=` before writing a step definition is unmeasured |
| U12 | `build_bdd_step_tools` parses the worktree's `.java` and JS/TS files when a stage is built, even if the stage never calls the tool | Paid once per process per repository; later stages reuse the shared cache |

### Recommendations (priority order)

1. **Remove `.codegraph/.gitignore` from the PIM-13 session branch before its PR (C5).**
2. **Measure in LangSmith (C2, C7, C8):** seeded versus full index times; how often agents use `include_source=false`; and `read_file` calls on files a skeleton read already returned.
3. **Verify U1–U2 on 1.6.2** before moving the version pin.
4. **If a stale answer recurs (C6),** compare that stage's `codegraph_mcp synced … changes=` log line with the symbols the answer missed.
5. **Rebuild the agents image.** `gherkin-official` and `cucumber-expressions` are pinned in `requirements-lock.txt`, which the Dockerfile installs.
6. **Check `bdd_steps` in LangSmith (U11):** on a BDD seed repository, does code_generator call `bdd_steps(step=…)` before adding a step definition? Compare a run with and without it before adding any more test-framework parsing.

---

## 8. Test frameworks codegraph doesn't model

codegraph indexes code as code. Test frameworks also link code by text: a step's text, a provider's name in a string, an XML suite. Only one of those links needs a tool, BDD step matching. Agents handle the rest with grep and read_file.

### What codegraph has

Measured with the codegraph 1.6.0 CLI on scratch repositories, 2026-10-13:

| What | What codegraph has | What covers it |
|---|---|---|
| `.feature` files | Nothing: `codegraph node --file` answers "No indexed file matches" | `read_file`; `bdd_steps(feature=…)` for which definition runs each step |
| playwright-bdd / cucumber-js steps: `Given('…', async () => …)` | The file, with **0 symbols**. Anonymous callbacks get no node (`dist/extraction/tree-sitter.js` ~L1517) | `bdd_steps` maps each step to `file:line`; `read_code_skeleton` FILE mode reads it |
| Cucumber-JVM steps: `@Given("…") public void x()` | The method, with no link to its step text | `bdd_steps` maps steps to methods; `read_code_skeleton` SYMBOL mode gives the method's callers and callees |
| Karate features | Nothing; Karate steps are its own DSL, with no step definitions | `read_file` (`bdd_steps` isn't attached to Karate projects) |
| **Playwright Test** `test('…', async ({ pimPage }) => …)` | The spec, with **0 symbols**: no titles, describe blocks or hooks | The failure report's `spec_file` and `line_number`, or a grep for the title; `read_code_skeleton` FILE mode reads the body |
| **TestNG** `@Test` methods, `@BeforeMethod`, base classes | Indexed as Java methods and classes; `read_code_skeleton(symbol=…)` shows the `@Test(…)` attributes | codegraph for the code; a grep for `@DataProvider(name = "x")` (or a method named `x`) for a provider named in a string |
| `testng.xml` | Nothing useful | `read_file` |
| Test data (`.json`, `.csv`), `package.json`, `.md`, `.env` | Nothing | `read_file` |
| `.yml` / `.yaml` | The file, as a "configuration/data file" with no symbols | `read_code_skeleton` FILE mode, or `read_file` |

The `extensions` key in a project's `codegraph.json` can't fill these gaps. It only maps a new extension onto a grammar codegraph already ships.

A related ranking effect: explore deducts 15 points from files it classifies as tests or fixtures (`/tests/`, `*.spec.ts`, `/fixtures/`, …) unless the query contains "test" or "spec" (`dist/search/query-utils.js` L298–303). In a test repository this mostly moves page objects ahead of specs; adding "test" to a query brings specs forward.

### Why only BDD step matching gets a tool

From 2026-10-13 to 2026-10-14 this was a broader `explore_tests` layer: analyzers for BDD (with scopes, hooks, fixtures and Karate), TestNG and Playwright Test, about 3,900 lines and about 100 regexes over Java and TypeScript. It was cut back because most of it repeated what agents already do:
- identifying a framework and its files takes the agent one glance at `package.json` or `pom.xml`;
- myAstra's report parser (`capabilities/reports/parsing.py`) already gives a failure's `spec_file`, `line_number` and stack trace, and parses JUnit/TestNG XML;
- a TestNG data provider or a Playwright test title is one grep away.

A parser that guesses wrong is also worse than a grep, because agents trust tool output. The one link an agent can't check with grep is which definition Cucumber runs for a step's text: `{string}`, `{int}`, custom parameter types, regex definitions and Scenario Outline rows all change what matches. Getting that wrong means a duplicate definition, which Cucumber fails as AMBIGUOUS at run time and which costs a whole validate → heal cycle.

### `bdd_steps` ([`bdd_steps_tool.py`](../../mydiya-agents/agents/shared/utils/bdd_steps_tool.py))

| Call | Returns |
|---|---|
| `step="<text>"` (with or without its keyword) | The definition Cucumber runs for it (`file:line`, plus the method for Java), to reuse. AMBIGUOUS with every match, plus a note that separate projects' step folders may make only one of them apply. If nothing matches, the ≤5 closest definitions by shared words |
| `feature="<path>[:<line>]"` | Each step of the scenario at that line plus the Background (or of the whole feature) → `file:line`, UNDEFINED or AMBIGUOUS. An outline step that matches for only some Examples rows says how many rows are undefined |
| no arguments | Counts of feature files and step definitions, and how to ask |

- **Read from the files:**
  - Cucumber-JVM `@Given`…`@But` methods, Java-8 lambdas and `@ParameterType`;
  - cucumber-js / playwright-bdd step calls and decorators (strings are Cucumber Expressions, `/literals/` are regexes) and `defineParameterType`.

  Gherkin is parsed with Cucumber's own parser (`gherkin-official`, whose pickles expand an outline into one text per Examples row), and matched with `cucumber-expressions`. A parameter type used but defined nowhere in the scanned files still matches, flagged as approximate.
- **Skipped:**
  - playwright-bdd's generated specs (`*.feature.spec.*`, `.features-gen/`), which call steps but define none;
  - build output and dependencies (`node_modules`, `target`, `build`, …).
- **Where it's attached:** next to `build_code_graph_tools` at the same five places ([§1](#which-agents-get-the-tools)). It returns `[]` without `.feature` files or for a Karate project (a `karate-config.js` or a Karate dependency in a build file). It doesn't use codegraph's index, so it keeps working when codegraph fails.
- **No index:** each call lists the checkout (`git ls-files -co --exclude-standard`, or a directory walk outside git) and re-parses only changed files. A file an agent just wrote is in the next answer.
- **Not covered:**
  - glue and step-folder scopes, so the same text defined in two projects shows as AMBIGUOUS, with a note;
  - hooks, fixtures and converters;
  - mapping a playwright-bdd generated spec's line back to its feature. The generated spec contains the step texts, so an agent reads it directly.

### In the workflow

```mermaid
sequenceDiagram
  autonumber
  participant CG as myGenie code_generator
  participant BS as bdd_steps (reads files)
  participant MCP as codegraph MCP (index)
  participant RCA as myAstra rca

  CG->>BS: step='And I enter employee id "42"'
  BS-->>CG: steps/pim.steps.ts:4 -- reuse it
  CG->>BS: step='Then I see the error "Exists"'
  BS-->>CG: no match; closest definitions (or none)
  CG->>MCP: explore_code_graph("PimPage addEmployee error message")
  MCP-->>CG: PimPage source, call paths, blast radius
  CG->>CG: write the .feature and the one new step definition
  CG->>BS: feature='features/pim/add_employee.feature'
  BS-->>CG: every step resolves (no UNDEFINED / AMBIGUOUS)
  Note over RCA: later, on a BDD failure at add_employee.feature:6
  RCA->>BS: feature='features/pim/add_employee.feature:6'
  BS-->>RCA: line 6 AMBIGUOUS: steps/common.steps.ts:3, steps/pim.steps.ts:3
  RCA->>MCP: read_code_skeleton(file="steps/pim.steps.ts", offset=3)
```

The `feature=` answer in steps 11–12 is the real output on a scratch playwright-bdd repository, 2026-10-14.

---

## 9. How this document was validated

- **Call paths** were traced with codegraph itself (`codegraph node`/`callers` on a scratch copy of `mydiya-agents/`, 384 files, 7,828 symbols): for example, `start_code_graph_indexing ← _provision_sync, repo_manager_node`; `create_session_worktree ← _provision_sync, routes.create_session_worktree`; `close_code_graph_clients ← repo_intelligence_node, repo_task_node, repair_node, code_generator_node`.
- **Line numbers** were read from the working tree with `grep -n`, last on 2026-10-14, after `explore_tests` was replaced by `bdd_steps`.
- **codegraph behavior** comes from the 1.6.2 source as installed while this was written (`dist/mcp/engine.js`, `tools.js`, `index.js`, `directory.js`, `sync/watcher.js`, `extraction/index.js`). The 1.6.0 gate behavior was read from the 1.6.0 source before the host upgraded.
- **Measurements** are CLI runs on scratch copies, never inside a session worktree: tool outputs, init/sync timings, the writer lock, and stale-lock recovery.
- **Run behavior** comes from LangSmith traces on the thread above.
- **Tests:** after the gap fixes, the affected suites pass (350 tests, including real-binary codegraph tests on 1.6.0). The full suite shows 208 failed / 1,112 passed, with exactly the same failing files as before the fixes (pre-existing: `pytest_asyncio` and `docker` aren't installed, and some myHelm/mySDET tests are out of date with the code). `test_code_graph_tools.py` and the related suites also passed on 1.6.2 before the downgrade.
- **§8:**
  - **2026-10-13:** what codegraph indexes was measured with its 1.6.0 CLI (`files`, `node --file`, `node --symbols-only`, `query`) on scratch repositories containing `.feature` files, playwright-bdd and Cucumber-JVM steps, a TestNG suite, Playwright specs, `.yml`, `.json` and `.csv` files. The hand-off was checked on the TestNG and Playwright scratch repositories: `codegraph node <method> -f <file>` and `-f <spec> --offset`.
  - **2026-10-14:** `tests/test_bdd_steps_tool.py` (17 tests) runs `bdd_steps` on small Cucumber-JVM and playwright-bdd repositories. It covers:
    - Java annotations;
    - JS strings, template literals and regex literals;
    - custom and undefined parameter types;
    - UNDEFINED, AMBIGUOUS and partly undefined outline rows;
    - closest definitions;
    - freshness after a write;
    - which repositories (not TestNG, Playwright-only or Karate) and which agents get the tool.

    `test_repo_task_agent.py` checks that a TestNG-only or Playwright-only checkout doesn't get it.
  - **Results:** the related suites pass (201 tests, including `test_code_graph_tools.py`). The full suite gives 206 failed / 1,191 passed, all in the pre-existing myHelm/mySDET/router files.
- **Not validated:** the Mermaid diagrams were not rendered locally (no Mermaid CLI on the host), and no full agent run has executed since the latest changes.
