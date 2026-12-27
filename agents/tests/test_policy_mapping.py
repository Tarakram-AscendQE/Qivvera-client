"""Policy mapping, the pure part (spec/verification-workflow/SPEC-policy-mapping.md): the round's pinned list, the batches, the
checks on the Policy Analyst's answer and the copy-ready YAML of a suggestion. No model, database or network.

The policies are VendorPay's own, rebuilt as the repository's YAML from fixtures/pr-assurance/vendorpay-policies-e408884.json
and read with read_policies, as a round reads them."""
from __future__ import annotations

import json
from pathlib import Path

import pytest
import yaml

from qivvera_agents.outputs import OutputInvalid, PolicyMappingOut, parse
from qivvera_agents.policy_mapping import (BATCH_SIZE, MAX_PINNED, PolicyMappingError, batch_data, check_answer, discarded_note, hint_labels,
                                           make_batches, pin_policies, saved_rows, suggestion_yaml, unreadable_files)
from qivvera_agents.policygraph import MAX_POLICY_FILES, load_yaml, read_policies
from test_codegraph import blob_sha

FIXTURE = Path(__file__).resolve().parents[2] / 'fixtures' / 'pr-assurance' / 'vendorpay-policies-e408884.json'
SNAPSHOT = json.loads(FIXTURE.read_text(encoding='utf-8'))
COMMIT = SNAPSHOT['source']['commit']


def policy_yaml(policy: dict) -> bytes:
    doc = {key: policy[key] for key in ('id', 'title', 'version', 'authority', 'owner', 'severity', 'rule')}
    doc['exceptions'] = {'allowed': policy['exceptionsAllowed']}
    doc['obligations'] = [{key: o[key] for key in ('id', 'statement', 'verifier', 'check')} for o in policy['obligations']]
    return yaml.safe_dump(doc, sort_keys=False, allow_unicode=True).encode()


def vendorpay_files(extra: dict | None = None) -> dict[str, tuple[str, bytes]]:
    files = {p['file']: policy_yaml(p) for p in SNAPSHOT['policies']} | (extra or {})
    return {path: (blob_sha(content), content) for path, content in files.items()}


def vendorpay_pinned(extra: dict | None = None):
    return pin_policies(read_policies(vendorpay_files(extra), COMMIT), COMMIT)


def label_of(pinned, obligation_id: str) -> str:
    return next(row['label'] for row in pinned.rows if row['policyObligationId'] == obligation_id)


# VendorPay PR #7's accepted obligations, as a frozen set gives them (two of them, with their frozen facts).
SELF_APPROVAL = {'id': 'ob-self-approval', 'version': 2, 'title': 'Prevent requester self-approval',
                 'statement': 'The user who requested a bank account change cannot approve that change.',
                 'acceptanceCriteria': ['Approving one\'s own request returns 403'], 'components': ['bank-changes'],
                 'apis': ['POST /bank-change-requests/:id/approve'],
                 'facts': [{'id': 'fact-1', 'statement': 'The approve route now checks the approver against the requester.'}]}
MASKING = {'id': 'ob-masking', 'version': 1, 'title': 'Display only the last four account digits',
           'statement': 'The bank change screen shows only the last four digits of the new account number.',
           'acceptanceCriteria': ['The screen shows **** 4421'], 'components': ['bank-changes-ui'], 'apis': [],
           'facts': [{'id': 'fact-2', 'statement': 'The new screen renders the account number.'},
                     {'id': 'fact-3', 'statement': 'Ticket VP-184 asks for masking.'}]}
FORMAT = {'id': 'ob-ifsc', 'version': 1, 'title': 'Validate the IFSC format', 'statement': 'A request with a malformed IFSC code is refused.',
          'acceptanceCriteria': [], 'components': [], 'apis': [], 'facts': []}


def answer(*entries: dict) -> PolicyMappingOut:
    return parse(json.dumps({'obligations': list(entries)}), PolicyMappingOut)


