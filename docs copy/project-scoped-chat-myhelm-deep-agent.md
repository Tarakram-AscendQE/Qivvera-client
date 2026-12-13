# 1. Overview

**Project Scoped Chat** is a backend service and UI feature in the myDiya platform allowing users to ask natural language questions constrained to a specific project. It resolves security context, validates user authorization, and triggers an intelligent agent to query the database or perform semantic search (RAG) over the project's vector store.

**myHelm** is the autonomous retrieval agent responsible for understanding the user's intent within the scope of Project Scoped Chat, dynamically selecting between structured data retrieval (database) and unstructured semantic retrieval (RAG).

**Relationship:** Project Scoped Chat handles all authentication, authorization, and tenant isolation context, passing only a trusted payload to myHelm. myHelm processes the retrieval strategy autonomously as a Deep Agent, completely abstracted away from HTTP/SSE streaming, which Project Scoped Chat continues to manage.

---

# 2. Current Architecture

The implementation successfully uses the canonical Deep Agent architecture from this repository. 

```mermaid
graph TD
    User([USER]) --> |Prompt| Frontend
    Frontend --> |POST /chat-stream| Backend
    
    subgraph BACKEND
        Backend[Backend API] --> Auth[Authenticate]
        Auth --> Authorize[Authorize]
        Authorize --> Context[Load Project Context]
        Context --> Index[retrieval/index.ts]
        Index --> |ONE POST /myhelm/retrieve| Python
    end
    
    subgraph MYHELM DEEP AGENT
        Python[api_gateway.py] --> Loop[run_retrieval_loop]
        Loop --> Agent[create_deep_agent]
        Agent --> |ReAct Loop| LangGraph[LangGraph State]
        LangGraph --> LLM[LLM Reasoning]
        LLM --> |Tool Call| PythonTool[Python @tool]
        PythonTool --> |ToolMessage| Obs[Observation]
        Obs --> |Replan| LLM
        LLM --> |Final Answer| Output[Final Structured Result]
    end
    
    Output --> |JSON| Index
    Index --> |streamComposedAnswer| SSE[SSE Stream]
    SSE --> Frontend
    Frontend --> User
```

---

# 3. Project Scoped Chat Request Lifecycle

1. **Frontend Request:** User submits a chat message from the UI (`POST /api/v1/controller/project-scoped-chat/chat-stream`).
2. **Authentication:** Express middleware verifies the user's JWT token.
3. **Authorization:** Validates the user's explicit access to the specific project.
4. **Project Context Resolution:** Backend resolves `project_id`, `schema_name`, and metadata (`projectContext`).
5. **Document ID Resolution:** Determines `resolvedDocumentIds` for RAG constraints.
6. **Retrieval Configuration:** Resolves exactly one active vector configuration from the database.
7. **Deep Agent Routing:** `index.ts` checks `process.env.MYHELM_AGENT_MODE`. If `deep_agent`, it calls `callRetrieve()`.
8. **myHelm Execution:** Natively runs the ReAct loop inside Python over a single HTTP request boundary.
9. **Final Result:** Python returns `{ status: "complete", structured_result: {...} }`.
10. **Response Composition:** TypeScript extracts the final answer and sets it as `composerInputContext`.
11. **SSE Streaming:** `streamComposedAnswer` formats the answer as SSE events back to the frontend.

---

# 4. Exact File-by-File Architecture

| File | Component | Purpose | Called By | Calls |
|------|-----------|---------|-----------|-------|
| `backend/src/shared/procedures/project-scoped-chat/retrieval/index.ts` | Backend Router | Checks mode, prepares projectContext, routes request | Chat Controller | `planner.ts (callRetrieve)` or `execution.ts` |
| `backend/src/shared/procedures/project-scoped-chat/retrieval/planner.ts` | API Client | Executes POST `/myhelm/retrieve` with extended timeout | `index.ts` | `api_gateway.py` |
| `backend/src/api/routes/internal-rag.routes.ts` | Internal Endpoint | Securely executes TS RAG flow for Python caller | `rag_tool.py` | `rag.ts` |
| `backend/src/shared/procedures/project-scoped-chat/retrieval/execution.ts` | Legacy Router | Executes TS `while` loop (Rollback mode) | `index.ts` | `planner.ts (callOrchestrator)` |
| `mydiya-agents/agents/api_gateway.py` | Python API | Fastapi gateway for `POST /myhelm/retrieve` | `planner.ts` | `retrieval_loop.py` |
| `mydiya-agents/agents/myHelm/src/workflows/retrieval_loop.py` | Deep Agent | Instantiates `create_deep_agent` ReAct loop | `api_gateway.py` | `database_tool.py`, `rag_tool.py` |
| `mydiya-agents/agents/myHelm/src/tools/database_tool.py` | Tool | Native Python implementation of asyncpg queries | `retrieval_loop.py` | PostgreSQL DB |
| `mydiya-agents/agents/myHelm/src/tools/rag_tool.py` | Tool | Hits TS internal RAG API using httpx | `retrieval_loop.py` | `internal-rag.routes.ts` |

