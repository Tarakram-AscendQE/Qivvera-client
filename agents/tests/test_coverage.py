"""Test coverage, the pure part (spec/verification-workflow/SPEC-test-coverage.md)."""
import pytest

from qivvera_agents.codegraph.parse import parse_file
from qivvera_agents.coverage import (api_matches, assess, candidates, check_answer, make_batches, names_key, read_scripts, shown)
from qivvera_agents.outputs import CoverageOut, OutputInvalid

SPEC = """import { approve } from './helpers';
test('approves a change VP-17', async ({ request }) => {
  const res = await approve(request, 1);
  expect(res.status()).toBe(200);
});
test('a requester cannot approve', { annotation: { type: 'test_key', description: 'VP-30' } }, async ({ request }) => {
  const res = await request.post('/api/bank-change-requests/9/approve', body);
  expect(res.status()).toBe(403);
});
test.skip('old check', async ({ request }) => {
  await request.post('/api/bank-change-requests/9/reject', body);
});
"""
HELPERS = """export async function approve(request, id) { return request.post(`/api/bank-change-requests/${id}/approve`); }
"""
APPROVE = 'POST /api/bank-change-requests/:id/approve'
CASE = {'key': 'VP-30', 'summary': 'Requester cannot approve', 'steps': 'Log in as the requester. Approve. Expect 403.',
        'linkedIssueKeys': ['VP-9'], 'updated': '2026-12-01T00:00:00Z'}


def scripts(complete=True, extra=None):
    files = {'tests/bank.spec.ts': SPEC, 'tests/helpers.ts': HELPERS, **(extra or {})}
    return read_scripts(files, [parse_file(p, t.encode(), 'x') for p, t in files.items()], complete=complete)


def obligation(n=1, **change):
    return {'id': f'ob-{n}', 'version': 1, 'title': 'Only a Finance Approver approves', 'statement': 'Only a Finance Approver may approve.',
            'acceptanceCriteria': [], 'apis': [APPROVE], 'jiraKeys': ['VP-9'], 'policies': [], **change}


def test_keys_match_exactly():
    assert names_key('rejects (VP-1)', 'VP-1') and names_key('test_key:VP-1', 'VP-1')
    for text in ('VP-17', 'XVP-1', 'A-VP-1', 'vp-1'):
        assert not names_key(text, 'VP-1')


@pytest.mark.parametrize('request_line,expected', [
    ('POST /api/bank-change-requests/9/approve', True), ('POST /api/bank-change-requests/:param/approve', True),
    ('GET /api/bank-change-requests/9/approve', False), ('POST /api/bank-change-requests/9/reject', False),
    ('POST /api/bank-change-requests/approve', False)])
def test_an_endpoint_matches_by_method_and_every_segment(request_line, expected):
    assert api_matches(APPROVE, request_line) is expected


def test_a_value_only_known_at_run_time_does_not_match_a_fixed_segment():
    assert not api_matches('GET /api/suppliers', 'GET /api/:param')
    assert api_matches('GET /api/bank-change-requests?supplierId=&status=', 'GET /api/bank-change-requests')


def test_candidates_come_from_keys_and_endpoints_and_helpers():
    found = candidates(obligation(), scripts(), [CASE, {**CASE, 'key': 'VP-31', 'linkedIssueKeys': ['VP-90']}])
    assert [c['key'] for c, _ in found.cases] == ['VP-30']
    assert {t.title: why for t, why in found.scripts} == {
        'approves a change VP-17': [f'Calls {APPROVE}'],                                        # through the helper
        'a requester cannot approve': ['Names the Xray test VP-30, linked to VP-9', f'Calls {APPROVE}']}


def test_the_analyst_sees_every_test_when_they_fit_and_only_candidates_when_they_do_not():
    batch = make_batches([obligation()], scripts(), [CASE])[0]
    assert batch.saw_all_scripts and batch.saw_all_cases and [t.title for _, t in batch.scripts][-1] == 'old check'
    assert 'approve(request, id)' in shown(batch)['testFiles'][1]['source']
    big = {'tests/other.spec.ts': "test('unrelated', async () => {});\n// " + 'x' * 400_000}
    batch = make_batches([obligation()], scripts(extra=big), [CASE])[0]
    assert not batch.saw_all_scripts and [f['path'] for f in shown(batch)['testFiles']] == ['tests/bank.spec.ts', 'tests/helpers.ts']


def answer(*matches, obligation_label='O1'):
    return CoverageOut.model_validate({'obligations': [{'obligation': obligation_label, 'matches': list(matches)}]})