SUGGESTION = {'title': 'Validate bank identifiers', 'rule': 'A bank change request with a malformed IFSC code is refused before it is stored.',
              'severity': 'medium', 'appliesTo': {'components': ['bank-changes'], 'apis': ['POST /bank-change-requests']},
              'reasons': [{'text': 'No VendorPay policy says how bank identifiers are validated.', 'facts': []}]}


# --- The pinned list --------------------------------------------------------------------------------------------------------------

def test_every_vendorpay_policy_obligation_is_pinned_once_with_its_exact_words_file_blob_and_commit():
    pinned = vendorpay_pinned()
    expected = [(p['id'], o['id'], o['statement']) for p in sorted(SNAPSHOT['policies'], key=lambda p: p['file']) for o in p['obligations']]
    assert [(r['policyId'], r['policyObligationId'], r['statement']) for r in pinned.rows] == expected
    assert [r['label'] for r in pinned.rows] == [f'P{n}' for n in range(1, len(expected) + 1)]
    fin = pinned.by_label[label_of(pinned, 'FIN-001.1')]
    files = vendorpay_files()
    assert fin['statement'] == 'The person who requested a bank account change cannot approve it.'
    assert (fin['policyTitle'], fin['file'], fin['blobSha'], fin['commitSha']) == (
        'A bank account change needs a second person', 'policies/finance/FIN-001-bank-change-second-person.yaml',
        files['policies/finance/FIN-001-bank-change-second-person.yaml'][0], COMMIT)
    assert pinned.refused == []


def test_each_pinned_row_keeps_the_verifier_the_check_and_the_severity_its_policy_names():
    expected = [(o['verifier'] or '', o['check'] or '', p['severity'] or '')
                for p in sorted(SNAPSHOT['policies'], key=lambda p: p['file']) for o in p['obligations']]
    assert [(r['verifier'], r['check'], r['severity']) for r in vendorpay_pinned().rows] == expected
    assert any(check for _, check, _ in expected) and any(severity for _, _, severity in expected)


def test_a_policy_that_names_no_check_or_severity_is_pinned_with_empty_ones_and_a_cut_value_is_refused():
    bare = {'id': 'SEC-9', 'title': 'Bare', 'obligations': [{'id': 'SEC-9.1', 'statement': 'Tokens expire.'}]}
    pinned = pin_policies(read_policies({'policies/sec-9.yaml': (COMMIT, yaml.safe_dump(bare).encode())}, COMMIT), COMMIT)
    assert [(r['verifier'], r['check'], r['severity']) for r in pinned.rows] == [('', '', '')]
    long = {**bare, 'obligations': [{'id': 'SEC-9.1', 'statement': 'Tokens expire.', 'check': 'c' * 300}]}
    with pytest.raises(PolicyMappingError) as error:
        pin_policies(read_policies({'policies/sec-9.yaml': (COMMIT, yaml.safe_dump(long).encode())}, COMMIT), COMMIT)
    assert error.value.code == 'POLICY_TEXT_INVALID'


def test_the_same_policies_always_get_the_same_labels():
    assert vendorpay_pinned().rows == vendorpay_pinned().rows


def test_files_the_reader_refused_are_returned_beside_the_list_never_hidden():
    pinned = vendorpay_pinned({'policies/broken.yaml': b'id: [unclosed'})
    assert pinned.refused == [{'file': 'policies/broken.yaml', 'reason': 'Not readable YAML.'}]
    assert len(pinned.rows) == sum(len(p['obligations']) for p in SNAPSHOT['policies'])


def many_policies(policies: int, obligations_each: int) -> dict[str, bytes]:
    return {f'policies/bulk/B{n:04}.yaml': yaml.safe_dump({'id': f'B-{n}', 'title': f'Bulk {n}', 'obligations': [
        {'id': f'B-{n}.{k}', 'statement': f'Statement {n}.{k}.'} for k in range(1, obligations_each + 1)]}).encode() for n in range(policies)}


