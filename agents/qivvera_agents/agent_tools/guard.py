"""ToolGuard: the one place that decides what an agent may do (P-23, P-24), for fake and real models alike.

- The model is offered only the allowlisted tools (narrowed on every model call).
- A call to any other tool (write_file, edit_file, delete, execute, task …) is refused when made, recorded as
  REFUSED, and never reaches the tool.
- At most 50 calls per step attempt: the 51st is answered "limit reached" and recorded as LIMIT; another call after
  that ends the attempt (ToolLimitExceeded).
- Every successful result is saved to the evidence ledger first and labelled [E#] before the model sees it.
- Each call is numbered (seq) when it starts, under a lock, and recorded with that number. A model may ask for several
  tools in one turn and they run together: numbering at the end would give two calls the same seq, which the
  backend refuses (TOOL_CALL_RECORDED).
"""
from __future__ import annotations

import hashlib
import json
import threading
import time
from dataclasses import dataclass
from typing import Callable

from langchain.agents.middleware import AgentMiddleware
from langchain_core.messages import ToolMessage

from .ledger import Ledger

MAX_CALLS = 50


class ToolLimitExceeded(Exception):
    """The agent kept calling tools after its 50 calls were used."""


@dataclass(frozen=True)
class EvidenceSpec:
    kind: str
    ref: Callable[[dict], str]
    version: str
    title: Callable[[dict], str] = lambda args: ''


def args_ref(tool: str) -> Callable[[dict], str]:
    """A stable reference for a call's arguments: the tool name and a digest of them."""
    return lambda args: f"{tool}:{hashlib.sha256(json.dumps(args, sort_keys=True, default=str).encode()).hexdigest()[:24]}"


def _name(tool) -> str:
    return getattr(tool, 'name', None) or (tool.get('name') if isinstance(tool, dict) else '') or ''


def _text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return '\n'.join(part.get('text', '') if isinstance(part, dict) else str(part) for part in content)
    return str(content)


class ToolGuard(AgentMiddleware):
    def __init__(self, *, allowed: dict[str, EvidenceSpec | None], ledger: Ledger, step: str, attempt: int, max_calls: int = MAX_CALLS):
        super().__init__()
        self.allowed, self.ledger, self.step, self.attempt, self.max_calls = dict(allowed), ledger, step, attempt, max_calls
        self.calls = 0
        self.read_paths: dict[str, str] = {}    # evidence label → the repository file read_file returned
        self._numbering = threading.Lock()   # sync tool calls of one turn run on several threads

    @property
    def name(self) -> str:   # one instance per agent; LangChain needs distinct middleware names only within an agent
        return 'QivveraToolGuard'

    # --- what the model is offered -------------------------------------------------------------------------
    def wrap_model_call(self, request, handler):
        return handler(request.override(tools=[t for t in request.tools if _name(t) in self.allowed]))

    async def awrap_model_call(self, request, handler):
        return await handler(request.override(tools=[t for t in request.tools if _name(t) in self.allowed]))

    # --- what a call may do --------------------------------------------------------------------------------
    def _before(self, request) -> tuple[int, ToolMessage | None]:
        """This call's seq, and the answer when it must not run (limit reached or tool not allowed)."""
        call = request.tool_call
        name, args, call_id = call.get('name', ''), call.get('args') or {}, call.get('id') or ''
        with self._numbering:
            self.calls += 1
            seq = self.calls
        if seq > self.max_calls + 1:
            raise ToolLimitExceeded(f'{self.step}: more than {self.max_calls} tool calls.')
        if seq == self.max_calls + 1:
            self.ledger.record_call(self.step, self.attempt, seq, _safe(name), args, 'LIMIT', error_code='TOOL_LIMIT')
            return seq, ToolMessage(content=f'Limit reached: you have used all {self.max_calls} tool calls. Answer now with what you have.',
                                    tool_call_id=call_id, name=name, status='error')
        if name not in self.allowed:
            self.ledger.record_call(self.step, self.attempt, seq, _safe(name), args, 'REFUSED', error_code='TOOL_NOT_ALLOWED')
            return seq, ToolMessage(content=f'Refused: the tool "{name}" is not available to you. You can only read.', tool_call_id=call_id, name=name,
                                    status='error')
        return seq, None

    def _after(self, request, seq: int, result, started: float):
        call = request.tool_call
        name, args = call.get('name', ''), call.get('args') or {}
        took = int((time.monotonic() - started) * 1000)
        if not isinstance(result, ToolMessage):          # a state update (write_todos): no evidence
            self.ledger.record_call(self.step, self.attempt, seq, name, args, 'OK', duration_ms=took)
            return result
        if result.status == 'error':
            self.ledger.record_call(self.step, self.attempt, seq, name, args, 'ERROR', error_code='TOOL_ERROR', duration_ms=took)
            return result
        spec = self.allowed[name]
        if spec is None:
            self.ledger.record_call(self.step, self.attempt, seq, name, args, 'OK', duration_ms=took)
            return result
        text = _text(result.content)
        item = self.ledger.add(spec.kind, spec.ref(args), spec.version, spec.title(args) or spec.ref(args), text)
        if spec.kind == 'CODE_FILE':
            self.read_paths[item.label] = str(args.get('file_path') or '').lstrip('/')
        self.ledger.record_call(self.step, self.attempt, seq, name, args, 'OK', evidence=[item.id], duration_ms=took)
        return ToolMessage(content=f'[{item.label}] {item.content}', tool_call_id=result.tool_call_id, name=result.name, status='success')

    def wrap_tool_call(self, request, handler):
        seq, refused = self._before(request)
        if refused is not None:
            return refused
        started = time.monotonic()
        return self._after(request, seq, handler(request), started)

    async def awrap_tool_call(self, request, handler):
        seq, refused = self._before(request)
        if refused is not None:
            return refused
        started = time.monotonic()
        return self._after(request, seq, await handler(request), started)


def _safe(name: str) -> str:
    """A tool name the model invented, made fit for the tool_calls.tool column."""
    cleaned = ''.join(ch for ch in name.lower() if ch.isalnum() or ch in '_.')[:60]
    return cleaned if len(cleaned) >= 2 and cleaned[0].isalpha() else 'unknown_tool'
