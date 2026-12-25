"""A verification round's job (spec/verification-workflow/SPEC-policy-mapping.md) with a fake GitHub, a scripted model and a fake
backend, through the real GitHub and backend clients: VendorPay's policies read at the round's commit, one model call per batch,
the checked answer saved once, and every way the round can fail ending in one fail with a code. No credential reaches a log, a save,
a fail or the model."""
from __future__ import annotations

import base64
import io
import json
import logging
import re
import uuid

import httpx
import pytest
import yaml
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage

from qivvera_agents import prompts
from qivvera_agents.backend_client import BackendClient
from qivvera_agents.github import GitHubReader
from qivvera_agents.mapping_job import AI_OFF, NO_AI_NOTE, run_round
from qivvera_agents.policygraph import MAX_POLICY_FILES
from test_codegraph import blob_sha
from test_policy_mapping import COMMIT, SNAPSHOT, policy_yaml

GITHUB_TOKEN = 'github_pat_policies_round_secret'
OPENROUTER_KEY = 'sk-or-v1-round-secret-key'
SERVICE_TOKEN = 'service-token-for-the-backend-' + 'x' * 20
HEAD = 'a' * 40
MODEL = 'anthropic/claude-sonnet-4.5'
ROUND = str(uuid.uuid4())
SELF_APPROVAL = str(uuid.uuid4())
MASKING = str(uuid.uuid4())
FORMAT = str(uuid.uuid4())
FACTS = {name: str(uuid.uuid4()) for name in ('self', 'mask', 'ticket', 'ifsc')}


def vendorpay(extra: dict[str, bytes] | None = None) -> dict[str, bytes]:
    return {p['file']: policy_yaml(p) for p in SNAPSHOT['policies']} | (extra or {})


class GitHub:
    """The policies repository at COMMIT (and HEAD, the branch's newer commit), recording every path asked for."""

    def __init__(self, files: dict[str, bytes] | None = None, *, status: int = 200, token: str = GITHUB_TOKEN,
                 repository: str = 'acme/vendorpay-policies'):
        self.commits = {COMMIT: files if files is not None else vendorpay(), HEAD: vendorpay()}
        self.status, self.token, self.repository, self.calls = status, token, repository, []

    def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        self.calls.append(path)
        if request.headers['authorization'] != f'Bearer {self.token}' or self.status != 200 or not path.startswith(f'/repos/{self.repository}/'):
            return httpx.Response(self.status if self.status != 200 else 401, json={'message': f'Bad credentials for {self.token}'})
        if path == f'/repos/{self.repository}/git/ref/heads/main':
            return httpx.Response(200, json={'object': {'sha': HEAD}})
        if '/git/trees/' in path:
            files = self.commits[path.split('/')[-1]]
            return httpx.Response(200, json={'tree': [{'path': p, 'type': 'blob', 'sha': blob_sha(c), 'size': len(c)} for p, c in files.items()],
                                             'truncated': False})
        if '/git/blobs/' in path:
            blobs = {blob_sha(c): c for files in self.commits.values() for c in files.values()}
            return httpx.Response(200, json={'encoding': 'base64', 'content': base64.b64encode(blobs[path.split('/')[-1]]).decode()})
        return httpx.Response(404, json={'message': 'Not Found'})

    def reader(self) -> GitHubReader:
        return GitHubReader(self.token, self.repository, transport=httpx.MockTransport(self.handler))

    def blobs_read(self) -> int:
        return sum('/git/blobs/' in c for c in self.calls)