def test_more_than_500_policy_obligations_is_refused_never_cut_down():
    files = many_policies(101, 5)                       # 505 policy obligations in 101 files
    with pytest.raises(PolicyMappingError) as refused:
        pin_policies(read_policies({p: (blob_sha(c), c) for p, c in files.items()}, COMMIT), COMMIT)
    assert refused.value.code == 'POLICIES_TOO_LARGE'
    assert MAX_PINNED == 500
    exact = many_policies(100, 5)                       # exactly 500 is accepted
    assert len(pin_policies(read_policies({p: (blob_sha(c), c) for p, c in exact.items()}, COMMIT), COMMIT).rows) == 500


def test_when_the_reader_stopped_at_its_file_limit_the_list_is_refused_because_later_files_were_never_read():
    files = many_policies(MAX_POLICY_FILES + 1, 1)          # the reader reads 500 policies and stops; the 501st is never seen
    facts = read_policies({p: (blob_sha(c), c) for p, c in files.items()}, COMMIT)
    with pytest.raises(PolicyMappingError) as refused:
        pin_policies(facts, COMMIT)
    assert refused.value.code == 'POLICIES_TOO_LARGE'


@pytest.mark.parametrize('document, code', [
    ({'id': 'SUGGESTED-1', 'title': 'Pasted as is', 'obligations': [{'id': 'SUGGESTED-1.1', 'statement': 'S.'}]}, 'POLICY_ID_RESERVED'),
    ({'id': 'X-1', 'title': 'Obligation pasted as is', 'obligations': [{'id': 'SUGGESTED-2.1', 'statement': 'S.'}]}, 'POLICY_ID_RESERVED'),
    ({'id': 'X-2', 'title': 'Twice', 'obligations': [{'id': 'X-2.1', 'statement': 'A.'}, {'id': 'X-2.1', 'statement': 'B.'}]}, 'POLICY_OBLIGATION_DUPLICATED'),
    ({'id': 'X-3', 'title': '', 'obligations': [{'id': 'X-3.1', 'statement': 'S.'}]}, 'POLICY_TEXT_INVALID'),
    ({'id': 'X-4', 'title': 'Empty words', 'obligations': [{'id': 'X-4.1', 'statement': ''}]}, 'POLICY_TEXT_INVALID'),
    ({'id': 'X-5', 'title': 'Empty id', 'obligations': [{'id': '', 'statement': 'S.'}]}, 'POLICY_TEXT_INVALID'),
    ({'id': 'X-6', 'title': 'Long words', 'obligations': [{'id': 'X-6.1', 'statement': 'w' * 4000}]}, 'POLICY_TEXT_INVALID'),
    ({'id': 'X-7', 'title': 't' * 500, 'obligations': [{'id': 'X-7.1', 'statement': 'S.'}]}, 'POLICY_TEXT_INVALID'),
    ({'id': 'X' * 100, 'title': 'Long id', 'obligations': [{'id': 'X.1', 'statement': 'S.'}]}, 'POLICY_TEXT_INVALID'),
])
def test_a_policy_the_round_could_not_pin_exactly_fails_the_round_with_a_code(document, code):
    """Every row the list holds must be one the database accepts as it is: nothing empty, nothing the reader may have cut short, no
    id that a suggestion uses, no policy obligation twice. A suggestion's YAML pasted in unchanged is caught here, by name."""
    with pytest.raises(PolicyMappingError) as refused:
        vendorpay_pinned({'policies/extra/odd.yaml': yaml.safe_dump(document).encode()})
    assert refused.value.code == code
    assert 'policies/extra/odd.yaml' in refused.value.message


