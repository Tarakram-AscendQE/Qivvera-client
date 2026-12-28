"""The Execution Agent's start steps (spec/verification-workflow/SPEC-execution-worker.md), the pure part: no model or network.

- choose: which files of a repository it is shown. Code decides from the names, so nobody's text can point it at another file. A `.env`,
  a key or an `.npmrc` is on no list.
- says_how_it_starts: whether a source file reads settings, listens on a port or answers a health or version address.
- masked: what looks like a password or a token, as the backend does it (backend/server/execution/tokens.mjs).
- check_answer: what code keeps of the answer. A quote counts only when it is copied exactly from the file it names, or from the log.
"""
from __future__ import annotations

import posixpath
import re

from .codegraph.parse import SKIPPED_DIRS, language_of
from .outputs import OutputInvalid, StartStepsOut

TEXT_LIMIT = 160_000            # characters of files one call is given, for both repositories together
MAX_SOURCES = 300               # source files looked into for each repository
MAX_PATHS = 1500                # file names shown for each repository
LEFT_OUT = 5

WHOLE = [re.compile(pattern, re.IGNORECASE) for pattern in (
    r'^package\.json$', r'(^|/)(Dockerfile(\.[\w-]+)?|(docker-)?compose(\.[\w-]+)?\.ya?ml|Procfile|\.nvmrc|\.node-version|\.tool-versions)$',
    r'(^|/)\.env\.(example|sample|template|dist)$', r'(^|/)playwright\.config\.[cm]?[jt]s$', r'^README(\.md|\.txt)?$', r'^\.github/workflows/[^/]+\.ya?ml$', r'^Makefile$',
    r'(^|/)package\.json$')]
TEST_FILE = re.compile(r'(^|/)(tests?|e2e|__tests__|cypress)/|\.(spec|test)\.[cm]?[jt]sx?$', re.IGNORECASE)
STARTS = re.compile(r'\bprocess\.env\b|\bimport\.meta\.env\b|\.listen\(|[\'"`/](?:health|healthz|ready|readyz|livez|version)\b')
LIKELY = re.compile(r'(^|/)(server|index|main|app|config|env|settings|health|version|meta|migrate|seed)\.', re.IGNORECASE)
TOKENS = [(re.compile(r'\b(gh[pousr]_|github_pat_|glpat-|sk-|xox[a-z]-|npm_)[A-Za-z0-9_-]{16,}'), r'\1***'),
          (re.compile(r'\b(AKIA|ASIA)[A-Z0-9]{16}\b'), r'\1***'),
          (re.compile(r'\bAIza[A-Za-z0-9_-]{35}'), 'AIza***'),
          (re.compile(r'\b(Bearer|Basic) [A-Za-z0-9._~+/=-]{16,}'), r'\1 ***'),
          (re.compile(r'(://[^\s/:@]{1,200}:)[^\s/@]{1,500}@'), r'\1***@'),
          (re.compile(r'(-----BEGIN [A-Z ]*PRIVATE KEY-----)(?:(?!-----END)[\s\S]){1,10000}'), r'\1***')]
PARTS = {'application.node': 'the Node version', 'application.install': 'installing the application', 'application.database': 'the database', 'application.prepare': 'preparing the database',
         'application.start': 'the start command', 'application.port': 'the port', 'application.healthPath': 'the health address', 'application.versionPath': 'the version address',
         'application.environment': 'the application\'s environment', 'tests.install': 'installing the tests', 'tests.environment': 'the tests\' environment'}


def masked(text: str) -> str:
    for pattern, mask in TOKENS:
        text = pattern.sub(mask, text)
    return text


def _near(path: str) -> tuple[int, str]:
    return path.count('/'), path


def _ours(path: str) -> bool:
    return not any(part in SKIPPED_DIRS for part in path.split('/')[:-1])


def visible(paths: list[str]) -> list[str]:
    """File names only: they tell which package manager and which migrations there are."""
    return sorted(filter(_ours, paths), key=_near)[:MAX_PATHS]


def choose(paths: list[str], repository: str) -> tuple[list[str], list[str]]:
    """(files shown whole, source files to look into), the most telling first. The application's own tests say nothing about how it starts."""
    ours, whole = [p for p in paths if _ours(p)], []
    for pattern in WHOLE:
        whole += [p for p in sorted(ours, key=_near) if pattern.search(p) and p not in whole]
    sources = [p for p in ours if p not in whole and language_of(p) and not (repository == 'APPLICATION' and TEST_FILE.search(p))]
    return whole, sorted(sources, key=lambda p: (not LIKELY.search(posixpath.basename(p)), *_near(p)))[:MAX_SOURCES]


def says_how_it_starts(source: str) -> bool:
    return STARTS.search(source) is not None


def check_answer(answer: StartStepsOut, files: dict[str, dict[str, str]], log: str | None) -> dict:
    """The steps, the quotes that were found again, and what the agent is unsure of, with what code found no quote for."""
    if answer.steps is None and log is None:
        raise OutputInvalid('"steps" may be null only when there is a failed run.')
    kept = []
    for source in answer.sources:
        text = log if source.repository == 'LOG' else files[source.repository].get(source.path or '')
        if text is not None and source.quote in text and (source.repository != 'LOG' or source.path is None):
            kept.append({'from': source.repository, 'path': source.path, 'quote': source.quote, 'about': source.about})
    if not kept:
        raise OutputInvalid('None of the quotes in "sources" is in the file it names.')
    unsure = list(answer.unsure)
    if answer.steps is not None and log is None:
        filled = answer.steps.model_dump()
        without = [name for about, name in PARTS.items() if filled[about.split('.')[0]][about.split('.')[1]] and about not in {s['about'] for s in kept}]
        if without:
            unsure.append(f'Nothing in the repositories was quoted for: {", ".join(without)}.'[:300])
    return {'steps': answer.steps and _as_text(answer.steps.model_dump()), 'sources': kept, 'unsure': unsure}


def _as_text(steps: dict) -> dict:
    """A model may write 3000 or true in an environment, where every value is text."""
    for part in steps.values():
        part['environment'] = {k: str(v).lower() if isinstance(v, bool) else str(v) for k, v in part['environment'].items()}
    return steps
