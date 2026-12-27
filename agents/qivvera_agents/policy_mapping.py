"""Policy mapping (spec/verification-workflow/SPEC-policy-mapping.md), the pure part: no model, database or network.

- pin_policies: the round's pinned list. Every policy obligation read at the round's commit, labelled P1, P2 … in the order the
  reader gives them (files by path, obligations as written). Each row is one the database accepts exactly as it is; anything the
  round could not pin exactly fails the round with a code. The list is never cut down.
- make_batches: the accepted obligations, at most 30 per call to the Policy Analyst, labelled O1, O2 … with their frozen facts
  labelled F1, F2 … (labels are per batch; every batch is shown the whole pinned list).
- check_answer: what code keeps of the Policy Analyst's answer for one batch. A link is thrown away, with its reason, when its
  label is not in the pinned list, when it names a suggestion, when its quote is not copied exactly from that policy obligation's
  words (case, Unicode and inner spacing all count), or when it repeats. A suggestion is thrown away when it cites a fact that is
  not its obligation's. An answer that does not name every obligation of the batch exactly once is invalid as a whole.
- suggestion_yaml: a suggestion as copy-ready text in the policies repository's own format. It has no authority, and its label is
  refused as a policy id (POLICY_ID_RESERVED), so pasting it in unchanged is caught on the next round, by name.
- batch_data, hint_labels, saved_rows, discarded_note, unreadable_files: what the round job (mapping_job.py) shows the Policy Analyst
  (labels and words, never a record id) and what it sends the backend, within the backend's limits.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

import yaml

from .outputs import OutputInvalid, PolicyMappingOut, SuggestionOut
from .policygraph import MAX_POLICY_FILES, PolicyFacts

MAX_PINNED = 500
BATCH_SIZE = 30
MAX_YAML = 8000
SUGGESTED = 'SUGGESTED-'
AGENT = 'agent.policy_analyst'
_SHA = re.compile(r'^[0-9a-f]{40}$')
# read_policies cuts these at their limit, so a value that long may have been cut: it cannot be pinned as the exact words.
_ID_LIMIT, _TITLE_LIMIT, _STATEMENT_LIMIT, _FILE_LIMIT = 100, 500, 4000, 500
_VERIFIER_LIMIT, _CHECK_LIMIT, _SEVERITY_LIMIT = 100, 200, 50


class PolicyMappingError(Exception):
    """The round cannot go on: it ends FAILED with this code and sentence. Nothing is guessed."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code, self.message = code, message


@dataclass
class Pinned:
    rows: list[dict]                       # label, policyId, policyTitle, policyObligationId, statement, file, blobSha, commitSha, appliesTo
    refused: list[dict] = field(default_factory=list)      # files the reader refused: {file, reason}

    @property
    def by_label(self) -> dict[str, dict]:
        return {row['label']: row for row in self.rows}


def _text_ok(value: object, limit: int) -> bool:
    return isinstance(value, str) and 0 < len(value) < limit