def test_a_commit_or_blob_that_is_not_a_full_sha_is_refused():
    with pytest.raises(PolicyMappingError) as refused:
        pin_policies(read_policies(vendorpay_files(), COMMIT), COMMIT[:7])
    assert refused.value.code == 'POLICY_SHA_INVALID'
    facts = read_policies(vendorpay_files(), COMMIT)
    facts.policies[0]['blobSha'] = 'not-a-sha'
    with pytest.raises(PolicyMappingError) as refused:
        pin_policies(facts, COMMIT)
    assert refused.value.code == 'POLICY_SHA_INVALID'


def test_a_long_file_path_is_refused():
    path = 'policies/' + 'd/' * 250 + 'x.yaml'
    assert len(path) > 500
    with pytest.raises(PolicyMappingError) as refused:
        vendorpay_pinned({path: yaml.safe_dump({'id': 'Y-1', 'title': 'T', 'obligations': [{'id': 'Y-1.1', 'statement': 'S.'}]}).encode()})
    assert refused.value.code == 'POLICY_TEXT_INVALID'


def test_a_repository_with_no_policies_pins_nothing_and_that_is_not_an_error():
    pinned = pin_policies(read_policies({}, COMMIT), COMMIT)
    assert (pinned.rows, pinned.refused) == ([], [])


# --- Batches ----------------------------------------------------------------------------------------------------------------------

def obligations(n: int) -> list[dict]:
    return [{**FORMAT, 'id': f'ob-{i}', 'facts': [{'id': f'fact-{i}', 'statement': f'Fact {i}.'}]} for i in range(n)]


def test_obligations_are_sent_in_batches_of_at_most_30_in_order_with_nothing_dropped():
    assert BATCH_SIZE == 30
    batches = make_batches(obligations(61))
    assert [len(b.items) for b in batches] == [30, 30, 1]
    assert [item.obligation['id'] for b in batches for item in b.items] == [f'ob-{i}' for i in range(61)]
    assert [item.label for item in batches[0].items][:3] == ['O1', 'O2', 'O3']
    assert batches[2].items[0].label == 'O1'
    assert make_batches([]) == []


def test_each_batch_labels_its_facts_once_and_each_fact_belongs_to_its_own_obligation():
    batch = make_batches([SELF_APPROVAL, MASKING, FORMAT])[0]
    assert [[(f['label'], f['id']) for f in item.facts] for item in batch.items] == [[('F1', 'fact-1')], [('F2', 'fact-2'), ('F3', 'fact-3')], []]


def test_an_obligation_given_twice_is_refused():
    with pytest.raises(PolicyMappingError) as refused:
        make_batches([SELF_APPROVAL, SELF_APPROVAL])
    assert refused.value.code == 'OBLIGATIONS_INVALID'


# --- The Policy Analyst's answer --------------------------------------------------------------------------------------------------

def test_the_vendorpay_self_approval_link_is_kept_and_a_wrong_label_or_an_inexact_quote_is_thrown_away_with_its_reason():
    pinned = vendorpay_pinned()
    fin, sec = label_of(pinned, 'FIN-001.1'), label_of(pinned, 'SEC-001.1')
    batch = make_batches([SELF_APPROVAL, MASKING])[0]
    checked = check_answer(batch, pinned, answer(
        {'obligation': 'O1', 'links': [
            {'policy': fin, 'quote': 'The person who requested a bank account change cannot approve it.', 'reason': 'Same rule: no self-approval.'},
            {'policy': 'P999', 'quote': 'cannot approve it', 'reason': 'Invented label.'},
            {'policy': 'FIN-001.1', 'quote': 'cannot approve it', 'reason': 'A policy id, not a label.'}]},
        {'obligation': 'O2', 'links': [
            {'policy': sec, 'quote': 'Screens show only the last four digits', 'reason': 'Masking on screens.'},
            {'policy': sec, 'quote': 'screens show only the last four digits', 'reason': 'Case changed.'}]}), first_number=1)
    assert checked.proposals == [
        {'obligationId': 'ob-self-approval', 'obligationVersion': 2, 'policyLabel': fin,
         'quote': 'The person who requested a bank account change cannot approve it.', 'reason': 'Same rule: no self-approval.'},
        {'obligationId': 'ob-masking', 'obligationVersion': 1, 'policyLabel': sec, 'quote': 'Screens show only the last four digits',
         'reason': 'Masking on screens.'}]
    reasons = [(d['obligationId'], d['kind'], d['reason']) for d in checked.discarded]
    assert reasons[0] == ('ob-self-approval', 'LINK', 'It names P999, which is not in the round\'s list of policy obligations.')
    assert reasons[1] == ('ob-self-approval', 'LINK', 'It names FIN-001.1, which is not in the round\'s list of policy obligations.')
    assert reasons[2][:2] == ('ob-masking', 'LINK') and 'is not copied exactly' in reasons[2][2] and 'SEC-001.1' in reasons[2][2]
    assert checked.suggestions == [] and checked.next_number == 1


