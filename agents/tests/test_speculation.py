"""The speculation step's pure parts (spec/obligation-workflow/SPEC-speculated-obligations.md): the strict answer shapes, the Critic's
prompt, and what code decides around its ideas (duplicates, unknown facts, one verdict per idea, the cap). No model, database or
network: the step itself is tested in test_runner_speculation.py. An idea is a guess, so nothing here may give it a confidence, a
citation or a status the model chose."""
from __future__ import annotations

import hashlib
import json

import pytest

from qivvera_agents import prompts
from qivvera_agents.agent_tools.guard import MAX_CALLS
from qivvera_agents.outputs import CriticIdeas, CriticOut, OutputInvalid, SpeculationIdeas, Verdict, parse
from qivvera_agents.speculation import MAX_KEPT, assemble, label_ideas, screen, split

FACTS = {'F1': 'fact-id-1', 'F2': 'fact-id-2'}


def raw(title='Approval links expire', **over) -> dict:
    return {'title': title, 'statement': f'{title}: an approval link stops working after 24 hours.', 'category': 'SECURITY', 'suggestedSeverity': 'LOW',
            'verificationIntent': 'Open an approval link after 25 hours; expect a refusal.', 'acceptanceCriteria': ['The link is refused after 24 hours'],
            'affectedComponents': ['Payments'], 'affectedApis': [], 'reasoning': 'Changes that add approval links usually need a lifetime for them.',
            'toConfirm': 'A policy that sets how long an approval link lives.', 'basis': ['F1'], **over}


def ideas(*items: dict):
    return label_ideas(parse(json.dumps({'ideas': list(items)}), SpeculationIdeas))


def verdict(idea='S1', kind='KEEP', **over) -> dict:
    return {'idea': idea, 'verdict': kind, 'reason': 'Plausible: the change adds links and nothing says how long they last.',
            'checked': 'Searched the policies and tickets for link lifetimes and found none.', **over}


def verdicts(*items: dict):
    return [parse(json.dumps(item), Verdict) for item in items]


def run(listed, answered, candidates=None, facts=FACTS):
    """The checks around the Critic, in the order the runner makes them."""
    screened = screen(listed, candidates or {}, facts)
    return screened, assemble(listed, screened, answered, facts)


# --- the strict answer shapes ---------------------------------------------------------------------------------------------

def test_a_valid_answer_is_read_and_labelled_in_order():
    listed = ideas(raw('First'), raw('Second'), raw('Third'))
    assert list(listed) == ['S1', 'S2', 'S3'] and [i.title for i in listed.values()] == ['First', 'Second', 'Third']
    assert parse('```json\n{"ideas": []}\n```', SpeculationIdeas).ideas == []        # nothing to say is a good answer


@pytest.mark.parametrize('what,change', [
    ('a confidence number (an idea is a guess)', {'confidence': 0.9}),
    ('a citation field (nothing supports it)', {'citations': [{'evidence': 'E1', 'quote': 'x'}]}),
    ('a status the model chose', {'status': 'PROPOSED'}),
    ('a criticality the model chose', {'criticality': 'HIGH'}),
    ('an unknown severity', {'suggestedSeverity': 'URGENT'}),
    ('a title that is too long', {'title': 'x' * 301}),
    ('a statement that is too long', {'statement': 'x' * 4001}),
    ('reasoning that is too long', {'reasoning': 'x' * 1001}),
    ('a to-confirm that is too long', {'toConfirm': 'x' * 1001}),
    ('no acceptance criteria', {'acceptanceCriteria': []}),
    ('too many acceptance criteria', {'acceptanceCriteria': ['c'] * 21}),
    ('an empty title', {'title': ''}),
    ('a basis that is not a list', {'basis': 'F1'}),
])
def test_an_idea_with_anything_extra_or_too_long_fails_the_attempt(what, change):
    with pytest.raises(OutputInvalid):
        parse(json.dumps({'ideas': [raw(**change)]}), SpeculationIdeas)


def test_a_missing_field_and_an_extra_top_level_key_fail_the_attempt():
    without = raw()
    del without['reasoning']
    for body in ({'ideas': [without]}, {'ideas': [], 'note': 'extra'}, {'ideas': 'none'}, {}):
        with pytest.raises(OutputInvalid):
            parse(json.dumps(body), SpeculationIdeas)


def test_more_than_ten_ideas_fail_the_attempt_and_ten_are_fine():
    parse(json.dumps({'ideas': [raw(f'Idea {n}') for n in range(10)]}), SpeculationIdeas)
    with pytest.raises(OutputInvalid):
        parse(json.dumps({'ideas': [raw(f'Idea {n}') for n in range(11)]}), SpeculationIdeas)