---

# myHelm Deep Agent

This implementation qualifies as a true **Deep Agent** because it abandons TS loop orchestration in favor of the repository's canonical `create_deep_agent` pattern:

1. **`create_deep_agent()`**: Instantiates a stateful LangGraph `langgraph.prebuilt.create_react_agent`.
2. **Execution Loop**: The agent loop runs natively inside the Python process using `agent.ainvoke()`. TypeScript blocks waiting for the final response.
3. **Tool Selection & Execution**: The LLM autonomously chooses between the Python-native `database` and `rag` `@tool` functions and executes them *in Python*.
4. **Observations**: Returned values automatically become `ToolMessage` instances in the LangGraph state.
5. **Replanning**: The ReAct architecture natively feeds the observation back to the LLM, triggering a dynamic re-plan or retry based on results.
6. **Termination**: Loop terminates cleanly once the agent outputs a final JSON structure fulfilling the `SYSTEM_PROMPT` requirements instead of a tool call.

---

# Tool Architecture

## `database @tool`
*   **Implementation**: `myHelm/src/tools/database_tool.py`
*   **Security Context**: Derives `project_id` and `schema_name` strictly from the signed backend payload.
*   **Enforcement**: Employs hardcoded, deterministic SQL statements parameterizing `project_id` universally (e.g., `WHERE project_id = $1`). The LLM is structurally incapable of injecting arbitrary SQL or swapping the `project_id`.
*   **Returns**: JSON dump of database rows.

## `rag @tool`
*   **Implementation**: `myHelm/src/tools/rag_tool.py`
*   **Security Context**: Reconstructs the exact `project_context` array and pushes it to an internal TS endpoint (`POST http://localhost:3000/api/v1/internal/rag/execute`).
*   **Enforcement**: Defers the Qdrant/Pinecone resolution layer to the TS backend, ensuring the LLM cannot override vector configurations, collections, or tenant contexts. 
*   **Returns**: JSON dump of vector semantic search chunks.

---

# TypeScript ↔ Python Boundary

### Deep Agent Mode (`POST /myhelm/retrieve`)
*   **Request**: A single HTTP POST to `/myhelm/retrieve`. Contains `session_id`, `project_id`, `schema_name`, `user_message`, `resolved_document_ids`, `vector_configs`.
*   **Timeout**: Adjusted securely to allow up to 60s for full multi-step LangGraph reasoning loops.
*   **Response**: 
```json
{
  "status": "complete",
  "structured_result": {
    "answer": "...",
    "metadata": {}
  },
  "error_message": null
}
```

---

# Deterministic Rollback Architecture

If `MYHELM_AGENT_MODE=deterministic` is set, the legacy router path safely resumes:

```mermaid
graph TD
    ProjectScopedChat --> ExecutionLoop[execution.ts]
    ExecutionLoop --> Orchestrate[POST /myhelm/orchestrate]
    Orchestrate --> IntentRouter[intent_router.py]
    IntentRouter --> |Tool Instruction| ExecutionLoop
    ExecutionLoop --> TSTools[TS executeDatabaseTool]
```

### Active vs Legacy File Mapping

**ACTIVE IN DEEP AGENT MODE:**
- `retrieval/index.ts`
- `retrieval/planner.ts` (`callRetrieve`)
- `internal-rag.routes.ts`
- `api_gateway.py` (`POST /myhelm/retrieve`)
- `retrieval_loop.py`
- `database_tool.py`
- `rag_tool.py`

**LEGACY / ROLLBACK:**
- `retrieval/execution.ts`
- `api_gateway.py` (`POST /myhelm/orchestrate`)
- `myhelm_agent.py`
- `intent_router.py`

---

# Environment Configuration

The mode is controlled strictly via one environment variable in the backend:
`MYHELM_AGENT_MODE`

*   **`deep_agent`**: Enables canonical LangGraph execution loop (`run_retrieval_loop`).
*   **`deterministic`**: Triggers TS-driven keyword router execution (`execution.ts`).

---

# Testing

*   **`test_deep_agent_database_tool`**: Proves the Deep Agent autonomously selects the Database tool natively in Python and synthesizes a final answer. 
*   **`test_deep_agent_multi_step_reasoning`**: Proves dynamic multi-step traversal (Database -> Observation -> RAG -> Final Answer).
*   **`test_deep_agent_error_recovery`**: Proves robust recovery where a DB error generates an observation, forcing the ReAct loop to re-plan using the RAG fallback.

All tests operate by natively invoking `run_retrieval_loop()` directly.