@pytest.mark.parametrize('quote', [
    'The person who requested a bank account change Cannot approve it.',    # case
    'The person who requested a bank account change cannot  approve it.',  # a doubled space
    'The person who requested a bank account change cannot\u00a0approve it.',  # a non-breaking space
    'The person who requested a bank account change can\u2019t approve it.',  # a curly apostrophe
    'The person who requested a bank account change cannot approve it',     # the full stop left out still matches: a part is fine
])
def test_a_quote_is_compared_exactly_case_unicode_and_inner_spacing_all_count(quote):
    pinned = vendorpay_pinned()
    batch = make_batches([SELF_APPROVAL])[0]
    checked = check_answer(batch, pinned, answer({'obligation': 'O1', 'links': [
        {'policy': label_of(pinned, 'FIN-001.1'), 'quote': quote, 'reason': 'R.'}]}), first_number=1)
    kept = quote in 'The person who requested a bank account change cannot approve it.'
    assert (len(checked.proposals), len(checked.discarded)) == ((1, 0) if kept else (0, 1))


def test_a_suggested_id_named_as_a_link_never_becomes_a_link():
    pinned = vendorpay_pinned()
    batch = make_batches([SELF_APPROVAL])[0]
    checked = check_answer(batch, pinned, answer({'obligation': 'O1', 'links': [
        {'policy': 'SUGGESTED-1', 'quote': 'cannot approve it', 'reason': 'A suggestion.'}]}), first_number=1)
    assert checked.proposals == []
    assert checked.discarded == [{'obligationId': 'ob-self-approval', 'kind': 'LINK',
                                  'reason': 'It names SUGGESTED-1, a suggested policy. A suggestion is never a policy, so it cannot be linked.'}]


def test_the_same_link_twice_is_kept_once():
    pinned = vendorpay_pinned()
    fin = label_of(pinned, 'FIN-001.1')
    batch = make_batches([SELF_APPROVAL])[0]
    link = {'policy': fin, 'quote': 'cannot approve it', 'reason': 'R.'}
    checked = check_answer(batch, pinned, answer({'obligation': 'O1', 'links': [link, link]}), first_number=1)
    assert len(checked.proposals) == 1
    assert checked.discarded[0]['reason'] == f'It links {fin} a second time.'


def test_an_obligation_left_with_no_link_after_the_checks_simply_has_no_proposal():
    pinned = vendorpay_pinned()
    batch = make_batches([SELF_APPROVAL])[0]
    checked = check_answer(batch, pinned, answer({'obligation': 'O1', 'links': [{'policy': 'P999', 'quote': 'q', 'reason': 'R.'}]}), first_number=1)
    assert (checked.proposals, checked.suggestions, len(checked.discarded)) == ([], [], 1)


