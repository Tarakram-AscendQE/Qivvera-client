"""Test coverage (spec/verification-workflow/SPEC-test-coverage.md), the pure part: no model, database or network.

- read_scripts: the automation repository's tests, each with its own lines and the endpoints it reaches, directly or through a
  helper it calls.
- candidates: the tests that may check an obligation, with why: a shared Xray or Jira key, or a shared endpoint. A candidate is
  never "covered" by itself: obligations share stories and endpoints.
- make_batches, shown: what the Test Coverage Analyst reads. Every test when they fit, else only the candidates, and then
  nothing can be called missing.
- check_answer: what code keeps of the analyst's answer. A match counts only when its quote is copied exactly from that test. A
  CONFLICT (the test contradicts the obligation, D30) also needs the words it contradicts, copied exactly from the obligation or
  from a policy linked to it.
- assess: one obligation's two statuses (test script, test case) and the snapshot of the tests behind them.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

from .codegraph.parse import FileFacts
from .outputs import CoverageOut, OutputInvalid

BATCH_SIZE = 10
SCRIPT_LIMIT = 200_000          # characters of test code one call is given
CASE_LIMIT = 120_000            # characters of Xray test cases one call is given
HELPER_DEPTH = 3
QUOTE_LENGTH = range(8, 501)
CANDIDATE_LIMIT = 20            # candidates with no answer kept per obligation and source; the rest are counted
SOURCES = ('SCRIPT', 'CASE')


@dataclass
class ScriptTest:
    path: str
    title: str                  # with the titles of its describe blocks
    start_line: int
    end_line: int
    modifier: str
    names: str                  # title, tags and annotations: where a key is looked for
    requests: list[str]
    text: str                   # its own lines
    helpers: frozenset[str]     # the files of the helpers it calls
    name: str                   # its own title, without the describe blocks: what a test run reports


@dataclass
class Repository:
    files: dict[str, str]       # path → source, every file that was parsed
    tests: list[ScriptTest]
    complete: bool              # False: some files were not read, so nothing can be called missing


def read_scripts(files: dict[str, str], facts: list[FileFacts], *, complete: bool) -> Repository:
    helpers: dict[str, list] = {}
    for file in facts:
        for symbol in file.symbols:
            if symbol.name != '<module>':
                helpers.setdefault(symbol.name, []).append((file.path, symbol))

    def reach(calls, requests) -> tuple[list[str], frozenset[str]]:
        found, seen, pending, used = set(requests), set(), list(calls), set()
        for _ in range(HELPER_DEPTH):
            following = []
            for name in pending:
                if name in seen:
                    continue
                seen.add(name)
                for path, symbol in helpers.get(name, []):
                    used.add(path)
                    found |= symbol.requests
                    following += symbol.calls
            pending = following
        return sorted(found), frozenset(used)

    tests = []
    for file in sorted(facts, key=lambda f: f.path):
        lines = files[file.path].splitlines()
        for test in file.tests:
            requests, used = reach(test.calls, test.requests)
            tests.append(ScriptTest(file.path, test.full_title, test.start_line, test.end_line, test.modifier,
                                    ' '.join([test.full_title, *test.tags, *test.annotations]), requests,
                                    '\n'.join(lines[test.start_line - 1:test.end_line]), used, test.title))
    return Repository(files, tests, complete)


def names_key(text: str, key: str) -> bool:
    """`key` as a whole key: VP-1 is not VP-17, and not A-VP-1."""
    return re.search(rf'(?<![A-Za-z0-9_-]){re.escape(key)}(?![0-9])', text) is not None


def api_matches(api: str, request: str) -> bool:
    """Whether a test's 'METHOD /path' reaches an obligation's endpoint. ':id' in the obligation matches any segment; a value only
    known when the test runs (':param') never matches a fixed segment."""
    def parts(line: str) -> tuple[str, list[str]]:
        method, _, path = line.strip().partition(' ')
        return method.upper(), [s for s in re.split(r'[?#]', path.strip(), maxsplit=1)[0].split('/') if s]
    (method, wanted), (used, segments) = parts(api), parts(request)
    return (method == used and len(wanted) == len(segments) and len(wanted) > 0
            and all(w.startswith((':', '{')) or w == s for w, s in zip(wanted, segments)))


@dataclass
class Candidates:
    scripts: list[tuple[ScriptTest, list[str]]]
    cases: list[tuple[dict, list[str]]]


def candidates(obligation: dict, repo: Repository, cases: list[dict]) -> Candidates:
    jira = obligation.get('jiraKeys') or []
    linked = [(case, [f'Linked to {", ".join(shared)}']) for case in cases
              if (shared := sorted(set(case.get('linkedIssueKeys') or []) & set(jira)))]
    scripts = []
    for test in repo.tests:
        why = [f'Names the Xray test {case["key"]}, linked to {", ".join(sorted(set(case["linkedIssueKeys"]) & set(jira)))}'
               for case, _ in linked if names_key(test.names, case['key'])]
        why += [f'Names {key}' for key in jira if names_key(test.names, key)]
        why += [f'Calls {api}' for api in obligation.get('apis') or [] if any(api_matches(api, r) for r in test.requests)]
        if why:
            scripts.append((test, why))
    return Candidates(scripts, linked)


@dataclass
class Batch:
    obligations: list[tuple[str, dict]]              # ('O1', obligation)
    scripts: list[tuple[str, ScriptTest]]            # ('S1', test)
    cases: list[tuple[str, dict]]                    # ('T1', case)
    files: dict[str, str]                            # the test code this call reads
    saw_all_scripts: bool
    saw_all_cases: bool


def _case_text(case: dict) -> str:
    return f'{case.get("summary") or ""}\n{case.get("steps") or ""}'


def make_batches(obligations: list[dict], repo: Repository, cases: list[dict]) -> list[Batch]:
    """Raises OverflowError when even the candidates of one batch do not fit: nothing is cut."""
    batches = []
    for start in range(0, len(obligations), BATCH_SIZE):
        group = obligations[start:start + BATCH_SIZE]
        found = [candidates(o, repo, cases) for o in group]
        saw_all_scripts = sum(map(len, repo.files.values())) <= SCRIPT_LIMIT
        if saw_all_scripts:
            files, tests = repo.files, repo.tests
        else:
            paths = {path for c in found for test, _ in c.scripts for path in {test.path, *test.helpers}}
            files = {path: text for path, text in repo.files.items() if path in paths}
            tests = [t for t in repo.tests if t.path in {test.path for c in found for test, _ in c.scripts}]
        saw_all_cases = sum(len(_case_text(c)) for c in cases) <= CASE_LIMIT
        keys = {case['key'] for c in found for case, _ in c.cases}
        kept = cases if saw_all_cases else [c for c in cases if c['key'] in keys]
        if sum(map(len, files.values())) > SCRIPT_LIMIT or sum(len(_case_text(c)) for c in kept) > CASE_LIMIT:
            raise OverflowError('The tests that may check one batch of obligations are too large to give the analyst.')
        batches.append(Batch([(f'O{n}', o) for n, o in enumerate(group, 1)], [(f'S{n}', t) for n, t in enumerate(tests, 1)],
                             [(f'T{n}', c) for n, c in enumerate(kept, 1)], files, saw_all_scripts, saw_all_cases))
    return batches


def shown(batch: Batch) -> dict:
    """The data blocks of one call: labels and words only, never a record id."""
    return {
        'obligations': [{'label': label, 'title': o.get('title'), 'statement': o.get('statement'),
                         'acceptanceCriteria': o.get('acceptanceCriteria') or [], 'policies': o['policies'],
                         'apis': o.get('apis') or []} for label, o in batch.obligations],
        'testFiles': [{'path': path, 'source': source} for path, source in sorted(batch.files.items())],
        'testScripts': [{'label': label, 'path': t.path, 'title': t.title, 'lines': [t.start_line, t.end_line],
                         'doesNotRunAsWritten': t.modifier or False, 'calls': t.requests} for label, t in batch.scripts],
        'testCases': [{'label': label, 'key': c['key'], 'summary': c.get('summary') or '', 'steps': c.get('steps') or ''}
                      for label, c in batch.cases],
    }


def says_exactly(obligation: dict, quote: str | None) -> bool:
    """Whether `quote` is copied from one of the texts a test has to follow. The backend checks it again when it saves."""
    texts = [obligation['statement'], *(obligation.get('acceptanceCriteria') or []), *obligation['policies']]
    return quote is not None and len(quote) in QUOTE_LENGTH and any(quote in text for text in texts)


def check_answer(batch: Batch, answer: CoverageOut) -> dict[str, dict]:
    """{obligation id: {'matches': [kept], 'unverified': sources with a match that was thrown away, 'doubted': tests said to disagree
    whose two texts were not both found}}. An answer that does not name every obligation of the batch exactly once is invalid as a whole. One test is kept once for an obligation: a CONFLICT
    wins, and one that could not be checked takes the other answer about that test with it, because both cannot be right."""
    named = [entry.obligation for entry in answer.obligations]
    expected = [label for label, _ in batch.obligations]
    if sorted(named) != sorted(expected):
        raise OutputInvalid('The answer must name every obligation of the batch exactly once (' + ', '.join(expected) + ').')
    scripts, cases, obligations = dict(batch.scripts), dict(batch.cases), dict(batch.obligations)
    result = {}
    for entry in answer.obligations:
        obligation, kept, unverified, doubted = obligations[entry.obligation], {}, set(), set()
        for match in entry.matches:
            source, conflict = 'SCRIPT' if match.test.startswith('S') else 'CASE', match.verdict == 'CONFLICT'
            text = (scripts[match.test].text if match.test in scripts
                    else _case_text(cases[match.test]) if match.test in cases else None)
            if text is None or match.quote not in text or (conflict and not says_exactly(obligation, match.obligationQuote)):
                unverified.add(source)
                if conflict:
                    doubted.add(match.test)
                continue
            if match.test in kept and (not conflict or kept[match.test]['verdict'] == 'CONFLICT'):
                continue
            kept[match.test] = {'source': source, 'test': scripts.get(match.test) or cases.get(match.test), 'verdict': match.verdict,
                                'quote': match.quote, 'reason': match.reason, **({'obligationQuote': match.obligationQuote} if conflict else {})}
        result[obligation['id']] = {'matches': [m for test, m in kept.items() if m['verdict'] == 'CONFLICT' or test not in doubted],
                                    'unverified': unverified, 'doubted': doubted}
    return result


def _script_row(test: ScriptTest, why: list[str]) -> dict:
    return {'source': 'SCRIPT', 'path': test.path, 'title': test.title[:500] or '(untitled)', 'startLine': test.start_line, 'endLine': test.end_line,
            'modifier': test.modifier, 'candidate': why[:10]}


def _case_row(case: dict, why: list[str]) -> dict:
    return {'source': 'CASE', 'key': case['key'], 'summary': (case.get('summary') or '')[:500], 'updated': case.get('updated'),
            'candidate': why[:10]}


def _status(source: str, judged: list[dict], unverified: bool, found: int, total: int, asked: bool, saw_all: bool,
            unreadable: str | None) -> tuple[str, str]:
    what = 'test' if source == 'SCRIPT' else 'test case'
    runs = [m for m in judged if not (source == 'SCRIPT' and m['test'].modifier)]
    if any(m['verdict'] == 'COVERS' for m in runs):
        return 'COVERED', ''
    if judged:
        if any(m['verdict'] == 'CONFLICT' for m in judged):
            return 'NEEDS_UPDATE', f'A {what} disagrees with it.'
        if any(m['verdict'] == 'COVERS' for m in judged):
            return 'NEEDS_UPDATE', f'The {what} that checks it is marked skip, fixme or fail, so it does not run as written.'
        return 'NEEDS_UPDATE', f'A {what} checks only part of it.'
    if unreadable:
        return 'NOT_CHECKED', unreadable
    if source == 'SCRIPT' and total == 0:       # read completely, but maybe in a style the parser does not know
        return 'NOT_CHECKED', 'No test was recognised in the automation repository, so nothing is called missing.'
    if not asked:
        return 'NOT_CONFIRMED', f'Not confirmed: AI was not used. Code found {found} of {total} {what}s that may check it.'
    if unverified:
        return 'NOT_CHECKED', f'The analyst named a {what}, but its quote could not be verified.'
    if not saw_all:
        return 'NOT_CHECKED', f'There are too many {what}s for the analyst to read them all, and none it read checks this.'
    return 'MISSING', f'No {what} of the {total} read checks it.'


def assess(obligation: dict, found: Candidates, answered: dict | None, *, repo: Repository, batch: Batch | None,
           case_state: str | None, case_total: int | None = None) -> dict:
    """`answered` and `batch` are None without AI. `case_state` says why the Xray tests could not be read, or is None."""
    answered = answered or {'matches': [], 'unverified': set(), 'doubted': set()}
    rows, statuses = [], {}
    for source in SOURCES:
        judged = [m for m in answered['matches'] if m['source'] == source]
        pairs = found.scripts if source == 'SCRIPT' else found.cases
        key = (lambda t: (t.path, t.start_line)) if source == 'SCRIPT' else (lambda c: c['key'])
        row = _script_row if source == 'SCRIPT' else _case_row
        why = {key(test): reasons for test, reasons in pairs}
        for match in judged:
            rows.append({**row(match['test'], why.get(key(match['test']), [])),
                         **{k: match[k] for k in ('verdict', 'quote', 'obligationQuote', 'reason') if k in match}})
        done = {key(m['test']) for m in judged}
        rest = [(test, reasons) for test, reasons in pairs if key(test) not in done]
        rows += [{**row(test, reasons), 'verdict': None, 'quote': None, 'reason': None} for test, reasons in rest[:CANDIDATE_LIMIT]]
        total = len(repo.tests) if source == 'SCRIPT' else (case_total or 0)
        unreadable = None
        if source == 'SCRIPT' and not repo.complete:
            unreadable = 'Not every file of the automation repository could be read.'
        if source == 'CASE':
            unreadable = case_state
        saw_all = batch is not None and (batch.saw_all_scripts if source == 'SCRIPT' else batch.saw_all_cases)
        status, reason = _status(source, judged, source in answered['unverified'], len(pairs), total, batch is not None, saw_all, unreadable)
        if len(rest) > CANDIDATE_LIMIT:
            reason = f'{reason} {len(rest) - CANDIDATE_LIMIT} more candidates are not listed.'.strip()
        statuses[source] = (status, reason[:500])
    return {'obligationId': obligation['id'], 'obligationVersion': obligation['version'],
            'scriptStatus': statuses['SCRIPT'][0], 'scriptReason': statuses['SCRIPT'][1],
            'caseStatus': statuses['CASE'][0], 'caseReason': statuses['CASE'][1], 'matches': rows}