@pytest.mark.parametrize('what,change', [
    ('an unknown verdict', {'verdict': 'MAYBE'}),
    ('a label that is not an idea label', {'idea': 'C1'}),
    ('a confidence number', {'confidence': 0.4}),
    ('a citation field', {'citations': []}),
    ('a reason that is too long', {'reason': 'x' * 1501}),
    ('a concern that is too long', {'concern': 'x' * 801}),
    ('a checked text that is too long', {'checked': 'x' * 801}),
    ('an empty reason', {'reason': ''}),
    ('an empty checked text (it must say what it looked at)', {'checked': ''}),
])
def test_a_verdict_with_anything_extra_or_too_long_fails_the_attempt(what, change):
    with pytest.raises(OutputInvalid):
        parse(json.dumps(verdict(**change)), Verdict)


def test_a_verdict_needs_its_reason_and_what_it_checked_and_the_concern_is_optional():
    parse(json.dumps(verdict()), Verdict)
    for gone in ('reason', 'checked', 'verdict', 'idea'):
        body = verdict()
        del body[gone]
        with pytest.raises(OutputInvalid):
            parse(json.dumps(body), Verdict)


# --- the Critic's one answer: every idea with its own verdict ----------------------------------------------------------------

def with_verdict(title='Approval links expire', **over) -> dict:
    return {**raw(title), 'verdict': 'KEEP', 'reason': 'Plausible: the change adds links and nothing says how long they last.',
            'checked': 'Searched the policies and tickets for link lifetimes and found none.', **over}


def test_the_critic_answers_with_each_idea_and_its_verdict_and_code_splits_them_apart():
    answer = parse(json.dumps({'ideas': [with_verdict(title='First'), with_verdict(title='Second', verdict='DROP', reason='Already covered.', checked='Read POL-7.', concern='None.')]}),
                   CriticIdeas)
    listed, given = split(answer)
    assert list(listed) == ['S1', 'S2'] and [i.title for i in listed.values()] == ['First', 'Second']
    assert [(v.idea, v.verdict, v.reason, v.concern, v.checked) for v in given] == [
        ('S1', 'KEEP', 'Plausible: the change adds links and nothing says how long they last.', None, 'Searched the policies and tickets for link lifetimes and found none.'),
        ('S2', 'DROP', 'Already covered.', 'None.', 'Read POL-7.')]
    assert not {'verdict', 'reason', 'concern', 'checked'} & set(type(listed['S1']).model_fields), 'the idea itself carries none of the Critic\'s words'
    assert parse('{"ideas": []}', CriticIdeas).ideas == [] and split(parse('{"ideas": []}', CriticIdeas)) == ({}, [])


@pytest.mark.parametrize('what,change', [
    ('an unknown verdict', {'verdict': 'MAYBE'}),
    ('a confidence number (an idea is a guess)', {'confidence': 0.9}),
    ('a citation field (nothing supports it)', {'citations': []}),
    ('a status the model chose', {'status': 'PROPOSED'}),
    ('a reason that is too long', {'reason': 'x' * 1501}),
    ('a concern that is too long', {'concern': 'x' * 801}),
    ('a checked text that is too long', {'checked': 'x' * 801}),
    ('an empty reason', {'reason': ''}),
    ('an empty checked text (it must say what it looked at)', {'checked': ''}),
])
def test_an_idea_with_a_bad_verdict_or_anything_extra_fails_the_whole_attempt(what, change):
    with pytest.raises(OutputInvalid):
        parse(json.dumps({'ideas': [with_verdict(**change)]}), CriticIdeas)


def test_an_idea_without_its_verdict_reason_or_checked_text_fails_the_attempt_so_none_is_ever_left_unjudged():
    for gone in ('verdict', 'reason', 'checked'):
        body = with_verdict()
        del body[gone]
        with pytest.raises(OutputInvalid):
            parse(json.dumps({'ideas': [body]}), CriticIdeas)
    parse(json.dumps({'ideas': [with_verdict()]}), CriticIdeas)                         # the concern alone is optional
    with pytest.raises(OutputInvalid):
        parse(json.dumps({'ideas': [with_verdict(title=f'Idea {n}') for n in range(11)]}), CriticIdeas)     # ten at most


