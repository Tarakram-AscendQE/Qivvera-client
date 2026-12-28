"""The Test Coverage Analyst's two jobs. The backend checks each answer again when it saves (P-32: this service has no database login).

- run_check, one coverage check (spec/verification-workflow/SPEC-test-coverage.md): read the automation repository at its default
  branch's head, ask about each batch of accepted obligations, keep what code checks.
- run_comparison, one failed test and its obligation (D30, SPEC-disposition.md): read the test at the commit it ran at, ask whether the two
  disagree. The analyst is not told that the test failed.
- The tests are read directly from the repository, not from the code graph, so neither rests on an old or missing index.
- Each ends with one save or one fail. A save is never sent twice. One model call per batch, never repeated.
- Without AI nothing is sent to a model; code lists the candidates and nothing is called covered or missing.
- A fail message is a fixed sentence for its code: never an exception's text, which could carry a credential.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Callable

from langchain_core.messages import HumanMessage, SystemMessage

from . import prompts
from .backend_client import BackendClient, BackendError
from .codegraph.parse import MAX_FILE_BYTES, language_of, parse_file
from .coverage import SCRIPT_LIMIT, Batch, Repository, assess, candidates, check_answer, make_batches, read_scripts, shown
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


@dataclass(frozen=True)
class Kind:
    route: str                  # the backend's internal routes for it
    name: str
    again: str                  # what a person can do after a failure


COVERAGE = Kind('coverage-checks', 'coverage job', 'Check again.')
COMPARISON = Kind('conflict-checks', 'comparison', 'Ask again.')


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


def ask_once(batch: Batch, model, kind: Kind, about: str = '') -> dict[str, dict]:
    """One model call for one batch: what code kept of the answer, for each obligation."""
    task = '\n'.join([prompts.TEST_COVERAGE_ASK, *(prompts.data_block(name, value) for name, value in shown(batch).items())])
    try:
        answer = model.invoke([SystemMessage(content=prompts.TEST_COVERAGE), HumanMessage(content=task)])
    except Exception as error:          # a provider or network failure: named by its type only
        raise CheckFailed('MODEL_FAILED', f'The model gave no answer{about} ({type(error).__name__}), so nothing was saved. {kind.again}') from None
    try:
        return check_answer(batch, parse(answer.content, CoverageOut))
    except OutputInvalid as error:      # its message names fields and labels, never the answer's values
        raise CheckFailed('ANSWER_INVALID', f'The Test Coverage Analyst\'s answer{about} was not valid, so nothing was saved: {str(error)[:300]} '
                          f'{kind.again}') from None


def ask_analyst(obligations: list[dict], repo: Repository, cases: list[dict], model) -> list[tuple]:
    """[(obligation, what code kept of the answer, the batch it was in)]. The first batch that fails ends the check."""
    try:
        batches = make_batches(obligations, repo, cases)
    except OverflowError:
        raise CheckFailed('TESTS_TOO_LARGE', 'The tests that may check these obligations are too large for one call, so nothing was judged. '
                          'Check again without AI to list them.') from None
    answered = []
    for n, batch in enumerate(batches, start=1):
        checked = ask_once(batch, model, COVERAGE, f' for batch {n} of {len(batches)}')
        answered += [(obligation, checked[obligation['id']], batch) for _, obligation in batch.obligations]
    return answered


def read_at(github: GitHubReader, commit: Callable[[], str], kind: Kind) -> tuple[str, Repository]:
    try:
        sha = commit()
        return sha, read_repository(github, sha)
    except UpstreamError as error:
        raise CheckFailed('AUTOMATION_READ_FAILED', f'The automation repository could not be read ({error.code}). Check that its token can read it. '
                          f'{kind.again}') from None


def run_check(request: dict, *, github: GitHubReader, backend: BackendClient, model_for: Callable[[], object], external_ai: bool) -> str:
    """One coverage check for `request` (the backend's run body, without its credentials). Returns what happened, for the log."""
    model, cases = request['model'], request['cases']

    def work() -> tuple[dict, str]:
        if model is not None and not external_ai:
            raise CheckFailed('EXTERNAL_AI_DISABLED', 'External AI is switched off for this deployment, so nothing was sent to a model. '
                              'Check again without AI to list the candidate tests.')
        commit, repo = read_at(github, lambda: github.branch_head(request['automation']['defaultBranch']), COVERAGE)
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
        return {'commit': commit, 'model': model, 'note': ' '.join(notes)[:500] or None, 'tests': len(repo.tests), 'testList': listed,
                'items': items}, f'{len(items)} obligations'
    return _end(COVERAGE, request, backend, work)


def run_comparison(request: dict, *, github: GitHubReader, backend: BackendClient, model_for: Callable[[], object], external_ai: bool) -> str:
    """One failed test compared with its obligation. Returns what happened, for the log."""
    wanted, obligation = request['test'], request['obligation']

    def work() -> tuple[dict, str]:
        if not external_ai:
            raise CheckFailed('EXTERNAL_AI_DISABLED', 'External AI is switched off for this deployment, so nothing was sent to a model.')
        _, repo = read_at(github, lambda: request['automation']['commit'], COMPARISON)
        test = next((t for t in repo.tests if (t.path, t.start_line) == (wanted['path'], wanted['line'])), None)
        if test is None:
            raise CheckFailed('TEST_NOT_FOUND', 'The test could not be read at the commit it ran at, so it was not compared.')
        files = {path: text for path, text in repo.files.items() if path in {test.path, *test.helpers}}
        if sum(map(len, files.values())) > SCRIPT_LIMIT:
            raise CheckFailed('TESTS_TOO_LARGE', 'The files of this test and its helpers are too large for one call, so it was not compared.')
        batch = Batch([('O1', obligation)], [('S1', test)], [], files, saw_all_scripts=False, saw_all_cases=False)
        kept = ask_once(batch, model_for(), COMPARISON)[obligation['id']]
        found = next((m for m in kept['matches'] if m['verdict'] == 'CONFLICT'), None)
        if found is None and kept['doubted']:
            raise CheckFailed('ANSWER_INVALID', 'The analyst said that they disagree, but one of the two texts it quoted could not be found, so nothing '
                              f'was saved. {COMPARISON.again}')
        return {'model': request['model'], 'conflict': found and {k: found[k] for k in ('quote', 'obligationQuote', 'reason')}}, \
            'a disagreement' if found else 'no disagreement'
    return _end(COMPARISON, request, backend, work)


def _end(kind: Kind, request: dict, backend: BackendClient, work: Callable[[], tuple[dict, str]]) -> str:
    """Does the work and sends its one save, or its one fail."""
    check_id, where = request['checkId'], {'tenant': request['tenant'], 'checkId': request['checkId']}

    def fail(code: str, message: str) -> str:
        try:
            backend.post(f'/internal/{kind.route}/{check_id}/fail', {'code': code, 'message': message[:500]})
        except BackendError as error:        # the backend ends it as timed out
            log.error('The failure %s of a %s was not recorded: %s', code, kind.name, error.code, extra=where)
            return f'FAIL_NOT_RECORDED {code} ({error.code})'
        return f'FAILED {code}'
    try:
        saved, done = work()
    except CheckFailed as failed:
        return fail(failed.code, failed.message)
    except Exception as error:
        log.error('The %s failed: %s', kind.name, type(error).__name__, extra=where)
        return fail('JOB_FAILED', f'The {kind.name} stopped unexpectedly ({type(error).__name__}), so nothing was saved. {kind.again}')
    try:
        backend.post(f'/internal/{kind.route}/{check_id}/save', saved)
    except BackendError as error:
        if error.code in NOT_OURS:
            log.error('The save of a %s was refused: %s', kind.name, error.code, extra=where)
            return f'SAVE_REFUSED {error.code}'
        # A refusal stores nothing; an unknown outcome is never sent again, and a fail is refused if the save did land.
        refused = error.status is not None and 400 <= error.status < 500
        return fail('SAVE_REFUSED' if refused else 'SAVE_FAILED', f'Qivvera did not store the results of the {kind.name} ({error.code}). {kind.again}')
    return f'SAVED {done}'
