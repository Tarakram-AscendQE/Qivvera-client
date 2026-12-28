"""The Execution Agent's one job (spec/verification-workflow/SPEC-execution-worker.md): propose an application's start steps, or say why a run
could not start. The backend checks the steps with its own rules when it saves, and an Author approves them (P-32).

- Both repositories are read at one commit each: the pull request's, and the one the tests ran at or the newest one of the tests' branch.
- One model call, never repeated. It ends with one save or one fail (jobs.py).
- The agent runs nothing. The commands it proposes run only after an Author's approval, inside the execution worker's containers.
"""
from __future__ import annotations

from typing import Callable

from langchain_core.messages import HumanMessage, SystemMessage

from . import prompts
from .backend_client import BackendClient
from .github import MAX_BLOB_BYTES, GitHubReader
from .jobs import CheckFailed, Kind, end_once
from .outbound import UpstreamError
from .outputs import OutputInvalid, StartStepsOut, parse
from .start_steps import LEFT_OUT, TEXT_LIMIT, check_answer, choose, masked, says_how_it_starts, visible

PROPOSAL = Kind('start-steps-proposals', 'proposal', 'Ask again.', 'proposalId')


class Shown:
    """What of both repositories fits into one call. A file is shown whole or not at all."""

    def __init__(self):
        self.files, self.names = {'APPLICATION': {}, 'TESTS': {}}, {}
        self.left_out, self.room = [], TEXT_LIMIT

    def read(self, repository: str, github: GitHubReader, commit: str) -> None:
        entries = {entry.path: entry for entry in github.tree(commit)}
        whole, sources = choose(list(entries), repository)
        self.names[repository] = visible(list(entries))
        for path in [*whole, *sources]:
            if entries[path].size > MAX_BLOB_BYTES:
                self.left_out.append(path)
                continue
            text = github.blob(entries[path].blob_sha).decode('utf-8', errors='replace')
            if path not in whole and not says_how_it_starts(text):
                continue
            if len(text) > self.room:
                self.left_out.append(path)
                continue
            self.room -= len(text)
            self.files[repository][path] = masked(text)

    def block(self, repository: str) -> dict:
        return {'fileNames': self.names[repository], 'files': [{'path': p, 'source': s} for p, s in self.files[repository].items()]}


def run_proposal(request: dict, *, development: GitHubReader, automation: GitHubReader, backend: BackendClient, model_for: Callable[[], object], external_ai: bool) -> str:
    """One proposal for `request` (the backend's body, without its credentials). Returns what happened, for the log."""
    failed = request['failedRun']

    def work() -> tuple[dict, str]:
        if not external_ai:
            raise CheckFailed('EXTERNAL_AI_DISABLED', 'External AI is switched off for this deployment, so nothing was sent to a model.')
        shown = Shown()
        try:
            commit = request['automation']['commit'] or automation.branch_head(request['automation']['defaultBranch'])
            shown.read('APPLICATION', development, request['development']['commit'])
            shown.read('TESTS', automation, commit)
        except UpstreamError as error:
            raise CheckFailed('REPOSITORY_READ_FAILED', f'A repository could not be read ({error.code}). Check that the application\'s GitHub tokens can read both. {PROPOSAL.again}') from None
        if not shown.files['APPLICATION']:
            raise CheckFailed('NOTHING_TO_READ', 'The application\'s repository has no file that says how it starts (package.json, Dockerfile, README), so nothing was proposed.')
        log = masked(failed['log']) if failed else None
        blocks = {'application': shown.block('APPLICATION'), 'tests': shown.block('TESTS'), 'choices': request['choices'], 'currentSteps': request['currentSteps'],
                  **({'failedRun': {**failed, 'log': log}} if failed else {})}
        task = '\n'.join([prompts.START_STEPS_ASK_AFTER if failed else prompts.START_STEPS_ASK, *(prompts.data_block(name, value) for name, value in blocks.items())])
        try:
            answer = model_for().invoke([SystemMessage(content=prompts.START_STEPS), HumanMessage(content=task)])
        except Exception as error:          # a provider or network failure: named by its type only
            raise CheckFailed('MODEL_FAILED', f'The model gave no answer ({type(error).__name__}), so nothing was saved. {PROPOSAL.again}') from None
        try:
            said = parse(answer.content, StartStepsOut)
            kept = check_answer(said, shown.files, log)
        except OutputInvalid as error:      # its message names fields, never the answer's values
            raise CheckFailed('ANSWER_INVALID', f'The Execution Agent\'s answer was not valid, so nothing was saved: {str(error)[:300]} {PROPOSAL.again}') from None
        if shown.left_out:
            more = len(shown.left_out) - LEFT_OUT
            kept['unsure'].append(f'Too large, so not read: {", ".join(shown.left_out[:LEFT_OUT])}{f" and {more} more" if more > 0 else ""}.'[:300])
        steps = kept['steps'] and {'format': request['choices']['format'], **kept['steps']}
        return {'model': request['model'], 'automationCommit': commit, 'steps': steps, 'explanation': said.explanation, 'sources': kept['sources'], 'unsure': kept['unsure']}, \
            'start steps' if steps else 'an explanation without new steps'
    return end_once(PROPOSAL, request, backend, work)