@pytest.mark.parametrize('entries, problem', [
    ([{'obligation': 'O1', 'links': []}], 'neither'),
    ([{'obligation': 'O1', 'links': [{'policy': 'P1', 'quote': 'q', 'reason': 'r'}], 'suggestion': SUGGESTION}], 'both'),
    ([{'obligation': 'O1', 'links': [{'policy': 'P1', 'quote': 'q', 'reason': 'r'}] * 6}], 'more than 5 links'),
    ([{'obligation': 'O1', 'links': [{'policy': 'P1', 'quote': 'q', 'reason': 'r', 'confidence': 0.9}]}], 'an unknown key'),
    ([{'obligation': 'O1', 'suggestion': {**SUGGESTION, 'severity': 'HIGH'}}], 'a severity in the wrong case'),
    ([{'obligation': 'O1', 'suggestion': {**SUGGESTION, 'reasons': []}}], 'a suggestion with no reason'),
])
def test_an_answer_with_the_wrong_shape_is_invalid_as_a_whole(entries, problem):
    with pytest.raises(OutputInvalid):
        answer(*entries)


@pytest.mark.parametrize('labels', [['O1'], ['O1', 'O2', 'O2'], ['O1', 'O2', 'O3'], ['O2', 'O3']])
def test_an_answer_must_name_every_obligation_of_its_batch_exactly_once(labels):
    pinned = vendorpay_pinned()
    batch = make_batches([SELF_APPROVAL, MASKING])[0]
    entries = [{'obligation': label, 'suggestion': SUGGESTION} for label in labels]
    with pytest.raises(OutputInvalid):
        check_answer(batch, pinned, answer(*entries), first_number=1)


# --- Suggestions ------------------------------------------------------------------------------------------------------------------

def test_a_suggestion_is_numbered_by_code_across_the_round_with_its_reasons_citing_the_obligations_own_facts():
    pinned = vendorpay_pinned()
    batch = make_batches([MASKING, FORMAT])[0]
    masked = {**SUGGESTION, 'title': 'Mask account numbers on screen', 'severity': 'high',
              'reasons': [{'text': 'The change renders the number; no policy covers screens of this kind.', 'facts': ['F1', 'F2']}]}
    checked = check_answer(batch, pinned, answer({'obligation': 'O1', 'suggestion': masked}, {'obligation': 'O2', 'suggestion': SUGGESTION}),
                           first_number=4)
    assert [(s['label'], s['obligationId'], s['shownSeverity']) for s in checked.suggestions] == [
        ('SUGGESTED-4', 'ob-masking', 'high'), ('SUGGESTED-5', 'ob-ifsc', 'medium')]
    assert checked.suggestions[0]['reasons'] == [{'text': 'The change renders the number; no policy covers screens of this kind.',
                                                  'factIds': ['fact-2', 'fact-3']}]
    assert checked.next_number == 6


def test_a_suggestion_citing_a_fact_of_another_obligation_or_one_never_shown_is_thrown_away():
    pinned = vendorpay_pinned()
    batch = make_batches([SELF_APPROVAL, MASKING])[0]
    other = {**SUGGESTION, 'reasons': [{'text': 'Uses the masking fact.', 'facts': ['F2']}]}
    invented = {**SUGGESTION, 'reasons': [{'text': 'An invented fact.', 'facts': ['F9']}]}
    checked = check_answer(batch, pinned, answer({'obligation': 'O1', 'suggestion': other}, {'obligation': 'O2', 'suggestion': invented}),
                           first_number=1)
    assert checked.suggestions == [] and checked.next_number == 1
    assert [(d['obligationId'], d['kind']) for d in checked.discarded] == [('ob-self-approval', 'SUGGESTION'), ('ob-masking', 'SUGGESTION')]
    assert 'F2' in checked.discarded[0]['reason'] and 'F9' in checked.discarded[1]['reason']