def pin_policies(facts: PolicyFacts, commit_sha: str) -> Pinned:
    if not isinstance(commit_sha, str) or not _SHA.fullmatch(commit_sha):
        raise PolicyMappingError('POLICY_SHA_INVALID', 'The policies commit is not a full 40-character SHA.')
    if len(facts.policies) >= MAX_POLICY_FILES:
        raise PolicyMappingError('POLICIES_TOO_LARGE', f'The policies repository has {MAX_POLICY_FILES} or more policy files. The reader stops '
                                 'there, so later files would not be checked. The list is never cut down.')
    policies = {p['policyId']: p for p in facts.policies}
    for policy in facts.policies:
        where = policy['file']
        if not _text_ok(where, _FILE_LIMIT + 1):
            raise PolicyMappingError('POLICY_TEXT_INVALID', f'A policy file path is longer than {_FILE_LIMIT} characters: {where[:80]}…')
        if not _text_ok(policy['policyId'], _ID_LIMIT) or not _text_ok(policy['title'], _TITLE_LIMIT):
            raise PolicyMappingError('POLICY_TEXT_INVALID', f'{where}: the policy id or title is empty, or so long that it may have been cut.')
        if policy['policyId'].startswith(SUGGESTED):
            raise PolicyMappingError('POLICY_ID_RESERVED', f'{where}: the policy id {policy["policyId"]} is a suggestion\'s label. Give the '
                                     'policy a real id before adding it.')
        if not isinstance(policy.get('blobSha'), str) or not _SHA.fullmatch(policy['blobSha']):
            raise PolicyMappingError('POLICY_SHA_INVALID', f'{where}: the file\'s blob is not a full 40-character SHA.')
    rows: list[dict] = []
    seen: set[tuple[str, str]] = set()
    for item in facts.obligations:
        policy = policies[item['policyId']]
        where, obligation_id = policy['file'], item['obligationId']
        if not _text_ok(obligation_id, _ID_LIMIT) or not _text_ok(item['statement'], _STATEMENT_LIMIT):
            raise PolicyMappingError('POLICY_TEXT_INVALID', f'{where}: an obligation of {policy["policyId"]} has an empty id or empty words, '
                                     'or words so long that they may have been cut.')
        if obligation_id.startswith(SUGGESTED):
            raise PolicyMappingError('POLICY_ID_RESERVED', f'{where}: the obligation id {obligation_id} is a suggestion\'s label. Give it a '
                                     'real id before adding it.')
        if (policy['policyId'], obligation_id) in seen:
            raise PolicyMappingError('POLICY_OBLIGATION_DUPLICATED', f'{where}: the obligation id {obligation_id} appears more than once.')
        seen.add((policy['policyId'], obligation_id))
        named = {'verifier': (item.get('verifier') or '', _VERIFIER_LIMIT), 'check': (item.get('check') or '', _CHECK_LIMIT),
                 'severity': (policy.get('severity') or '', _SEVERITY_LIMIT)}       # '' : the policy names none
        if any(len(value) >= limit for value, limit in named.values()):
            raise PolicyMappingError('POLICY_TEXT_INVALID', f'{where}: the verifier, check or severity of {policy["policyId"]} is so long that '
                                     'it may have been cut.')
        rows.append({'label': f'P{len(rows) + 1}', 'policyId': policy['policyId'], 'policyTitle': policy['title'],
                     'policyObligationId': obligation_id, 'statement': item['statement'], 'file': where, 'blobSha': policy['blobSha'],
                     'commitSha': commit_sha, 'appliesTo': policy.get('appliesTo'), **{key: value for key, (value, _) in named.items()}})
        if len(rows) > MAX_PINNED:
            raise PolicyMappingError('POLICIES_TOO_LARGE', f'The policies repository has more than {MAX_PINNED} policy obligations. A round '
                                     'checks all of them or none: the list is never cut down.')
    return Pinned(rows=rows, refused=[dict(r) for r in facts.refused])


@dataclass
class BatchItem:
    label: str                 # O1, O2 …
    obligation: dict           # as the frozen set gives it: id, version, title, statement, acceptanceCriteria, components, apis, facts
    facts: list[dict]          # {label: F1 …, id, statement}


@dataclass
class Batch:
    items: list[BatchItem]


def make_batches(obligations: list[dict]) -> list[Batch]:
    ids = [o['id'] for o in obligations]
    if len(set(ids)) != len(ids):
        raise PolicyMappingError('OBLIGATIONS_INVALID', 'An obligation was given twice.')
    batches = []
    for start in range(0, len(obligations), BATCH_SIZE):
        items, fact_number = [], 0
        for index, obligation in enumerate(obligations[start:start + BATCH_SIZE], start=1):
            facts = []
            for fact in obligation.get('facts') or []:
                fact_number += 1
                facts.append({'label': f'F{fact_number}', 'id': fact['id'], 'statement': fact['statement']})
            items.append(BatchItem(label=f'O{index}', obligation=obligation, facts=facts))
        batches.append(Batch(items=items))
    return batches


@dataclass
class Checked:
    proposals: list[dict]      # obligationId, obligationVersion, policyLabel, quote, reason (proposed by the Policy Analyst)
    suggestions: list[dict]    # obligationId, label, title, rule, shownSeverity, reasons [{text, factIds}], yamlText
    discarded: list[dict]      # obligationId, kind LINK | SUGGESTION, reason
    next_number: int           # the next SUGGESTED-<n> of the round


