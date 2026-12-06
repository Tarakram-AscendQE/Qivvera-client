"""Read-only GitHub access for indexing: a commit's file tree and file contents, with the application's own token.

Uses the git trees and blobs APIs rather than an archive download, because GitHub answers archive requests with a
redirect to another host, and redirects are never followed. Every file is identified by its blob SHA, so a re-index
can tell exactly which files changed between two commits.
"""
from __future__ import annotations

import base64
import re
from dataclasses import dataclass

import httpx

from .outbound import FixedHostClient, UpstreamError

REPOSITORY = re.compile(r'^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})/[A-Za-z0-9._-]{1,100}$')
SHA = re.compile(r'^[0-9a-f]{40}$')
MAX_BLOB_BYTES = 1_048_576


@dataclass(frozen=True)
class TreeEntry:
    path: str
    blob_sha: str
    size: int


class GitHubReader:
    def __init__(self, token: str, repository: str, *, transport: httpx.BaseTransport | None = None, timeout: float = 20.0):
        if not REPOSITORY.fullmatch(repository) or repository.split('/')[1] in ('.', '..'):
            raise ValueError('The repository must be owner/name.')
        self.repository = repository
        self._client = FixedHostClient('api.github.com', service='GitHub', timeout=timeout, max_bytes=40 * 1_048_576,
                                       transport=transport, headers={'Authorization': f'Bearer {token}',
                                                                     'Accept': 'application/vnd.github+json',
                                                                     'X-GitHub-Api-Version': '2022-11-28',
                                                                     'User-Agent': 'qivvera-agents'})

    def close(self) -> None:
        self._client.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def branch_head(self, branch: str) -> str:
        if not re.fullmatch(r'[A-Za-z0-9._/-]{1,255}', branch) or '..' in branch:
            raise ValueError('Not a branch name.')
        body = self._client.request('GET', f'/repos/{self.repository}/git/ref/heads/{branch}')
        sha = (body or {}).get('object', {}).get('sha', '')
        if not SHA.fullmatch(sha):
            raise UpstreamError('GITHUB_INVALID_RESPONSE', 'GitHub did not return a commit for that branch.')
        return sha

    def tree(self, commit_sha: str) -> list[TreeEntry]:
        """Every file (blob) in the commit. Refuses a truncated listing rather than indexing part of a repository."""
        if not SHA.fullmatch(commit_sha):
            raise ValueError('A full 40-character commit SHA is required.')
        body = self._client.request('GET', f'/repos/{self.repository}/git/trees/{commit_sha}', params={'recursive': '1'})
        if not isinstance(body, dict) or not isinstance(body.get('tree'), list):
            raise UpstreamError('GITHUB_INVALID_RESPONSE', 'GitHub returned an unreadable file tree.')
        if body.get('truncated'):
            raise UpstreamError('GITHUB_TREE_TRUNCATED', 'The repository is too large for one file listing.')
        entries = []
        for item in body['tree']:
            if not isinstance(item, dict) or item.get('type') != 'blob':
                continue
            path, sha, size = item.get('path'), item.get('sha'), item.get('size', 0)
            if isinstance(path, str) and 0 < len(path) <= 1000 and not path.startswith('/') and '..' not in path.split('/') \
                    and isinstance(sha, str) and SHA.fullmatch(sha) and isinstance(size, int):
                entries.append(TreeEntry(path, sha, size))
        return entries

    def blob(self, blob_sha: str) -> bytes:
        if not SHA.fullmatch(blob_sha):
            raise ValueError('A blob SHA is required.')
        body = self._client.request('GET', f'/repos/{self.repository}/git/blobs/{blob_sha}')
        if not isinstance(body, dict) or body.get('encoding') != 'base64' or not isinstance(body.get('content'), str):
            raise UpstreamError('GITHUB_INVALID_RESPONSE', 'GitHub returned an unreadable file.')
        content = base64.b64decode(body['content'])
        if len(content) > MAX_BLOB_BYTES:
            raise UpstreamError('GITHUB_FILE_TOO_LARGE', 'A file is larger than 1 MB.')
        return content

    def pull_files(self, number: int, *, max_files: int = 300, max_patch: int = 20000) -> list[dict]:
        """The pull request's changed files with their patches (capped), as GitHub reports them."""
        if not isinstance(number, int) or number < 1:
            raise ValueError('A pull-request number is required.')
        files: list[dict] = []
        for page in range(1, 31):
            body = self._client.request('GET', f'/repos/{self.repository}/pulls/{number}/files', params={'per_page': '100', 'page': str(page)})
            if not isinstance(body, list):
                raise UpstreamError('GITHUB_INVALID_RESPONSE', 'GitHub returned an unreadable list of changed files.')
            for item in body:
                if isinstance(item, dict) and isinstance(item.get('filename'), str):
                    files.append({'path': item['filename'][:1000], 'status': str(item.get('status', ''))[:20],
                                  'previousPath': item.get('previous_filename') if isinstance(item.get('previous_filename'), str) else None,
                                  'additions': int(item.get('additions') or 0), 'deletions': int(item.get('deletions') or 0),
                                  'patch': (item.get('patch') or '')[:max_patch] if isinstance(item.get('patch'), str) else ''})
            if len(body) < 100 or len(files) >= max_files:
                return files[:max_files]
        return files[:max_files]