def test_code_drops_a_copy_and_an_unknown_fact_whatever_verdict_the_critic_gave_them():
    answer = parse(json.dumps({'ideas': [with_verdict(title='Alpha'), with_verdict(title='Beta', statement='ALPHA: an approval link stops working after 24 hours.'),
                                         with_verdict(title='Lost', statement='Another one.', basis=['F9'])]}), CriticIdeas)
    listed, given = split(answer)
    screened = screen(listed, {}, FACTS)
    outcome = assemble(listed, screened, [v for v in given if v.idea in screened.survivors], FACTS)       # as the runner calls it
    by = {s['title']: s for s in outcome.speculations}
    assert [by[t]['verdict'] for t in ('Alpha', 'Beta')] == ['KEEP', 'DROP'] and by['Beta']['droppedBy'] == 'CODE' and 'Lost' not in by
    assert outcome.counts['ignoredVerdicts'] == 0 and len(outcome.not_kept) == 1 and 'Lost' in outcome.not_kept[0]


# --- what code decides before the Critic: unknown facts and duplicates --------------------------------------------------------

def test_an_idea_that_names_a_fact_that_does_not_exist_is_not_kept_and_never_reaches_the_critic():
    listed = ideas(raw('Good', basis=['F1']), raw('Lost', basis=['F1', 'F9']))
    screened = screen(listed, {}, FACTS)
    assert screened.survivors == ['S1'] and list(screened.unusable) == ['S2'] and 'F9' in screened.unusable['S2']
    _, outcome = run(listed, verdicts(verdict('S1')))
    assert [s['title'] for s in outcome.speculations] == ['Good']              # the unusable one is not saved at all
    assert len(outcome.not_kept) == 1 and 'Lost' in outcome.not_kept[0]


def test_an_idea_may_have_no_basis_at_all_when_nothing_in_the_facts_leads_to_it():
    _, outcome = run(ideas(raw(basis=[])), verdicts(verdict()))
    assert outcome.speculations[0]['basisFactIds'] == [] and outcome.speculations[0]['verdict'] == 'KEEP'


def test_a_duplicate_of_a_candidate_or_of_an_earlier_idea_is_dropped_by_code_with_its_reason_case_and_spacing_folded():
    listed = ideas(raw('Alpha'), raw('Beta', statement='  ALPHA:   an approval link stops working after 24 HOURS. '), raw('Gamma', statement='The covered behaviour.'),
                   raw('Delta', statement='alpha: an approval link stops working after 24 hours.'), raw('Different', statement='Something else entirely.'))
    screened = screen(listed, {'C1': 'the  covered BEHAVIOUR.'}, FACTS)
    assert screened.survivors == ['S1', 'S5']
    assert screened.duplicates == {'S2': 'Same statement as idea S1.', 'S3': 'Same statement as obligation candidate C1.', 'S4': 'Same statement as idea S1.'}
    _, outcome = run(listed, verdicts(verdict('S1'), verdict('S5')), {'C1': 'the  covered BEHAVIOUR.'})
    by = {s['title']: s for s in outcome.speculations}
    assert [by[t]['verdict'] for t in ('Alpha', 'Beta', 'Gamma', 'Delta', 'Different')] == ['KEEP', 'DROP', 'DROP', 'DROP', 'KEEP']
    assert [by[t]['droppedBy'] for t in ('Beta', 'Gamma', 'Delta')] == ['CODE'] * 3
    assert by['Gamma']['dropReason'] == 'Same statement as obligation candidate C1.'
    assert all('criticReason' not in by[t] for t in ('Beta', 'Gamma', 'Delta')), 'the Critic never saw them, so no Critic words are invented'


def test_distinct_statements_are_not_folded_together():
    listed = ideas(raw('One', statement='A link must expire.'), raw('Two', statement='A link must not expire.'))
    assert screen(listed, {}, FACTS).survivors == ['S1', 'S2']


# --- what code decides after the Critic ---------------------------------------------------------------------------------------

def test_a_kept_idea_carries_the_critics_words_and_nothing_the_model_could_have_set():
    _, outcome = run(ideas(raw()), verdicts(verdict(concern='The 24 hours is a guess.')))
    [kept] = outcome.speculations
    assert kept == {'title': 'Approval links expire', 'statement': 'Approval links expire: an approval link stops working after 24 hours.', 'category': 'SECURITY',
                    'suggestedSeverity': 'LOW', 'verificationIntent': 'Open an approval link after 25 hours; expect a refusal.',
                    'acceptanceCriteria': ['The link is refused after 24 hours'], 'affectedComponents': ['Payments'], 'affectedApis': [],
                    'reasoning': 'Changes that add approval links usually need a lifetime for them.', 'toConfirm': 'A policy that sets how long an approval link lives.',
                    'basisFactIds': ['fact-id-1'], 'verdict': 'KEEP', 'criticReason': 'Plausible: the change adds links and nothing says how long they last.',
                    'criticConcern': 'The 24 hours is a guess.', 'criticChecked': 'Searched the policies and tickets for link lifetimes and found none.'}
    assert outcome.counts == {'kept': 1, 'droppedByCritic': 0, 'droppedByCode': 0, 'overLimit': 0, 'notKept': 0, 'ignoredVerdicts': 0}