def _shown(value: str) -> str:
    """A value from the answer, put in a reason: on one line and short."""
    flat = ' '.join(value.split())
    return flat if len(flat) <= 40 else flat[:40] + '…'


def check_answer(batch: Batch, pinned: Pinned, answer: PolicyMappingOut, first_number: int) -> Checked:
    named = [entry.obligation for entry in answer.obligations]
    expected = [item.label for item in batch.items]
    if sorted(named) != sorted(expected) or len(set(named)) != len(named):
        raise OutputInvalid('The answer must name every obligation of the batch exactly once (' + ', '.join(expected[:30]) + ').')
    items = {item.label: item for item in batch.items}
    rows = pinned.by_label
    proposals, suggestions, discarded, number = [], [], [], first_number
    for entry in answer.obligations:
        item = items[entry.obligation]
        obligation_id = item.obligation['id']

        def drop(kind: str, reason: str) -> None:
            discarded.append({'obligationId': obligation_id, 'kind': kind, 'reason': reason})

        linked: set[str] = set()
        for link in entry.links:
            row = rows.get(link.policy)
            if link.policy.startswith(SUGGESTED):
                drop('LINK', f'It names {_shown(link.policy)}, a suggested policy. A suggestion is never a policy, so it cannot be linked.')
            elif row is None:
                drop('LINK', f'It names {_shown(link.policy)}, which is not in the round\'s list of policy obligations.')
            elif link.quote not in row['statement']:
                drop('LINK', f'Its quote is not copied exactly from the words of {row["policyObligationId"]} ({link.policy}): '
                             f'"{_shown(link.quote)}".')
            elif link.policy in linked:
                drop('LINK', f'It links {link.policy} a second time.')
            else:
                linked.add(link.policy)
                proposals.append({'obligationId': obligation_id, 'obligationVersion': item.obligation['version'], 'policyLabel': link.policy,
                                  'quote': link.quote, 'reason': link.reason})
        if entry.suggestion is not None:
            facts = {f['label']: f['id'] for f in item.facts}
            unknown = [label for reason in entry.suggestion.reasons for label in reason.facts if label not in facts]
            if unknown:
                drop('SUGGESTION', f'It cites {", ".join(sorted(set(unknown)))}, which is not one of this obligation\'s facts.')
                continue
            label = f'{SUGGESTED}{number}'
            text = suggestion_yaml(label, entry.suggestion)
            if len(text) > MAX_YAML:
                drop('SUGGESTION', f'Its copy-ready text would be longer than {MAX_YAML} characters.')
                continue
            suggestions.append({'obligationId': obligation_id, 'label': label, 'title': entry.suggestion.title, 'rule': entry.suggestion.rule,
                                'shownSeverity': entry.suggestion.severity, 'yamlText': text,
                                # A fact cited twice in one reason is one fact (the backend refuses a repeated id).
                                'reasons': [{'text': r.text, 'factIds': list(dict.fromkeys(facts[f] for f in r.facts))} for r in entry.suggestion.reasons]})
            number += 1
    return Checked(proposals=proposals, suggestions=suggestions, discarded=discarded, next_number=number)


class _NoAliases(yaml.SafeDumper):
    """Never writes anchors: the reader refuses YAML aliases, so text with them could not be pasted in."""

    def ignore_aliases(self, data):
        return True


def suggestion_yaml(label: str, suggestion: SuggestionOut) -> str:
    """Built by the YAML library from the values, never by joining strings, so the model's text cannot add structure."""
    applies = {key: list(values) for key, values in (('components', suggestion.appliesTo.components), ('apis', suggestion.appliesTo.apis),
                                                     ('dataClasses', suggestion.appliesTo.dataClasses)) if values}
    document = {'id': label, 'title': suggestion.title, 'severity': suggestion.severity, 'rule': suggestion.rule}
    if applies:
        document['appliesTo'] = applies
    document['obligations'] = [{'id': f'{label}.1', 'statement': suggestion.rule}]
    header = (f'# {label} was suggested by Qivvera\'s Policy Analyst. It is not a policy.\n'
              '# Before adding it to the policies repository, your policy owner reviews it, replaces the ids with real ones\n'
              '# (a policy id that starts with SUGGESTED- is refused), and adds a verifier and a check if your policies use them.\n')
    return header + yaml.dump(document, Dumper=_NoAliases, sort_keys=False, allow_unicode=True, default_flow_style=False, width=1_000_000)