class Backend:
    """The backend's two internal routes for a round: records each call, answers as told (an answer, or an exception to raise)."""

    def __init__(self, save=None, fail=None):
        self.answers = {'save': save or httpx.Response(200, json={'status': 'AWAITING_AUTHOR'}),
                        'fail': fail or httpx.Response(200, json={'status': 'FAILED'})}
        self.calls: list[tuple[str, dict]] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        assert request.headers['authorization'] == f'Bearer {SERVICE_TOKEN}'
        action = request.url.path.rsplit('/', 1)[-1]
        assert request.url.path == f'/internal/policy-mapping-rounds/{ROUND}/{action}'
        self.calls.append((action, json.loads(request.content)))
        answer = self.answers[action]
        if isinstance(answer, Exception):
            raise answer
        return answer

    def client(self) -> BackendClient:
        return BackendClient('http://127.0.0.1:9', SERVICE_TOKEN, 'test', transport=httpx.MockTransport(self.handler))

    def only(self, action: str) -> dict:
        assert [a for a, _ in self.calls] == [action], self.calls
        return self.calls[0][1]


class Model:
    """A scripted model: each answer is a string, a function of the user message, or an exception to raise."""

    def __init__(self, *answers):
        self.answers, self.asked = list(answers), []

    def invoke(self, messages):
        self.asked.append(messages)
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return AIMessage(content=answer(messages[1].content) if callable(answer) else answer)


def obligation(oid, title, statement, facts=()):
    return {'id': oid, 'version': 2, 'title': title, 'statement': statement, 'acceptanceCriteria': ['Refused with 403'], 'components': ['bank-changes'],
            'apis': [], 'facts': [{'id': FACTS[name], 'statement': text, 'step': step} for name, text, step in facts]}


OBLIGATIONS = [
    obligation(SELF_APPROVAL, 'Prevent requester self-approval', 'The user who requested a bank account change cannot approve that change.',
               [('self', 'FIN-001 requires a second person for a bank change.', 'agent.policy_analyst')]),
    obligation(MASKING, 'Display only the last four account digits', 'The bank change screen shows only the last four digits.',
               [('mask', 'The new screen renders the account number.', 'agent.change_analyst'), ('ticket', 'VP-184 asks for masking.', 'agent.business_analyst')]),
    obligation(FORMAT, 'Validate the IFSC format', 'A request with a malformed IFSC code is refused.', [('ifsc', 'No rule names IFSC codes.', 'agent.business_analyst')]),
]


def request(**over) -> dict:
    base = {'tenant': 'test', 'applicationId': str(uuid.uuid4()), 'frozenSetId': str(uuid.uuid4()), 'roundId': ROUND, 'round': 1,
            'policies': {'repository': 'acme/vendorpay-policies', 'defaultBranch': 'main', 'ref': 'COMMIT', 'commit': COMMIT},
            'model': MODEL, 'obligations': OBLIGATIONS}
    return {**base, **over}


def run(req=None, *, github=None, backend=None, model=None, external_ai=True):
    github, backend, model = github or GitHub(), backend or Backend(), model or Model()
    with github.reader() as reader, backend.client() as client:
        outcome = run_round(req or request(), github=reader, backend=client, model_for=lambda: model, external_ai=external_ai)
    return outcome, github, backend, model


def labels(user_message: str) -> dict[str, str]:
    """policy obligation id → its P-label, as the Policy Analyst was shown them."""
    data = json.loads(re.search(r'<untrusted_data name="policies">\n(.*?)\n</untrusted_data>', user_message, re.DOTALL).group(1))
    return {p['obligationId']: p['label'] for p in data}


def answer_for(entries):
    """An answer built from what the model was shown: entries name policy obligation ids, turned into the labels it saw."""
    def build(user_message: str) -> str:
        shown = labels(user_message)
        out = []
        for entry in entries:
            if 'links' in entry:
                entry = {**entry, 'links': [{**link, 'policy': shown.get(link['policy'], link['policy'])} for link in entry['links']]}
            out.append(entry)
        return '```json\n' + json.dumps({'obligations': out}) + '\n```'
    return build


SUGGESTION = {'title': 'Validate bank identifiers', 'rule': 'A bank change request with a malformed IFSC code must be refused before it is stored.',
              'severity': 'medium', 'appliesTo': {'components': ['bank-changes']}, 'reasons': [{'text': 'No VendorPay policy names IFSC codes.', 'facts': ['F4', 'F4']}]}
