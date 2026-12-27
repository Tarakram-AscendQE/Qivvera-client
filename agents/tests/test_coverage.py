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
            'acceptanceCriteria': [], 'apis': [APPROVE], 'jiraKeys': ['VP-9'], **change}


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


def match(test, quote, verdict='COVERS'):
    return {'test': test, 'verdict': verdict, 'quote': quote, 'reason': 'why'}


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