# --- What the round job sends to the Policy Analyst and to the backend --------------------------------------------------------------

MAX_HINTS = 20
POLICY_STEP = 'agent.policy_analyst'
_NOTE_LIMIT, _FILE_REASON_LIMIT, _MAX_FILES_NAMED = 500, 300, 500


def _clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[:limit - 1] + '…'


def _names(text: str, identifier: str) -> bool:
    """`identifier` as a whole id in `text`: FIN-001 is named by "FIN-001." but not by FIN-0012, XFIN-001 or FIN-001.2."""
    return re.search(rf'(?<![A-Za-z0-9]){re.escape(identifier)}(?![A-Za-z0-9]|\.[A-Za-z0-9])', text) is not None


def hint_labels(obligation: dict, pinned: Pinned) -> list[str]:
    """The pinned rows whose policy or obligation id a part 1 Policy Analyst fact of this obligation names. Only a hint: the Policy
    Analyst still checks the policy's words, and code still checks every quote."""
    said = [f['statement'] for f in obligation.get('facts') or [] if f.get('step') == POLICY_STEP]
    labels = [row['label'] for row in pinned.rows
              if any(_names(text, row['policyObligationId']) or _names(text, row['policyId']) for text in said)]
    return labels[:MAX_HINTS]


def batch_data(batch: Batch, pinned: Pinned) -> dict:
    """The user message's data for one batch: labels and words only, never a record id, so an answer can only cite what it was shown."""
    policies = []
    for row in pinned.rows:
        shown = {'label': row['label'], 'policyId': row['policyId'], 'policyTitle': row['policyTitle'], 'obligationId': row['policyObligationId'],
                 'statement': row['statement']}
        if row.get('appliesTo'):
            shown['appliesTo'] = row['appliesTo']
        policies.append(shown)
    obligations = [{'label': item.label, 'title': item.obligation['title'], 'statement': item.obligation['statement'],
                    'acceptanceCriteria': item.obligation.get('acceptanceCriteria') or [], 'components': item.obligation.get('components') or [],
                    'apis': item.obligation.get('apis') or [], 'facts': [{'label': f['label'], 'statement': f['statement']} for f in item.facts],
                    'hints': hint_labels(item.obligation, pinned)} for item in batch.items]
    return {'policies': policies, 'obligations': obligations}


def saved_rows(pinned: Pinned) -> list[dict]:
    """The pinned list as the backend stores it: appliesTo is shown to the Policy Analyst only (the table has no such column)."""
    return [{key: value for key, value in row.items() if key != 'appliesTo'} for row in pinned.rows]


def discarded_note(discarded: list[dict], titles: dict[str, str]) -> str | None:
    """The round's note when code threw proposals away: how many, and why, within the note's 500 characters."""
    if not discarded:
        return None
    head = f'Code threw away {len(discarded)} of the Policy Analyst\'s proposals: '
    parts = [f'"{_clip(titles.get(d["obligationId"], "an obligation"), 60)}": {_clip(d["reason"], 200)}' for d in discarded]
    for shown in range(len(parts), 0, -1):
        rest = len(parts) - shown
        text = head + '; '.join(parts[:shown]) + (f'; and {rest} more.' if rest else '')
        if len(text) <= _NOTE_LIMIT:
            return text
    return _clip(head + f'{len(parts)} in all.', _NOTE_LIMIT)


def unreadable_files(refused: list[dict]) -> list[dict]:
    """The files a round could not read, as the backend's fail takes them (it writes the sentence that names them)."""
    return [{'file': _clip(r['file'], _FILE_LIMIT), 'reason': _clip(r['reason'], _FILE_REASON_LIMIT)} for r in refused[:_MAX_FILES_NAMED]]
