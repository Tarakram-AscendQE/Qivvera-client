"""One verification round's job (spec/verification-workflow/SPEC-policy-mapping.md): read the policies repository at the round's
commit, ask the Policy Analyst about each batch of accepted obligations, keep what code checks, and save the round, or fail it with
a code. The backend checks every rule again when it saves (P-32: this service has no database login).

- Every round ends with one call to the backend: one save, or one fail. A save is never sent twice. When a save's answer is lost,
  a fail is sent instead, and the backend refuses it if the save did land (the round is no longer RUNNING).
- One model call per batch, never repeated (AGENTS.md: no automatic retries for AI suggestions). If any batch fails, the whole
  round fails and nothing is saved, so no obligation looks as if it had no policy only because its batch failed.
- Without AI (the Author did not confirm a model for this round) nothing is sent to a model: the pinned list is saved with a note,
  and the Author links by hand. With a model confirmed but external AI switched off here, the round fails, never falls back.
- A fail message is a fixed sentence for its code, holding only codes and type names: never an exception's text, which could
  carry a credential or a request.
"""
from __future__ import annotations

import logging
from typing import Callable

from langchain_core.messages import HumanMessage, SystemMessage

from . import prompts
from .backend_client import BackendClient, BackendError
from .github import GitHubReader
from .outbound import UpstreamError
from .outputs import OutputInvalid, PolicyMappingOut, parse
from .policy_mapping import (PolicyMappingError, batch_data, check_answer, discarded_note, make_batches, pin_policies, saved_rows,
                             unreadable_files)
from .policygraph import MAX_POLICY_FILES, MAX_YAML_BYTES, PolicyFacts, is_policy_path, read_policies

log = logging.getLogger('qivvera_agents')

# The backend's answers that mean the round is not this job's to end any more: nothing more is sent.
NOT_OURS = ('ROUND_NOT_RUNNING', 'ROUND_TIMED_OUT', 'ROUND_NOT_FOUND', 'TENANT_MISMATCH')
NO_AI_NOTE = ('The Author started this round without AI, so nothing was sent to a model. Links confirmed in an earlier round, if any, '
              'are listed again; link anything else by hand, then submit the round.')
AI_OFF = ('External AI is switched off for this deployment (QIVVERA_EXTERNAL_AI_ENABLED), so nothing was sent to a model. Use Check '
          'again without AI to link the obligations by hand.')
MESSAGE_LIMIT = 500


class RoundFailed(Exception):
    def __init__(self, code: str, message: str | None = None, *, files: list[dict] | None = None):
        super().__init__(code)
        self.code, self.message, self.files = code, message, files


def read_round_policies(github: GitHubReader, commit: str) -> tuple[PolicyFacts, list[dict]]:
    """The policy files at `commit`, and the files that could not be read ({file, reason}). A file too large to be a policy is
    refused by its size, without being downloaded. With MAX_POLICY_FILES or more, nothing is read: the list is never cut down."""
    entries = [entry for entry in github.tree(commit) if is_policy_path(entry.path)]
    if len(entries) >= MAX_POLICY_FILES:
        raise PolicyMappingError('POLICIES_TOO_LARGE', f'The policies repository has {len(entries)} policy files; a round reads at most '
                                 f'{MAX_POLICY_FILES - 1}, and the list is never cut down.')
    files, refused = {}, []
    for entry in entries:
        if entry.size > MAX_YAML_BYTES:
            refused.append({'file': entry.path, 'reason': 'The file is larger than 256 KB.'})
        else:
            files[entry.path] = (entry.blob_sha, github.blob(entry.blob_sha))
    facts = read_policies(files, commit)
    return facts, sorted(refused + facts.refused, key=lambda r: r['file'])