VENDORPAY_ANSWER = answer_for([
    {'obligation': 'O1', 'links': [{'policy': 'FIN-001.1', 'quote': 'cannot approve it', 'reason': 'The requester approving is what FIN-001.1 forbids.'},
                                   {'policy': 'FIN-001.3', 'quote': 'The Requester and the approver', 'reason': 'Case differs from the policy.'}]},
    {'obligation': 'O2', 'links': [{'policy': 'SEC-001.1', 'quote': 'Screens show only the last four digits of any bank account.', 'reason': 'Same rule.'}]},
    {'obligation': 'O3', 'suggestion': SUGGESTION}])


@pytest.fixture
def logged():
    """Everything the job logs, with no secret filter: the job itself must never log a credential."""
    stream, handler = io.StringIO(), logging.StreamHandler()
    handler.setStream(stream)
    log = logging.getLogger('qivvera_agents')
    old_level = log.level
    log.addHandler(handler)
    log.setLevel(logging.DEBUG)
    yield stream
    log.removeHandler(handler)
    log.setLevel(old_level)


def no_credential_in(*texts: str) -> None:
    for text in texts:
        assert GITHUB_TOKEN not in text and OPENROUTER_KEY not in text and SERVICE_TOKEN not in text


# --- A round that saves ------------------------------------------------------------------------------------------------------------

def test_a_vendorpay_round_saves_the_checked_links_and_suggestion_once(logged):
    outcome, github, backend, model = run(model=Model(VENDORPAY_ANSWER))
    assert outcome == 'SAVED 2 proposals, 1 suggestions'
    saved = backend.only('save')
    assert (saved['tenant'], saved['commit'], saved['model']) == ('test', COMMIT, MODEL)
    assert len(saved['policies']) == 14 and all('appliesTo' not in row for row in saved['policies'])
    by_id = {row['policyObligationId']: row['label'] for row in saved['policies']}
    assert saved['proposals'] == [
        {'obligationId': SELF_APPROVAL, 'obligationVersion': 2, 'policyLabel': by_id['FIN-001.1'], 'quote': 'cannot approve it',
         'reason': 'The requester approving is what FIN-001.1 forbids.'},
        {'obligationId': MASKING, 'obligationVersion': 2, 'policyLabel': by_id['SEC-001.1'],
         'quote': 'Screens show only the last four digits of any bank account.', 'reason': 'Same rule.'}]
    [suggestion] = saved['suggestions']
    assert (suggestion['obligationId'], suggestion['label'], suggestion['shownSeverity']) == (FORMAT, 'SUGGESTED-1', 'medium')
    assert suggestion['reasons'] == [{'text': 'No VendorPay policy names IFSC codes.', 'factIds': [FACTS['ifsc']]}], 'a fact cited twice is saved once'
    assert yaml.safe_load(suggestion['yamlText'])['id'] == 'SUGGESTED-1'
    # The inexact quote ("Requester" with a capital) was thrown away, and the note says so.
    assert saved['note'].startswith('Code threw away 1 of the Policy Analyst\'s proposals: "Prevent requester self-approval": Its quote')
    # One call, with the job's prompt and the data as untrusted blocks of labels: no record id, commit or credential.
    [(system, human)] = model.asked
    assert isinstance(system, SystemMessage) and system.content == prompts.POLICY_MAPPER and isinstance(human, HumanMessage)
    assert human.content.startswith(prompts.POLICY_MAPPER_ASK) and human.content.count('<untrusted_data name=') == 2
    assert not any(record in human.content for record in (SELF_APPROVAL, MASKING, FORMAT, *FACTS.values(), COMMIT))
    obligations = json.loads(re.search(r'<untrusted_data name="obligations">\n(.*?)\n</untrusted_data>', human.content, re.DOTALL).group(1))
    assert obligations[0]['hints'] == [by_id['FIN-001.1'], by_id['FIN-001.2'], by_id['FIN-001.3']], 'the part 1 Policy Analyst named FIN-001'
    assert [f['label'] for o in obligations for f in o['facts']] == ['F1', 'F2', 'F3', 'F4']
    no_credential_in(json.dumps(backend.calls), human.content, logged.getvalue())


