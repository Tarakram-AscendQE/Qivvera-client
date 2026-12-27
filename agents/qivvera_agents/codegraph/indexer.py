"""Builds an application's code graph (spec §2, P-21): a base graph of the default branch, and per evaluation an
overlay holding only the files whose content differs from the base at the pull request's head.

Changed files are found by blob SHA (the git tree of both commits), so the overlay is exact whatever the branches'
history. Files the graph skips (other languages, vendored, too large) are counted, never silently lost.
"""
from __future__ import annotations

from dataclasses import dataclass, field

from ..github import GitHubReader
from .parse import MAX_FILE_BYTES, FileFacts, language_of, parse_file
from .store import AutomationGraphStore, CodeGraphStore, GraphCounts, automation_graph, base_graph, overlay_graph

MAX_FILES = 5000


@dataclass
class CodeGraphResult:
    graph: str
    counts: GraphCounts
    parsed: int
    skipped_large: list[str] = field(default_factory=list)
    changed: list[str] = field(default_factory=list)
    removed: list[str] = field(default_factory=list)
    truncated: bool = False


def _parse(reader: GitHubReader, entries) -> tuple[list[FileFacts], list[str]]:
    facts, large = [], []
    for entry in entries:
        if entry.size > MAX_FILE_BYTES:
            large.append(entry.path)
            continue
        parsed = parse_file(entry.path, reader.blob(entry.blob_sha), entry.blob_sha)
        if parsed is not None:
            facts.append(parsed)
    return facts, large


def build_base(reader: GitHubReader, store: CodeGraphStore, *, application_id: str, sha: str, graph: str | None = None) -> CodeGraphResult:
    entries = sorted((e for e in reader.tree(sha) if language_of(e.path)), key=lambda e: e.path)
    truncated = len(entries) > MAX_FILES
    facts, large = _parse(reader, entries[:MAX_FILES])
    store.ensure_schema()
    graph = graph or base_graph(sha)
    counts = store.write(application_id, graph, facts)
    return CodeGraphResult(graph, counts, parsed=len(facts), skipped_large=large, truncated=truncated)


def build_automation(reader: GitHubReader, store: AutomationGraphStore, *, application_id: str, sha: str) -> CodeGraphResult:
    """The automation repository at one commit, built like the base graph, plus its tests. The older commit's graph goes."""
    result = build_base(reader, store, application_id=application_id, sha=sha, graph=automation_graph(sha))
    store.keep_only(application_id, result.graph)
    return result


def build_overlay(reader: GitHubReader, store: CodeGraphStore, *, application_id: str, evaluation_id: str,
                  base_sha: str, head_sha: str) -> CodeGraphResult:
    """Requires the base graph for base_sha (build_base first)."""
    base = base_graph(base_sha)
    if not store.graph_exists(application_id, base):
        raise LookupError('BASE_GRAPH_MISSING')
    base_files = store.file_blobs(application_id, base)
    head = {e.path: e for e in reader.tree(head_sha) if language_of(e.path)}
    changed = sorted(p for p, e in head.items() if base_files.get(p) != e.blob_sha)
    removed = sorted(p for p in base_files if p not in head)
    truncated = len(changed) > MAX_FILES
    facts, large = _parse(reader, [head[p] for p in changed[:MAX_FILES]])
    replaced = set(changed) | set(removed)
    store.ensure_schema()
    graph = overlay_graph(evaluation_id)
    counts = store.write(application_id, graph, facts, base=base,
                         base_callables=store.callables(application_id, base, replaced),
                         base_paths=set(base_files) - replaced,
                         overlay={'evaluationId': evaluation_id, 'baseGraph': base, 'baseSha': base_sha, 'headSha': head_sha,
                                  'changedPaths': changed, 'removedPaths': removed})
    return CodeGraphResult(graph, counts, parsed=len(facts), skipped_large=large, changed=changed, removed=removed, truncated=truncated)
