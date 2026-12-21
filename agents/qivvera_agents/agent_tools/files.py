"""The PR checkout the agents read with deep agents' built-in file tools (ls, read_file, glob, grep).

Read-only by construction: every write path of the backend refuses, whatever the guard lets through, and paths are
virtual (anchored at the checkout; `..` and `~` refused). The checkout holds the pull request's files at its exact
head SHA, written by code from GitHub's blobs (never symlinks), and is deleted when the run ends.
"""
from __future__ import annotations

import shutil
from pathlib import Path

from deepagents.backends import FilesystemBackend

from ..github import GitHubReader
from ..spec_files import is_private, spec_format

MAX_FILES = 3000
MAX_FILE_BYTES = 256 * 1024
TEXT_SUFFIXES = ('.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json', '.yaml', '.yml', '.md', '.sql', '.graphql',
                 '.html', '.css', '.txt', '.toml', '.prisma', '.env.example')
SKIPPED = ('node_modules/', 'dist/', 'build/', 'coverage/', '.git/', 'vendor/')


class ReadOnlyFiles(FilesystemBackend):
    def __init__(self, root: Path):
        super().__init__(root_dir=root, virtual_mode=True, max_file_size_mb=1)

    def _refuse(self, *args, **kwargs):
        raise PermissionError('The checkout is read-only.')

    write = awrite = edit = aedit = delete = adelete = upload_files = aupload_files = _refuse

    def execute(self, *args, **kwargs):
        raise PermissionError('Commands cannot be run.')

    aexecute = execute


def checkout(reader: GitHubReader, head_sha: str, root: Path) -> dict:
    """Writes the head commit's text files (bounded) under `root`. Returns counts for the timeline."""
    root.mkdir(parents=True, exist_ok=False)
    written = skipped = 0
    # Spec files last: at the file cap they must never push the code out.
    for entry in sorted(reader.tree(head_sha), key=lambda e: (spec_format(e.path) is not None, e.path)):
        path = entry.path
        if is_private(path) or any(path.startswith(p) or f'/{p}' in path for p in SKIPPED) or not path.endswith(TEXT_SUFFIXES) or entry.size > MAX_FILE_BYTES:
            skipped += 1
            continue
        if written >= MAX_FILES:
            skipped += 1
            continue
        target = (root / path).resolve()
        if not str(target).startswith(str(root.resolve()) + '/'):
            skipped += 1
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(reader.blob(entry.blob_sha))
        written += 1
    return {'written': written, 'skipped': skipped}


def remove_checkout(root: Path) -> None:
    shutil.rmtree(root, ignore_errors=True)