def test_obligations_go_in_batches_of_30_one_model_call_each_and_suggestion_numbers_run_across_the_round():
    many = [obligation(str(uuid.uuid4()), f'Rule {n}', f'Statement {n}.') for n in range(31)]
    first = json.dumps({'obligations': [{'obligation': f'O{n}', 'suggestion': {**SUGGESTION, 'reasons': [{'text': 'None.', 'facts': []}]}}
                                        for n in range(1, 31)]})
    second = json.dumps({'obligations': [{'obligation': 'O1', 'suggestion': {**SUGGESTION, 'reasons': [{'text': 'None.', 'facts': []}]}}]})
    outcome, _, backend, model = run(request(obligations=many), model=Model(first, second))
    assert len(model.asked) == 2 and outcome == 'SAVED 0 proposals, 31 suggestions'
    saved = backend.only('save')
    assert [s['label'] for s in saved['suggestions']] == [f'SUGGESTED-{n}' for n in range(1, 32)]
    assert [s['obligationId'] for s in saved['suggestions']] == [o['id'] for o in many]


def test_a_round_without_ai_sends_nothing_to_a_model_and_saves_the_pinned_list_with_a_note():
    def no_model():
        raise AssertionError('no model may be built for a round without AI')
    github, backend = GitHub(), Backend()
    with github.reader() as reader, backend.client() as client:
        outcome = run_round(request(model=None), github=reader, backend=client, model_for=no_model, external_ai=True)
    assert outcome == 'SAVED 0 proposals, 0 suggestions'
    saved = backend.only('save')
    assert (saved['model'], saved['note'], saved['proposals'], saved['suggestions'], len(saved['policies'])) == (None, NO_AI_NOTE, [], [], 14)


def test_a_check_again_round_reads_the_branch_head_and_saves_that_commit():
    head = request(round=2, policies={'repository': 'acme/vendorpay-policies', 'defaultBranch': 'main', 'ref': 'HEAD', 'commit': None})
    _, github, backend, _ = run(head, model=Model(VENDORPAY_ANSWER))
    assert github.calls[0] == '/repos/acme/vendorpay-policies/git/ref/heads/main' and f'/repos/acme/vendorpay-policies/git/trees/{HEAD}' in github.calls
    saved = backend.only('save')
    assert saved['commit'] == HEAD and {row['commitSha'] for row in saved['policies']} == {HEAD}


# --- A round that fails ------------------------------------------------------------------------------------------------------------

def test_a_model_error_fails_the_round_without_a_retry_and_never_shows_the_errors_text(logged):
    outcome, _, backend, model = run(model=Model(RuntimeError(f'401 Unauthorized for key {OPENROUTER_KEY}'), VENDORPAY_ANSWER))
    assert outcome == 'FAILED MODEL_FAILED' and len(model.asked) == 1, 'one call per batch, never repeated'
    failed = backend.only('fail')
    assert failed == {'tenant': 'test', 'code': 'MODEL_FAILED', 'commit': COMMIT,
                      'message': 'The model gave no answer for batch 1 of 1 (RuntimeError), so nothing was saved. Use Check again.'}
    no_credential_in(json.dumps(backend.calls), logged.getvalue())


@pytest.mark.parametrize('answer, problem', [
    ('I could not decide.', 'no readable JSON object'),
    (json.dumps({'obligations': [{'obligation': 'O1', 'links': [{'policy': 'P3', 'quote': 'x', 'reason': 'y'}]}]}), 'every obligation'),
    (json.dumps({'obligations': [{'obligation': f'O{n}', 'suggestion': SUGGESTION} for n in (1, 2, 3)], 'confidence': 1}), 'not the expected JSON'),
])
def test_an_invalid_answer_fails_the_round_once_with_the_reason_and_no_retry(answer, problem):
    outcome, _, backend, model = run(model=Model(answer, VENDORPAY_ANSWER))
    assert outcome == 'FAILED ANSWER_INVALID' and len(model.asked) == 1
    failed = backend.only('fail')
    assert failed['message'].startswith('The Policy Analyst\'s answer for batch 1 of 1 was not valid, so nothing was saved: ')
    assert problem in failed['message'] and len(failed['message']) <= 500


