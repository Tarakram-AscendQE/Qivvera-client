"""Spec files a developer's AI agent leaves in the repository (AI-DLC, Kiro, Spec Kit).

The pull request's side writes them, so they say what was meant to be built, never what is required. Code here, not a
model, decides which files count, which set belongs to this change and which claims about them are kept.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

# format → (any spec file of that tool, the folder that holds one piece of work)
LAYOUTS = (
    ('AIDLC_V2', re.compile(r'(?:^|/)aidlc/spaces/'), re.compile(r'^((?:.*/)?aidlc/spaces/[^/]+/intents/[^/]+)/')),
    ('AIDLC_V1', re.compile(r'(?:^|/)aidlc-docs/'), re.compile(r'^((?:.*/)?aidlc-docs)/')),
    ('KIRO', re.compile(r'(?:^|/)\.kiro/specs/'), re.compile(r'^((?:.*/)?\.kiro/specs/[^/]+)/')),
    ('SPEC_KIT', re.compile(r'(?:^|/)(?:\.specify/|specs/[^/]+/(?:spec|plan|tasks|research|data-model|quickstart)\.md$)'),
     re.compile(r'^((?:.*/)?specs/[^/]+)/')),
)
# The developer's messages, names and agent state: no step needs them, so they are neither checked out nor shown in a diff.
PRIVATE = re.compile(r'(?:^|/)(?:aidlc/spaces/[^/]+/intents/[^/]+/audit/|aidlc-docs/(?:[^/]+/)*audit\.md$|\.aidlc-engine/)')
READ_FIRST = ('requirements.md', 'stories.md', 'spec.md', 'functional-spec.md', 'rules.md', 'design.md', 'traceability.json')
MANIFEST = 'source-manifest.json'
MAX_SETS, MAX_FILES_PER_SET = 5, 20


def spec_format(path: str) -> str | None:
    """Which tool's spec file a repository path is, or None. A generic `specs/openapi.yaml` is not one."""
    return next((name for name, any_file, _ in LAYOUTS if any_file.search(path)), None)


def is_private(path: str) -> bool:
    return PRIVATE.search(path) is not None


def quoted_from_spec(output: str, quote: str) -> bool:
    """Whether every line of a search result that holds the quote is from a spec file. Matching lines are indented under
    their file's `path:` line; an unindented line is a file name, which is not spec text."""
    owner, found = '', []
    for line in output.split('\n'):
        if not line.startswith(' '):
            owner = line.rstrip(':').lstrip('/')
        elif quote in line:
            found.append(spec_format(owner) is not None)
    return bool(found) and all(found)


def spec_paths(root: Path) -> list[str]:
    """Every spec file in the checkout, as repository paths."""
    return sorted(p for p in (f.relative_to(root).as_posix() for f in root.rglob('*') if f.is_file()) if spec_format(p))


def _written(root: Path, manifest: str) -> list[str]:
    """The code paths an AI-DLC unit says it wrote. The manifest is the author's file: anything odd means no paths."""
    try:
        writes = json.loads((root / manifest).read_text(errors='replace'))['writes']
        base = manifest[:manifest.index('aidlc/spaces/')]
        return [base + w['path'] for w in writes if isinstance(w, dict) and isinstance(w.get('path'), str) and w['path']]
    except (OSError, ValueError, KeyError, TypeError):
        return []


def find_specs(root: Path, changed: list[str]) -> list[dict]:
    """The spec sets that belong to this change: an AI-DLC intent whose manifest lists a changed code file, or a set
    with a file the pull request changed. A set with neither is left out: which work it describes would be a guess."""
    groups: dict[tuple[str, str], list[str]] = {}
    for path in spec_paths(root):
        for name, any_file, folder in LAYOUTS:
            found = folder.match(path) if any_file.search(path) or name == 'SPEC_KIT' else None
            if found:
                groups.setdefault((name, found.group(1)), []).append(path)
                break
    code = [p for p in changed if not spec_format(p)]
    sets = []
    for (name, folder), paths in groups.items():
        if name == 'SPEC_KIT' and f'{folder}/spec.md' not in paths:
            continue
        written = [w for p in paths if name == 'AIDLC_V2' and p.endswith('/' + MANIFEST) for w in _written(root, p)]
        if any(c == w or (w.endswith('/') and c.startswith(w)) for w in written for c in code):
            match = 'LISTS_CHANGED_FILES'
        elif any(c.startswith(folder + '/') for c in changed):
            match = 'CHANGED_IN_PR'
        else:
            continue
        readable = [p for p in paths if p.endswith(('.md', '.json')) and not p.endswith('/' + MANIFEST)]
        order = lambda p: (READ_FIRST.index(n) if (n := p.rsplit('/', 1)[-1]) in READ_FIRST else len(READ_FIRST), p)
        sets.append({'folder': folder, 'format': name, 'match': match, 'files': sorted(readable, key=order)[:MAX_FILES_PER_SET]})
    return sorted(sets, key=lambda s: (s['match'] != 'LISTS_CHANGED_FILES', s['folder']))[:MAX_SETS]


def check_declared(claims, sets: list[dict], root: Path) -> tuple[list[dict], int]:
    """The claims whose quote is exactly in a file of a matched set (case and spacing count), and how many were not."""
    formats = {path: s['format'] for s in sets for path in s['files']}
    kept, dropped = [], 0
    for claim in claims:
        path = claim.path.lstrip('/')
        if path not in formats or claim.quote not in (root / path).read_text(errors='replace'):
            dropped += 1
            continue
        kept.append({'path': path, 'format': formats[path], 'quote': claim.quote, 'status': claim.status, 'note': claim.note})
    return kept, dropped