def match(test, quote, verdict='COVERS', against=None):
    return {'test': test, 'verdict': verdict, 'quote': quote, 'reason': 'why', **({'obligationQuote': against} if against else {})}


def label_of(batch, title):
    return next(label for label, t in batch.scripts if t.title == title)


def one(matches, *, complete=True, cases=(), case_state=None, repository=None):
    repo = repository or scripts(complete=complete)
    batch = make_batches([obligation()], repo, list(cases))[0]
    checked = check_answer(batch, answer(*[match(label_of(batch, t) if not t.startswith('T') else t, q, v) for t, q, v in matches]))
    return assess(obligation(), candidates(obligation(), repo, list(cases)), checked['ob-1'], repo=repo, batch=batch, case_state=case_state)


def test_covered_needs_a_checked_quote_from_that_test():
    item = one([('a requester cannot approve', 'expect(res.status()).toBe(403)', 'COVERS')])
    assert item['scriptStatus'] == 'COVERED'
    match_ = next(m for m in item['matches'] if m['verdict'] == 'COVERS')
    assert (match_['path'], match_['startLine'], match_['endLine'], match_['quote']) == ('tests/bank.spec.ts', 6, 9, 'expect(res.status()).toBe(403)')


def test_a_shared_endpoint_alone_never_covers():
    item = one([])
    assert item['scriptStatus'] == 'MISSING' and all(m['verdict'] is None for m in item['matches'])


@pytest.mark.parametrize('test,quote', [('a requester cannot approve', 'expect(res.status()).toBe(200)'),      # another test's line
                                        ('a requester cannot approve', 'this is not in the test'),
                                        ('approves a change VP-17', 'expect(res.status()).toBe(403)')])
def test_a_quote_that_is_not_in_the_named_test_is_dropped_and_never_reads_as_missing(test, quote):
    item = one([(test, quote, 'COVERS')])
    assert item['scriptStatus'] == 'NOT_CHECKED' and 'could not be verified' in item['scriptReason']
    assert all(m['verdict'] is None for m in item['matches'])


def test_partial_and_skipped_tests_need_an_update():
    assert one([('a requester cannot approve', 'toBe(403)', 'PARTIAL')])['scriptStatus'] == 'NEEDS_UPDATE'
    item = one([('old check', '/api/bank-change-requests/9/reject', 'COVERS')])
    assert item['scriptStatus'] == 'NEEDS_UPDATE' and 'skip' in item['scriptReason']


def test_a_source_that_was_not_read_completely_is_never_missing():
    assert one([], complete=False)['scriptStatus'] == 'NOT_CHECKED'
    item = one([], case_state='The application has no Xray connection.')
    assert (item['caseStatus'], item['caseReason']) == ('NOT_CHECKED', 'The application has no Xray connection.')


def test_case_coverage_is_its_own_status():
    repo = scripts()
    batch = make_batches([obligation()], repo, [CASE])[0]
    checked = check_answer(batch, answer(match('T1', 'Approve. Expect 403.')))
    item = assess(obligation(), candidates(obligation(), repo, [CASE]), checked['ob-1'], repo=repo, batch=batch, case_state=None)
    assert (item['caseStatus'], item['scriptStatus']) == ('COVERED', 'MISSING')
    kept = next(m for m in item['matches'] if m['source'] == 'CASE')
    assert (kept['key'], kept['updated'], kept['candidate']) == ('VP-30', CASE['updated'], ['Linked to VP-9'])


def test_a_repository_with_no_recognised_test_is_never_missing():
    """Read completely, but in a style the parser does not know: saying MISSING would be a guess."""
    repo = read_scripts({'support/client.ts': 'export const x = 1;\n'}, [], complete=True)
    batch, = make_batches([obligation()], repo, [])
    checked = check_answer(batch, answer())
    for kept, read in ((checked['ob-1'], batch), (None, None)):
        item = assess(obligation(), candidates(obligation(), repo, []), kept, repo=repo, batch=read, case_state=None, case_total=0)
        assert item['scriptStatus'] == 'NOT_CHECKED' and 'No test was recognised' in item['scriptReason']


def test_without_ai_code_never_says_covered_or_missing():
    repo = scripts()
    item = assess(obligation(), candidates(obligation(), repo, [CASE]), None, repo=repo, batch=None, case_state=None)
    assert (item['scriptStatus'], item['caseStatus']) == ('NOT_CONFIRMED', 'NOT_CONFIRMED')
    assert [m['verdict'] for m in item['matches']] == [None] * 3


