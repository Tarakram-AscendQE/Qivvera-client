"""One coverage check's job (spec/verification-workflow/SPEC-test-coverage.md): read the automation repository at its default
branch's head, ask the Test Coverage Analyst about each batch of accepted obligations, keep what code checks, and save the check,
or fail it with a code. The backend checks the result again when it saves (P-32: this service has no database login).

- The tests are read directly from the repository, not from the code graph, so the check never rests on an old or missing index.
- Every check ends with one save or one fail. A save is never sent twice. One model call per batch, never repeated.
- Without AI nothing is sent to a model; code lists the candidates and nothing is called covered or missing.
- A fail message is a fixed sentence for its code: never an exception's text, which could carry a credential.
"""
from __future__ import annotations

import logging
from typing import Callable

from langchain_core.messages import HumanMessage, SystemMessage

from . import prompts
from .backend_client import BackendClient, BackendError
from .codegraph.parse import MAX_FILE_BYTES, language_of, parse_file
from .coverage import Repository, assess, candidates, check_answer, make_batches, read_scripts, shown
from .github import GitHubReader
from .outbound import UpstreamError
from .outputs import CoverageOut, OutputInvalid, parse

log = logging.getLogger('qivvera_agents')

MAX_TEST_FILES = 500
MAX_LISTED_TESTS = 5000       # the backend's limit too
NOT_OURS = ('CHECK_NOT_RUNNING', 'CHECK_TIMED_OUT', 'CHECK_NOT_FOUND', 'TENANT_MISMATCH')
UNREAD = 'Some files of the automation repository could not be read (too many, or too large), so nothing is called missing.'
UNLISTED = 'There are too many tests to list, so tests cannot be added to a plan by name.'