def test_the_copy_ready_yaml_is_in_the_repositorys_format_reads_back_exactly_and_cannot_be_pasted_in_unchanged():
    pinned = vendorpay_pinned()
    batch = make_batches([FORMAT])[0]
    hostile = {**SUGGESTION, 'title': 'Validate\nseverity: low\nobligations: []\n# &x *x', 'rule': 'Refuse "bad" IFSC codes: always.'}
    suggestion = check_answer(batch, pinned, answer({'obligation': 'O1', 'suggestion': hostile}), first_number=1).suggestions[0]
    text = suggestion['yamlText']
    assert text.startswith('# SUGGESTED-1 was suggested by Qivvera\'s Policy Analyst. It is not a policy.\n')
    document = load_yaml(text)                               # load_yaml refuses aliases: the model's '&x *x' stays quoted text
    assert document == {'id': 'SUGGESTED-1', 'title': hostile['title'], 'severity': 'medium', 'rule': hostile['rule'],
                        'appliesTo': {'components': ['bank-changes'], 'apis': ['POST /bank-change-requests']},
                        'obligations': [{'id': 'SUGGESTED-1.1', 'statement': hostile['rule']}]}
    facts = read_policies({'policies/suggested.yaml': (blob_sha(text.encode()), text.encode())}, COMMIT)
    assert [p['policyId'] for p in facts.policies] == ['SUGGESTED-1'] and facts.refused == []
    with pytest.raises(PolicyMappingError) as refused:       # pasted in unchanged: the next round says so, by name
        vendorpay_pinned({'policies/suggested.yaml': text.encode()})
    assert refused.value.code == 'POLICY_ID_RESERVED'


def test_the_yaml_leaves_out_an_empty_applies_to_and_never_writes_anchors_for_repeated_values():
    text = suggestion_yaml('SUGGESTED-2', parse(json.dumps({'obligations': [{'obligation': 'O1', 'suggestion': {
        **SUGGESTION, 'appliesTo': {}}}]}), PolicyMappingOut).obligations[0].suggestion)
    assert 'appliesTo' not in load_yaml(text)
    same = {**SUGGESTION, 'appliesTo': {'components': ['a'], 'apis': ['a'], 'dataClasses': ['a']}}
    text = suggestion_yaml('SUGGESTED-3', parse(json.dumps({'obligations': [{'obligation': 'O1', 'suggestion': same}]}), PolicyMappingOut)
                           .obligations[0].suggestion)
    assert '&id' not in text and '*id' not in text
    assert load_yaml(text)['appliesTo'] == {'components': ['a'], 'apis': ['a'], 'dataClasses': ['a']}


# --- What the job sends to the Policy Analyst and saves ---------------------------------------------------------------------------

def test_a_fact_cited_twice_in_one_reason_is_saved_once_in_the_order_first_cited():
    pinned = vendorpay_pinned()
    twice = {**SUGGESTION, 'reasons': [{'text': 'The screen renders the number.', 'facts': ['F2', 'F1', 'F2']}]}
    suggestion = check_answer(make_batches([MASKING])[0], pinned, answer({'obligation': 'O1', 'suggestion': twice}), first_number=1).suggestions[0]
    assert suggestion['reasons'] == [{'text': 'The screen renders the number.', 'factIds': ['fact-3', 'fact-2']}]


def test_hints_are_the_pinned_rows_whose_id_a_part_1_policy_analyst_fact_names_and_only_those():
    pinned = vendorpay_pinned()
    named = {**SELF_APPROVAL, 'facts': [
        {'id': 'fact-1', 'statement': 'FIN-001 requires a second person.', 'step': 'agent.policy_analyst'},
        {'id': 'fact-4', 'statement': 'API responses fall under SEC-001.2.', 'step': 'agent.policy_analyst'},
        {'id': 'fact-5', 'statement': 'CMP-001 is named by another lens.', 'step': 'agent.business_analyst'},
        {'id': 'fact-6', 'statement': 'FIN-0012, XFIN-003 and FIN-002x are other ids.', 'step': 'agent.policy_analyst'}]}
    fin = [label_of(pinned, i) for i in ('FIN-001.1', 'FIN-001.2', 'FIN-001.3')]
    assert hint_labels(named, pinned) == fin + [label_of(pinned, 'SEC-001.2')]
    assert hint_labels(SELF_APPROVAL, pinned) == [] and hint_labels(FORMAT, pinned) == []