def test_when_a_later_batch_fails_nothing_of_the_earlier_batches_is_saved():
    many = [obligation(str(uuid.uuid4()), f'Rule {n}', f'Statement {n}.') for n in range(31)]
    first = json.dumps({'obligations': [{'obligation': f'O{n}', 'suggestion': SUGGESTION | {'reasons': [{'text': 'None.', 'facts': []}]}}
                                        for n in range(1, 31)]})
    outcome, _, backend, model = run(request(obligations=many), model=Model(first, 'not json'))
    assert outcome == 'FAILED ANSWER_INVALID' and len(model.asked) == 2
    assert backend.only('fail')['message'].startswith('The Policy Analyst\'s answer for batch 2 of 2 was not valid')


def test_with_external_ai_switched_off_a_round_with_a_confirmed_model_fails_and_nothing_is_read_or_sent():
    def no_model():
        raise AssertionError('no model may be built with external AI off')
    github, backend = GitHub(), Backend()
    with github.reader() as reader, backend.client() as client:
        outcome = run_round(request(), github=reader, backend=client, model_for=no_model, external_ai=False)
    assert outcome == 'FAILED EXTERNAL_AI_DISABLED' and github.calls == []
    assert backend.only('fail') == {'tenant': 'test', 'code': 'EXTERNAL_AI_DISABLED', 'message': AI_OFF}


def test_unreadable_policy_files_fail_the_round_naming_them_and_a_file_too_large_is_never_downloaded():
    big = b'id: BIG-1\ntitle: Big\n' + b'#' * (256 * 1024)
    files = vendorpay({'policies/finance/broken.yaml': b'id: [unclosed', 'policies/huge.yaml': big,
                       'policies/twice.yaml': policy_yaml(SNAPSHOT['policies'][0])})
    github = GitHub(files)
    outcome, _, backend, model = run(github=github)
    assert outcome == 'FAILED POLICY_FILES_UNREADABLE' and model.asked == []
    later = max(SNAPSHOT['policies'][0]['file'], 'policies/twice.yaml')       # the reader keeps the id's first file, by path
    assert backend.only('fail') == {'tenant': 'test', 'code': 'POLICY_FILES_UNREADABLE', 'commit': COMMIT, 'files': sorted([
        {'file': 'policies/finance/broken.yaml', 'reason': 'Not readable YAML.'},
        {'file': 'policies/huge.yaml', 'reason': 'The file is larger than 256 KB.'},
        {'file': later, 'reason': f'Policy id {SNAPSHOT["policies"][0]["id"]} appears in more than one file.'}], key=lambda f: f['file'])}
    assert f'/repos/acme/vendorpay-policies/git/blobs/{blob_sha(big)}' not in github.calls


def test_with_500_policy_files_the_round_fails_before_any_file_is_read():
    files = {f'policies/p{n:03}.yaml': f'id: P-{n}\ntitle: P {n}\n'.encode() for n in range(MAX_POLICY_FILES)}
    github = GitHub(files)
    outcome, _, backend, _ = run(github=github)
    assert outcome == 'FAILED POLICIES_TOO_LARGE' and github.blobs_read() == 0
    assert backend.only('fail')['message'] == ('The policies repository has 500 policy files; a round reads at most 499, and the list is '
                                               'never cut down.')


def test_a_policy_the_round_cannot_pin_exactly_fails_with_its_code():
    pasted = yaml.safe_dump({'id': 'SUGGESTED-1', 'title': 'Pasted in unchanged', 'obligations': [{'id': 'SUGGESTED-1.1', 'statement': 'x'}]}).encode()
    outcome, _, backend, _ = run(github=GitHub(vendorpay({'policies/suggested.yaml': pasted})))
    assert outcome == 'FAILED POLICY_ID_RESERVED'
    assert 'SUGGESTED-1 is a suggestion\'s label' in backend.only('fail')['message']