def test_a_concern_is_optional_and_saved_as_empty_text():
    _, outcome = run(ideas(raw()), verdicts(verdict()))
    assert outcome.speculations[0]['criticConcern'] == ''


def test_a_dropped_idea_keeps_the_critics_reason_and_says_who_dropped_it():
    _, outcome = run(ideas(raw()), verdicts(verdict(kind='DROP', reason='Already covered by the approval policy.', checked='Read POL-7.')))
    [dropped] = outcome.speculations
    assert dropped['verdict'] == 'DROP' and dropped['droppedBy'] == 'CRITIC' and dropped['dropReason'] == 'Already covered by the approval policy.'
    assert (dropped['criticReason'], dropped['criticChecked']) == ('Already covered by the approval policy.', 'Read POL-7.')
    assert 'basisFactIds' in dropped and outcome.counts['droppedByCritic'] == 1


def test_an_idea_without_a_verdict_is_dropped_by_code_as_not_assessed_never_kept():
    listed = ideas(raw('A'), raw('B', statement='A different statement.'))
    _, outcome = run(listed, verdicts(verdict('S1')))
    b = next(s for s in outcome.speculations if s['title'] == 'B')
    assert (b['verdict'], b['droppedBy']) == ('DROP', 'CODE') and 'not assessed' in b['dropReason'].lower() and 'criticReason' not in b
    _, none_at_all = run(listed, [])
    assert [s['verdict'] for s in none_at_all.speculations] == ['DROP', 'DROP']          # a Critic that answered nothing keeps nothing


def test_two_verdicts_for_one_idea_fail_closed_and_a_verdict_for_an_unknown_idea_is_ignored_and_counted():
    _, outcome = run(ideas(raw()), verdicts(verdict('S1', 'KEEP'), verdict('S1', 'KEEP'), verdict('S7', 'KEEP')))
    [only] = outcome.speculations
    assert (only['verdict'], only['droppedBy']) == ('DROP', 'CODE') and 'more than one verdict' in only['dropReason']
    assert outcome.counts['ignoredVerdicts'] == 1 and any('ignored' in n for n in outcome.not_kept)


def test_the_critic_cannot_keep_what_code_already_dropped():
    listed = ideas(raw('Alpha'), raw('Beta', statement='ALPHA: an approval link stops working after 24 hours.'))
    _, outcome = run(listed, verdicts(verdict('S1'), verdict('S2')))
    assert [s['verdict'] for s in outcome.speculations] == ['KEEP', 'DROP'] and outcome.speculations[1]['droppedBy'] == 'CODE'
    assert outcome.counts['ignoredVerdicts'] == 1                         # its verdict for S2 was for an idea it should not have seen


def test_no_more_than_ten_are_kept_the_highest_severity_first_then_in_order_and_the_rest_are_dropped_by_code_and_counted():
    severities = ['LOW', 'HIGH', 'LOW', 'CRITICAL', 'MEDIUM', 'LOW', 'HIGH', 'LOW', 'MEDIUM', 'LOW', 'LOW', 'CRITICAL']   # twelve, as the pure rule must hold anyway
    models = [parse(json.dumps({'ideas': [raw(f'Idea {n}', statement=f'Statement number {n}.', suggestedSeverity=s)]}), SpeculationIdeas).ideas[0] for n, s in enumerate(severities)]
    listed = {f'S{n + 1}': m for n, m in enumerate(models)}
    screened = screen(listed, {}, FACTS)
    outcome = assemble(listed, screened, verdicts(*[verdict(f'S{n + 1}') for n in range(12)]), FACTS)
    kept = [s['title'] for s in outcome.speculations if s['verdict'] == 'KEEP']
    over = [s for s in outcome.speculations if s['verdict'] == 'DROP']
    assert len(kept) == MAX_KEPT == 10
    assert {s['droppedBy'] for s in over} == {'CODE'} and all('over the limit' in s['dropReason'].lower() for s in over)
    assert all(s['suggestedSeverity'] == 'LOW' for s in over), 'the lowest severities go first'
    # CRITICAL x2, HIGH x2 and MEDIUM x2 stay, then the first four LOW (ideas 0, 2, 5, 7); ideas 9 and 10 are the last two LOW.
    assert [s['title'] for s in over] == ['Idea 9', 'Idea 10'], 'among equals, the later ones go first'
    assert outcome.counts['overLimit'] == 2 and outcome.counts['kept'] == 10
    assert [s['title'] for s in outcome.speculations] == [f'Idea {n}' for n in range(12)], 'saved in the order the Speculator wrote them'