def ask_policy_analyst(obligations: list[dict], pinned, model) -> tuple[list[dict], list[dict], str | None]:
    """The checked proposals and suggestions of every batch, and the note on what code threw away. SUGGESTED-<n> runs across the
    round. The first batch that fails ends the round: RoundFailed, and nothing of the earlier batches is kept."""
    batches = make_batches(obligations)
    proposals, suggestions, discarded, number = [], [], [], 1
    for n, batch in enumerate(batches, start=1):
        task = '\n'.join([prompts.POLICY_MAPPER_ASK, *(prompts.data_block(name, value) for name, value in batch_data(batch, pinned).items())])
        try:
            answer = model.invoke([SystemMessage(content=prompts.POLICY_MAPPER), HumanMessage(content=task)])
        except Exception as error:      # a provider or network failure: named by its type only
            raise RoundFailed('MODEL_FAILED', f'The model gave no answer for batch {n} of {len(batches)} ({type(error).__name__}), so nothing '
                              'was saved. Use Check again.') from None
        try:
            checked = check_answer(batch, pinned, parse(answer.content, PolicyMappingOut), number)
        except OutputInvalid as error:   # its message names fields and labels, never the answer's values
            raise RoundFailed('ANSWER_INVALID', f'The Policy Analyst\'s answer for batch {n} of {len(batches)} was not valid, so nothing was '
                              f'saved: {str(error)[:300]} Use Check again.') from None
        proposals += checked.proposals
        suggestions += checked.suggestions
        discarded += checked.discarded
        number = checked.next_number
    return proposals, suggestions, discarded_note(discarded, {o['id']: o['title'] for o in obligations})


def run_round(request: dict, *, github: GitHubReader, backend: BackendClient, model_for: Callable[[], object], external_ai: bool) -> str:
    """The whole job for `request` (the backend's run body, without its credentials). Returns what happened, for the log."""
    round_id, model, commit = request['roundId'], request['model'], None
    where = {'tenant': request['tenant'], 'roundId': round_id}
    try:
        if model is not None and not external_ai:
            raise RoundFailed('EXTERNAL_AI_DISABLED', AI_OFF)
        policies = request['policies']
        try:
            commit = policies['commit'] if policies['ref'] == 'COMMIT' else github.branch_head(policies['defaultBranch'])
            facts, refused = read_round_policies(github, commit)
        except UpstreamError as error:
            raise RoundFailed('POLICIES_READ_FAILED', f'The policies repository could not be read ({error.code}). Check that its token can '
                              'read it, then use Check again.') from None
        if refused:
            raise RoundFailed('POLICY_FILES_UNREADABLE', files=unreadable_files(refused))
        pinned = pin_policies(facts, commit)
        if model is None:
            proposals, suggestions, note = [], [], NO_AI_NOTE
        else:
            proposals, suggestions, note = ask_policy_analyst(request['obligations'], pinned, model_for())
    except RoundFailed as failed:
        return _fail(backend, round_id, failed.code, where, message=failed.message, files=failed.files, commit=commit)
    except PolicyMappingError as error:
        return _fail(backend, round_id, error.code, where, message=error.message, commit=commit)
    except Exception as error:
        log.error('Policy mapping job failed: %s', type(error).__name__, extra=where)
        return _fail(backend, round_id, 'JOB_FAILED', where, commit=commit,
                     message=f'The verification job stopped unexpectedly ({type(error).__name__}), so nothing was saved. Use Check again.')
    saved = {'commit': commit, 'model': model, 'note': note, 'policies': saved_rows(pinned), 'proposals': proposals, 'suggestions': suggestions}
    try:
        backend.post(f'/internal/policy-mapping-rounds/{round_id}/save', saved)
    except BackendError as error:
        if error.code in NOT_OURS:
            log.error('Policy mapping save refused: %s', error.code, extra=where)
            return f'SAVE_REFUSED {error.code}'
        if error.status is not None and 400 <= error.status < 500:
            return _fail(backend, round_id, 'SAVE_REFUSED', where, commit=commit,
                         message=f'Qivvera did not accept the round\'s results ({error.code}), so nothing was saved. Use Check again.')
        # The save's outcome is unknown. It is never sent again; a fail is refused if the save did land.
        return _fail(backend, round_id, 'SAVE_FAILED', where, commit=commit,
                     message=f'The round\'s results could not be stored ({error.code}). Use Check again.')
    return f'SAVED {len(proposals)} proposals, {len(suggestions)} suggestions'


def _fail(backend: BackendClient, round_id: str, code: str, where: dict, *, message: str | None = None, files: list[dict] | None = None,
          commit: str | None = None) -> str:
    data: dict = {'code': code}
    if files:
        data['files'] = files            # the backend writes the sentence that names them
    else:
        data['message'] = message[:MESSAGE_LIMIT]
    if commit:
        data['commit'] = commit
    try:
        backend.post(f'/internal/policy-mapping-rounds/{round_id}/fail', data)
    except BackendError as error:        # the round times out after 60 minutes (decision 4a)
        log.error('Policy mapping failure %s not recorded: %s', code, error.code, extra=where)
        return f'FAIL_NOT_RECORDED {code} ({error.code})'
    return f'FAILED {code}'