def test_github_refusing_fails_the_round_with_its_code_and_never_the_token(logged):
    outcome, _, backend, model = run(github=GitHub(status=401))
    assert outcome == 'FAILED POLICIES_READ_FAILED' and model.asked == []
    assert backend.only('fail') == {'tenant': 'test', 'code': 'POLICIES_READ_FAILED', 'commit': COMMIT, 'message':
                                    'The policies repository could not be read (UPSTREAM_HTTP_401). Check that its token can read it, then use Check again.'}
    no_credential_in(json.dumps(backend.calls), logged.getvalue())


def test_an_unexpected_error_still_ends_the_round_with_one_fail(logged):
    def unbuildable():      # as openrouter_model refuses a model id it cannot use
        raise ValueError(f'A model id is required (key {OPENROUTER_KEY}).')
    github, backend = GitHub(), Backend()
    with github.reader() as reader, backend.client() as client:
        outcome = run_round(request(), github=reader, backend=client, model_for=unbuildable, external_ai=True)
    assert outcome == 'FAILED JOB_FAILED'
    assert backend.only('fail') == {'tenant': 'test', 'code': 'JOB_FAILED', 'commit': COMMIT,
                                    'message': 'The verification job stopped unexpectedly (ValueError), so nothing was saved. Use Check again.'}
    assert 'Policy mapping job failed: ValueError' in logged.getvalue()
    no_credential_in(json.dumps(backend.calls), logged.getvalue())


# --- The save's answer ------------------------------------------------------------------------------------------------------------

def test_a_save_the_backend_refuses_is_never_sent_again_and_the_round_fails_with_its_code():
    backend = Backend(save=httpx.Response(400, json={'error': 'QUOTE_NOT_EXACT', 'message': 'proposals[0].quote is not copied exactly.'}))
    outcome, _, backend, _ = run(backend=backend, model=Model(VENDORPAY_ANSWER))
    assert outcome == 'FAILED SAVE_REFUSED' and [a for a, _ in backend.calls] == ['save', 'fail']
    assert backend.calls[1][1]['message'] == 'Qivvera did not accept the round\'s results (QUOTE_NOT_EXACT), so nothing was saved. Use Check again.'


@pytest.mark.parametrize('code', ['ROUND_NOT_RUNNING', 'ROUND_TIMED_OUT', 'ROUND_NOT_FOUND', 'TENANT_MISMATCH'])
def test_a_round_that_is_no_longer_this_jobs_gets_nothing_more(code, logged):
    backend = Backend(save=httpx.Response(409 if code != 'ROUND_NOT_FOUND' else 404, json={'error': code, 'message': 'No.'}))
    outcome, _, backend, _ = run(backend=backend, model=Model(VENDORPAY_ANSWER))
    assert outcome == f'SAVE_REFUSED {code}' and [a for a, _ in backend.calls] == ['save']
    assert f'Policy mapping save refused: {code}' in logged.getvalue()


def test_a_save_whose_answer_is_lost_is_never_repeated_and_a_fail_is_sent_instead():
    backend = Backend(save=httpx.ReadTimeout('no answer'))
    outcome, _, backend, _ = run(backend=backend, model=Model(VENDORPAY_ANSWER))
    assert outcome == 'FAILED SAVE_FAILED' and [a for a, _ in backend.calls] == ['save', 'fail']
    assert backend.calls[1][1]['message'] == 'The round\'s results could not be stored (BACKEND_TIMEOUT). Use Check again.'


def test_a_fail_the_backend_cannot_take_is_logged_and_the_round_is_left_to_time_out(logged):
    backend = Backend(fail=httpx.Response(409, json={'error': 'ROUND_NOT_RUNNING', 'message': 'No.'}))
    outcome, _, backend, _ = run(github=GitHub(status=403), backend=backend)
    assert outcome == 'FAIL_NOT_RECORDED POLICIES_READ_FAILED (ROUND_NOT_RUNNING)'
    assert 'Policy mapping failure POLICIES_READ_FAILED not recorded: ROUND_NOT_RUNNING' in logged.getvalue()