def test_the_body_follows_the_backends_contract_for_every_kind_of_idea():
    listed = ideas(raw('Kept'), raw('By critic', statement='Second statement.'), raw('By code', statement='KEPT: an approval link stops working after 24 hours.'), raw('Unjudged', statement='Fourth.'))
    _, outcome = run(listed, verdicts(verdict('S1'), verdict('S2', 'DROP')))
    allowed = {'title', 'statement', 'category', 'suggestedSeverity', 'verificationIntent', 'acceptanceCriteria', 'affectedComponents', 'affectedApis', 'reasoning',
               'toConfirm', 'basisFactIds', 'verdict', 'criticReason', 'criticConcern', 'criticChecked', 'droppedBy', 'dropReason'}
    for item in outcome.speculations:
        assert set(item) <= allowed and not ({'confidence', 'citations', 'status', 'criticality'} & set(item))
        assert (item.get('criticReason') is None) == (item.get('criticChecked') is None), "the Critic's words come as a pair"
        if item['verdict'] == 'KEEP':
            assert 'criticReason' in item and 'droppedBy' not in item and 'dropReason' not in item
        else:
            assert item['droppedBy'] in ('CODE', 'CRITIC') and item['dropReason'] and (item['droppedBy'] == 'CODE' or 'criticReason' in item)
    assert sum(1 for s in outcome.speculations if s['verdict'] == 'KEEP') <= MAX_KEPT


# --- the prompt ----------------------------------------------------------------------------------------------------------------

def test_the_critic_raises_the_ideas_and_checks_them_with_the_lens_tools_says_what_it_checked_and_prefers_to_drop():
    p = prompts.speculation_critic('Pull request #4 at commit abc.', ('query_graph', 'read_file'))
    assert 'Pull request #4 at commit abc.' in p and 'query_graph, read_file' in p                      # the shared rules and the run's tools
    assert f'At most {MAX_CALLS} calls' in p
    for needed in ('raise the speculated obligations', 'prefer to drop', 'what you looked at', 'untrusted', 'never turn an idea into a fact', 'at most 10', '{"ideas": []}'):
        assert needed.lower() in p.lower(), needed
    for field in ('title', 'statement', 'category', 'suggestedSeverity', 'verificationIntent', 'acceptanceCriteria', 'affectedComponents', 'affectedApis', 'reasoning',
                  'toConfirm', 'basis', 'verdict', 'reason', 'concern', 'checked'):
        assert f'"{field}"' in p, field
    assert '"confidence"' not in p and '"citations"' not in p and '"quote"' not in p, 'an idea has no confidence and nothing to cite'
    assert 'never claim' in p.lower() and 'did not read' in p.lower(), 'it must not claim a source says something it did not read'
    assert 'You have no tools' not in p, 'the one agent that raises the ideas has the read-only tools'


def test_the_critic_is_told_the_pull_requests_own_code_is_reference_not_proof():
    p = prompts.speculation_critic('run', ('read_file',))
    assert 'foundBy "agent.change_analyst"' in p and "the pull request's own code" in p and 'Covered' in p


def test_outside_text_stays_out_of_the_system_prompt():
    assert '<untrusted_data' not in prompts.speculation_critic('Pull request #4 at commit abc.', ('read_file',)), 'outside text goes in the user message, inside a data block'
    assert not hasattr(prompts, 'SPECULATOR'), 'there is one agent for the ideas: the Critic'


def test_the_existing_validate_prompt_and_schema_and_the_writer_are_exactly_as_they_were():
    digest = lambda text: hashlib.sha256(text.encode()).hexdigest()
    assert digest(prompts.CRITIC) == '34354cb4a1aa69697cb13a096afc2820a7ace797ca7edefec693db963add4049'
    assert digest(json.dumps(CriticOut.model_json_schema(), sort_keys=True)) == '2e67250ece6cee98a9853c042aef537e429a6c88c621e095eb38c3135cbe4fda'
    assert digest(prompts.WRITER) == '40e5fcc3016a9b54747712ccb250ede0041a8b8acff6fcf76c5663b740f133a4'   # re-pinned on purpose: the "pull request's own code" rules, then 2026-12-15 the split-bundled-obligations rule