def test_an_answer_must_name_every_obligation_once():
    batch = make_batches([obligation(1), obligation(2)], scripts(), [])[0]
    with pytest.raises(OutputInvalid):
        check_answer(batch, answer())


POLICY = 'The person who requested a change must not approve it.'
RULED = obligation(acceptanceCriteria=['The requester is refused with 403.'], policies=[POLICY])
APPROVES, OWN_WORDS = ('approves a change VP-17', 'expect(res.status()).toBe(200)'), 'Only a Finance Approver may approve.'


def judged(*matches, cases=(), subject=RULED):
    """What code keeps of the analyst's matches for one obligation with an acceptance criterion and a linked policy."""
    repo = scripts()
    batch, = make_batches([subject], repo, list(cases))
    named = [match(label_of(batch, t) if not t.startswith('T') else t, *rest) for t, *rest in matches]
    kept = check_answer(batch, answer(*named))['ob-1']
    return kept, assess(subject, candidates(subject, repo, list(cases)), kept, repo=repo, batch=batch, case_state=None)


def test_the_analyst_reads_the_words_of_the_linked_policies():
    batch, = make_batches([RULED], scripts(), [])
    [seen] = shown(batch)['obligations']
    assert seen['policies'] == [POLICY] and seen['acceptanceCriteria'] == ['The requester is refused with 403.']


@pytest.mark.parametrize('against', [OWN_WORDS, 'refused with 403', 'must not approve it'])     # its statement, a criterion, a policy
def test_a_test_that_contradicts_the_obligation_is_kept_with_both_texts_and_covers_nothing(against):
    _, item = judged((*APPROVES, 'CONFLICT', against))
    assert (item['scriptStatus'], item['scriptReason']) == ('NEEDS_UPDATE', 'A test disagrees with it.')
    [kept] = [m for m in item['matches'] if m['verdict']]
    assert (kept['verdict'], kept['quote'], kept['obligationQuote'], kept['startLine']) == ('CONFLICT', APPROVES[1], against, 2)


@pytest.mark.parametrize('quote,against', [
    (APPROVES[1], 'Anybody may approve.'), (APPROVES[1], OWN_WORDS.upper()), (APPROVES[1], None), (APPROVES[1], 'may'),
    (APPROVES[1], 'may approve. The requester'),            # across two texts
    ('expect(res.status()).toBe(999)', OWN_WORDS)])
def test_a_disagreement_without_two_exact_quotes_is_dropped_alone(quote, against):
    kept, item = judged((APPROVES[0], quote, 'CONFLICT', against), ('a requester cannot approve', 'expect(res.status()).toBe(403)', 'COVERS'))
    assert [m['verdict'] for m in kept['matches']] == ['COVERS'] and kept['unverified'] == {'SCRIPT'}
    assert item['scriptStatus'] == 'COVERED'


def test_a_disagreement_wins_over_another_answer_about_the_same_test_in_any_order():
    covers, disagrees = (*APPROVES, 'COVERS'), (*APPROVES, 'CONFLICT', OWN_WORDS)
    for order in ((covers, disagrees), (disagrees, covers)):
        kept, item = judged(*order)
        assert [m['verdict'] for m in kept['matches']] == ['CONFLICT'] and item['scriptStatus'] == 'NEEDS_UPDATE'


def test_an_unproved_disagreement_does_not_leave_the_same_test_covering():
    """The analyst gave two answers about one test and one of them could not be checked: nothing is said about that test."""
    kept, item = judged((*APPROVES, 'COVERS'), (*APPROVES, 'CONFLICT', 'Anybody may approve.'))
    assert kept['matches'] == [] and item['scriptStatus'] == 'NOT_CHECKED'


def test_another_test_can_still_cover_it_and_the_disagreement_stays_listed():
    _, item = judged((*APPROVES, 'CONFLICT', OWN_WORDS), ('a requester cannot approve', 'expect(res.status()).toBe(403)', 'COVERS'))
    assert item['scriptStatus'] == 'COVERED' and [m['verdict'] for m in item['matches'] if m['verdict']] == ['CONFLICT', 'COVERS']


def test_an_xray_case_can_disagree_too():
    _, item = judged(('T1', 'Approve. Expect 403.', 'CONFLICT', OWN_WORDS), cases=[CASE])
    assert (item['caseStatus'], item['caseReason']) == ('NEEDS_UPDATE', 'A test case disagrees with it.')


def test_only_a_disagreement_carries_a_second_quote():
    _, item = judged((*APPROVES, 'COVERS', OWN_WORDS))
    assert all('obligationQuote' not in m for m in item['matches'])