class CheckFailed(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(code)
        self.code, self.message = code, message


def read_repository(github: GitHubReader, commit: str) -> Repository:
    """The automation repository's TypeScript and JavaScript at `commit`. A file left out makes the read incomplete."""
    entries = [entry for entry in github.tree(commit) if language_of(entry.path)]
    complete = len(entries) <= MAX_TEST_FILES
    files, facts = {}, []
    for entry in entries[:MAX_TEST_FILES]:
        if entry.size > MAX_FILE_BYTES:
            complete = False
            continue
        source = github.blob(entry.blob_sha)
        parsed = parse_file(entry.path, source, entry.blob_sha)
        if parsed is None:
            complete = False
            continue
        files[entry.path] = source.decode('utf-8', errors='replace')
        facts.append(parsed)
    return read_scripts(files, facts, complete=complete)


def listed_tests(repo: Repository) -> list[dict] | None:
    """Every test read, for the plan to add one by name. None rather than a cut list."""
    if len(repo.tests) > MAX_LISTED_TESTS:
        return None
    return [{'path': t.path, 'title': t.name[:500] or '(untitled)', 'fullTitle': t.title[:500] or '(untitled)',
             'startLine': t.start_line, 'endLine': t.end_line, 'modifier': t.modifier} for t in repo.tests]


def ask_analyst(obligations: list[dict], repo: Repository, cases: list[dict], model) -> list[tuple]:
    """[(obligation, what code kept of the answer, the batch it was in)]. The first batch that fails ends the check."""
    try:
        batches = make_batches(obligations, repo, cases)
    except OverflowError:
        raise CheckFailed('TESTS_TOO_LARGE', 'The tests that may check these obligations are too large for one call, so nothing was judged. '
                          'Check again without AI to list them.') from None
    answered = []
    for n, batch in enumerate(batches, start=1):
        task = '\n'.join([prompts.TEST_COVERAGE_ASK, *(prompts.data_block(name, value) for name, value in shown(batch).items())])
        try:
            answer = model.invoke([SystemMessage(content=prompts.TEST_COVERAGE), HumanMessage(content=task)])
        except Exception as error:      # a provider or network failure: named by its type only
            raise CheckFailed('MODEL_FAILED', f'The model gave no answer for batch {n} of {len(batches)} ({type(error).__name__}), so nothing '
                              'was saved. Check again.') from None
        try:
            checked = check_answer(batch, parse(answer.content, CoverageOut))
        except OutputInvalid as error:   # its message names fields and labels, never the answer's values
            raise CheckFailed('ANSWER_INVALID', f'The Test Coverage Analyst\'s answer for batch {n} of {len(batches)} was not valid, so nothing '
                              f'was saved: {str(error)[:300]} Check again.') from None
        answered += [(obligation, checked[obligation['id']], batch) for _, obligation in batch.obligations]
    return answered


def run_check(request: dict, *, github: GitHubReader, backend: BackendClient, model_for: Callable[[], object], external_ai: bool) -> str:
    """The whole job for `request` (the backend's run body, without its credentials). Returns what happened, for the log."""
    check_id, model, cases = request['checkId'], request['model'], request['cases']
    where = {'tenant': request['tenant'], 'checkId': check_id}
    try:
        if model is not None and not external_ai:
            raise CheckFailed('EXTERNAL_AI_DISABLED', 'External AI is switched off for this deployment, so nothing was sent to a model. '
                              'Check again without AI to list the candidate tests.')
        try:
            commit = github.branch_head(request['automation']['defaultBranch'])
            repo = read_repository(github, commit)
        except UpstreamError as error:
            raise CheckFailed('AUTOMATION_READ_FAILED', f'The automation repository could not be read ({error.code}). Check that its token '
                              'can read it, then check again.') from None
        if model is None:
            answered = [(obligation, None, None) for obligation in request['obligations']]
        else:
            answered = ask_analyst(request['obligations'], repo, cases, model_for())
        items = [assess(obligation, candidates(obligation, repo, cases), kept, repo=repo, batch=batch, case_state=request['caseNote'],
                        case_total=len(cases)) for obligation, kept, batch in answered]
        dropped = sum(len(kept['unverified']) for _, kept, _ in answered if kept)
        listed = listed_tests(repo)
        notes = [] if repo.complete else [UNREAD]
        if listed is None:
            notes.append(UNLISTED)
        if dropped:
            notes.append(f'{dropped} answer{"" if dropped == 1 else "s"} of the analyst named a test or quote that could not be verified '
                         'and was dropped.')
    except CheckFailed as failed:
        return _fail(backend, check_id, failed.code, failed.message, where)
    except Exception as error:
        log.error('Coverage job failed: %s', type(error).__name__, extra=where)
        return _fail(backend, check_id, 'JOB_FAILED', f'The coverage job stopped unexpectedly ({type(error).__name__}), so nothing was saved. '
                     'Check again.', where)
    saved = {'commit': commit, 'model': model, 'note': ' '.join(notes)[:500] or None, 'tests': len(repo.tests), 'testList': listed, 'items': items}
    try:
        backend.post(f'/internal/coverage-checks/{check_id}/save', saved)
    except BackendError as error:
        if error.code in NOT_OURS:
            log.error('Coverage save refused: %s', error.code, extra=where)
            return f'SAVE_REFUSED {error.code}'
        # A refusal stores nothing; an unknown outcome is never sent again, and a fail is refused if the save did land.
        refused = error.status is not None and 400 <= error.status < 500
        return _fail(backend, check_id, 'SAVE_REFUSED' if refused else 'SAVE_FAILED',
                     f'Qivvera did not store the coverage results ({error.code}). Check again.', where)
    return f'SAVED {len(items)} obligations'


def _fail(backend: BackendClient, check_id: str, code: str, message: str, where: dict) -> str:
    try:
        backend.post(f'/internal/coverage-checks/{check_id}/fail', {'code': code, 'message': message[:500]})
    except BackendError as error:        # the check times out after 60 minutes
        log.error('Coverage failure %s not recorded: %s', code, error.code, extra=where)
        return f'FAIL_NOT_RECORDED {code} ({error.code})'
    return f'FAILED {code}'