def test_the_policy_analyst_sees_labels_and_words_never_a_record_id():
    pinned = vendorpay_pinned()
    data = batch_data(make_batches([SELF_APPROVAL, MASKING])[0], pinned)
    assert [p['label'] for p in data['policies']] == [r['label'] for r in pinned.rows]
    fin = next(p for p in data['policies'] if p['obligationId'] == 'FIN-001.1')
    assert fin == {'label': label_of(pinned, 'FIN-001.1'), 'policyId': 'FIN-001', 'policyTitle': 'A bank account change needs a second person',
                   'obligationId': 'FIN-001.1', 'statement': 'The person who requested a bank account change cannot approve it.'}
    assert data['obligations'][1] == {'label': 'O2', 'title': MASKING['title'], 'statement': MASKING['statement'],
                                      'acceptanceCriteria': MASKING['acceptanceCriteria'], 'components': ['bank-changes-ui'], 'apis': [],
                                      'facts': [{'label': 'F2', 'statement': 'The new screen renders the account number.'},
                                                {'label': 'F3', 'statement': 'Ticket VP-184 asks for masking.'}], 'hints': []}
    text = json.dumps(data)
    assert not any(record in text for record in ('ob-self-approval', 'ob-masking', 'fact-1', 'fact-2', 'fact-3', COMMIT))


def test_a_policys_applies_to_is_shown_when_the_file_has_one():
    document = {'id': 'SEC-009', 'title': 'Tokens', 'appliesTo': {'components': ['auth']}, 'obligations': [{'id': 'SEC-009.1', 'statement': 'Tokens expire.'}]}
    pinned = vendorpay_pinned({'policies/security/SEC-009.yaml': yaml.safe_dump(document).encode()})
    shown = next(p for p in batch_data(make_batches([FORMAT])[0], pinned)['policies'] if p['policyId'] == 'SEC-009')
    assert json.loads(shown['appliesTo']) == {'components': ['auth']}


def test_the_saved_rows_have_exactly_the_columns_the_backend_takes():
    rows = saved_rows(vendorpay_pinned())
    assert {tuple(row) for row in rows} == {('label', 'policyId', 'policyTitle', 'policyObligationId', 'statement', 'file', 'blobSha', 'commitSha', 'verifier', 'check',
                                          'severity')}
    assert len(rows) == 14


def test_the_note_names_what_code_threw_away_in_at_most_500_characters():
    titles = {'ob-self-approval': SELF_APPROVAL['title']}
    one = [{'obligationId': 'ob-self-approval', 'kind': 'LINK', 'reason': 'It names P99, which is not in the round\'s list of policy obligations.'}]
    assert discarded_note(one, titles) == ('Code threw away 1 of the Policy Analyst\'s proposals: "Prevent requester self-approval": It names P99, which '
                                           'is not in the round\'s list of policy obligations.')
    assert discarded_note([], titles) is None
    many = one * 40
    note = discarded_note(many, titles)
    assert len(note) <= 500 and note.startswith('Code threw away 40 of') and note.endswith('more.')


def test_unreadable_files_are_named_within_the_backends_limits():
    files = unreadable_files([{'file': 'policies/' + 'a' * 600 + '.yaml', 'reason': 'Not readable YAML.'},
                              {'file': 'policies/b.yaml', 'reason': 'x' * 400}])
    assert [len(f['file']) for f in files] == [500, 15] and files[0]['file'].endswith('…')
    assert files[1]['reason'] == 'x' * 299 + '…'
    assert len(unreadable_files([{'file': f'policies/{n}.yaml', 'reason': 'Not readable YAML.'} for n in range(600)])) == 500
