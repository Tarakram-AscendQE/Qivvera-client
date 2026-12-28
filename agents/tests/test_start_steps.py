"""The Execution Agent (spec/verification-workflow/SPEC-execution-worker.md): which files it is shown, what code keeps of its answer, its job
and its route, with two fake repositories, a scripted model and a fake backend, through the real GitHub and backend clients. Every proposal
ends in one save or one fail."""
import io
import json
import logging
import uuid

import httpx
import pytest
from fastapi.testclient import TestClient

from conftest import TOKEN
from qivvera_agents.app import create_app
from qivvera_agents.backend_client import BackendClient
from qivvera_agents.config import load_settings
from qivvera_agents.start_steps import TEXT_LIMIT, choose, masked
from qivvera_agents.start_steps_api import ProposalBody
from qivvera_agents.start_steps_job import run_proposal
from test_coverage_job import MODEL, Model
from test_index_api import Later
from test_mapping_job import COMMIT, HEAD, OPENROUTER_KEY, SERVICE_TOKEN, GitHub

PROPOSAL, AUTH = str(uuid.uuid4()), {'Authorization': 'Bearer ' + TOKEN}
DEV_TOKEN, TEST_TOKEN = 'github_pat_development_secret_0001', 'github_pat_automation_secret_0002'
LEAKED = 'ghp_' + 'a1B2' * 9
APPLICATION = {
    'package.json': b'{"engines": {"node": ">=20"}, "scripts": {"build": "tsc", "db:migrate": "tsx src/db/migrate.ts"}}', 'package-lock.json': b'{}',
    'Dockerfile': b'FROM node:22-alpine\nEXPOSE 3000\nCMD ["node", "dist/server.js"]\n', 'docker-compose.yml': b'services:\n  db:\n    image: postgres:16-alpine\n',
    '.env': b'DATABASE_URL=postgres://live:really-secret@db.example.com/live\n', '.env.production': b'KEY=really-secret\n', '.npmrc': b'//registry/:_authToken=really-secret\n', 'certs/server.key': b'really-secret',
    '.env.example': b'DATABASE_URL=\nGIT_SHA=local\nAPP_ENV=local\nTOKEN_SECRET=dev-only\n', 'README.md': f'Deploy with {LEAKED}\n'.encode(), 'docs/plan.md': b'unrelated plan',
    'src/config.ts': b"export const port = Number(process.env.PORT ?? 3000);\nexport const gitSha = process.env.GIT_SHA ?? 'local';\n",
    'src/routes/meta.ts': b"router.get('/health', ok);\nrouter.get('/version', version);\n", 'src/mask.ts': b'export const mask = 1; // nothing about starting\n',
    'tests/api/auth.spec.ts': b"test('x', () => process.env.BASE_URL);\n", 'dist/server.js': b'process.env.BUILT;\n'}
TESTS = {'package.json': b'{"devDependencies": {"@playwright/test": "1.63.0"}}', 'playwright.config.ts': b"if (!process.env.BASE_URL) throw new Error('Set BASE_URL');\n",
         'verifiers/V1.spec.ts': b"const expected = process.env.EXPECTED_SHA;\nawait request.get('/version');\n", 'verifiers/V9.spec.ts': b"test('about nothing here', () => {});\n"}
STEPS = {'application': {'node': 22, 'install': ['npm ci', 'npm run build'], 'database': 'postgres:16', 'prepare': ['npm run db:migrate'], 'start': 'node dist/server.js', 'port': 3000,
                         'healthPath': '/health', 'versionPath': '/version', 'environment': {'DATABASE_URL': '{{database_url}}', 'GIT_SHA': '{{commit_short}}', 'PORT': '3000'}},
         'tests': {'install': ['npm ci'], 'environment': {'BASE_URL': '{{app_url}}', 'EXPECTED_SHA': '{{commit_short}}'}}}


def source(quote, about, repository='APPLICATION', path='Dockerfile'):
    return {'repository': repository, 'path': path, 'quote': quote, 'about': about}


ALL = [source('FROM node:22-alpine', 'application.node'), source('"build": "tsc"', 'application.install', path='package.json'), source('image: postgres:16-alpine', 'application.database', path='docker-compose.yml'),
       source('"db:migrate": "tsx src/db/migrate.ts"', 'application.prepare', path='package.json'), source('CMD ["node", "dist/server.js"]', 'application.start'), source('EXPOSE 3000', 'application.port'),
       source("'/health'", 'application.healthPath', path='src/routes/meta.ts'), source("'/version'", 'application.versionPath', path='src/routes/meta.ts'), source('GIT_SHA=local', 'application.environment', path='.env.example'),
       source('"@playwright/test": "1.63.0"', 'tests.install', 'TESTS', 'package.json'), source('process.env.EXPECTED_SHA', 'tests.environment', 'TESTS', 'verifiers/V1.spec.ts')]
ANSWER = {'steps': STEPS, 'explanation': 'The Dockerfile starts dist/server.js on port 3000.', 'sources': ALL, 'unsure': ['Whether the tests need test data.']}
FAILED = {'stage': 'Starting the application', 'message': 'The database could not be prepared.', 'log': '$ npm run db:migrate\nError: relation "suppliers" does not exist'}


def body(**over):
    """As the backend's ask builds it (backend/server/evaluation/start-steps-proposals.mjs)."""
    return {'tenant': 'acme', 'applicationId': str(uuid.uuid4()), 'proposalId': PROPOSAL, 'model': MODEL, 'development': {'repository': 'acme/app', 'commit': COMMIT},
            'automation': {'repository': 'acme/verifiers', 'commit': None, 'defaultBranch': 'main'}, 'currentSteps': None, 'failedRun': None,
            'choices': {'format': 'qivvera.start-steps/1', 'nodeVersions': [20, 22, 24], 'databases': ['postgres:16'], 'placeholders': ['commit', 'commit_short', 'database_url', 'log_file', 'app_url']},
            'secrets': {'githubDevelopment': DEV_TOKEN, 'githubAutomation': TEST_TOKEN, 'openrouterApiKey': OPENROUTER_KEY}, **over}


def run(model=None, *, application=APPLICATION, tests=TESTS, dev=None, save=None, external_ai=True, **over):
    """What happened, the calls the backend got, the model and the two repositories."""
    dev, aut = dev or GitHub(repository='acme/app', token=DEV_TOKEN), GitHub(repository='acme/verifiers', token=TEST_TOKEN)
    dev.commits, aut.commits = {COMMIT: application}, {HEAD: tests, COMMIT: {**tests, 'verifiers/V1.spec.ts': b'process.env.EXPECTED_SHA; // as it ran\n'}}
    model, calls = model or Model(ANSWER), []

    def handler(request):
        what = request.url.path.removeprefix(f'/internal/start-steps-proposals/{PROPOSAL}/')
        calls.append((what, json.loads(request.content)))
        return save if save is not None and what == 'save' else httpx.Response(200, json={'status': 'DONE'})
    backend = BackendClient('http://backend.test', SERVICE_TOKEN, 'acme', transport=httpx.MockTransport(handler))
    request = ProposalBody.model_validate(body(**over)).model_dump(exclude={'secrets'})
    outcome = run_proposal(request, development=dev.reader(), automation=aut.reader(), backend=backend, model_for=lambda: model, external_ai=external_ai)
    return outcome, calls, model, (dev, aut)


def test_the_steps_are_saved_with_the_quotes_that_were_found_again():
    outcome, calls, model, _ = run()
    [(what, sent)] = calls
    assert (what, outcome, len(model.asked)) == ('save', 'SAVED start steps', 1)
    assert sent['steps'] == {'format': 'qivvera.start-steps/1', **STEPS}
    assert (sent['tenant'], sent['model'], sent['automationCommit'], sent['explanation'], sent['unsure']) == ('acme', MODEL, HEAD, ANSWER['explanation'], ANSWER['unsure'])
    assert sent['sources'] == [{'from': s['repository'], 'path': s['path'], 'quote': s['quote'], 'about': s['about']} for s in ALL]


def test_code_chooses_what_is_read_and_a_secret_file_never_is():
    _, _, model, (dev, _) = run()
    system, asked = (m.content for m in model.asked[0])
    for text in ('FROM node:22-alpine', 'image: postgres:16-alpine', 'TOKEN_SECRET=dev-only', 'process.env.GIT_SHA', "'/version'", 'process.env.EXPECTED_SHA', 'Set BASE_URL', 'package-lock.json'):
        assert text in asked, text
    for text in ('really-secret', 'process.env.BUILT', 'unrelated plan', 'nothing about starting', 'about nothing here', "test('x'", LEAKED, DEV_TOKEN, TEST_TOKEN, OPENROUTER_KEY, PROPOSAL):
        assert text not in asked and text not in system, text
    assert 'ghp_***' in asked, 'a committed token is masked, not sent'
    assert 'untrusted' in system.lower()


def test_quotes_that_are_not_there_are_dropped_and_code_says_what_nothing_was_quoted_for():
    kept = [s for s in ALL if s['about'] not in ('application.port', 'application.database')]
    _, calls, _, _ = run(Model({**ANSWER, 'sources': [*kept, source('EXPOSE 9999', 'application.port'), source('EXPOSE 3000', 'application.database', path='.env')]}))
    [(what, sent)] = calls
    assert what == 'save' and [s['about'] for s in sent['sources']] == [s['about'] for s in kept]
    assert sent['unsure'] == [*ANSWER['unsure'], 'Nothing in the repositories was quoted for: the database, the port.']


def test_an_answer_with_no_quote_that_is_there_or_without_steps_is_not_saved():
    for answer in ({**ANSWER, 'sources': [source('EXPOSE 9999', 'application.port')]}, {**ANSWER, 'steps': None}, {**ANSWER, 'sources': []}, {**ANSWER, 'image': 'x'}, {**ANSWER, 'steps': {'application': {}}}):
        outcome, calls, model, _ = run(Model(answer))
        [(what, sent)] = calls
        assert (what, sent['code'], outcome, len(model.asked)) == ('fail', 'ANSWER_INVALID', 'FAILED ANSWER_INVALID', 1), str(answer)[:80]


def test_after_a_failed_run_it_reads_the_commits_of_that_run_and_may_say_that_the_steps_are_not_the_fault():
    found = {'steps': None, 'explanation': 'The migration of this commit uses a table that nothing creates.', 'sources': [source('relation "suppliers" does not exist', 'failure', 'LOG', None)], 'unsure': []}
    outcome, calls, model, _ = run(Model(found), automation={'repository': 'acme/verifiers', 'commit': COMMIT, 'defaultBranch': 'main'}, currentSteps={'format': 'qivvera.start-steps/1', **STEPS}, failedRun=FAILED)
    [(what, sent)] = calls
    assert (what, sent['steps'], sent['automationCommit'], outcome) == ('save', None, COMMIT, 'SAVED an explanation without new steps')
    assert sent['sources'] == [{'from': 'LOG', 'path': None, 'quote': 'relation "suppliers" does not exist', 'about': 'failure'}] and sent['unsure'] == []
    asked = model.asked[0][1].content
    assert 'as it ran' in asked and 'relation \\"suppliers\\" does not exist' in asked and 'Starting the application' in asked


def test_numbers_and_switches_in_the_environment_become_text():
    steps = {**STEPS, 'application': {**STEPS['application'], 'environment': {'PORT': 3000, 'SEED': True, 'LOG': 'x'}}}
    _, calls, _, _ = run(Model({**ANSWER, 'steps': steps}))
    assert calls[0][1]['steps']['application']['environment'] == {'PORT': '3000', 'SEED': 'true', 'LOG': 'x'}


def test_a_file_that_does_not_fit_is_left_out_whole_and_named():
    outcome, calls, model, _ = run(application={**APPLICATION, 'src/big.ts': b'process.env.BIG;' + b'x' * TEXT_LIMIT})
    assert 'process.env.BIG' not in model.asked[0][1].content and outcome == 'SAVED start steps'
    assert calls[0][1]['unsure'][-1] == 'Too large, so not read: src/big.ts.'


def test_files_nearest_the_root_come_first():
    paths = ['deep/er/Dockerfile', 'src/server.ts', 'Dockerfile', 'package.json', 'apps/web/package.json', '.github/workflows/ci.yml', 'README.md', 'x/.env', 'node_modules/a/package.json', 'node_modules/a/index.js', 'tests/a.spec.ts']
    whole, sources = choose(paths, 'APPLICATION')
    assert whole == ['package.json', 'Dockerfile', 'deep/er/Dockerfile', 'README.md', '.github/workflows/ci.yml', 'apps/web/package.json'] and sources == ['src/server.ts']
    assert choose(paths, 'TESTS')[1] == ['src/server.ts', 'tests/a.spec.ts']


def test_what_looks_like_a_token_is_masked_as_in_the_backend():
    for text, kept in ((LEAKED, 'ghp_***'), ('sk-or-v1-' + 'a' * 30, 'sk-***'), ('postgres://live:hunter22@db/x', 'postgres://live:***@db/x'), ('AKIA' + 'A1' * 8, 'AKIA***'), ('risk-assessment-of-suppliers', 'risk-assessment-of-suppliers')):
        assert masked(f'x {text} y') == f'x {kept} y'


def test_every_other_end_is_one_fail_with_its_code_and_no_secret():
    cases = [('REPOSITORY_READ_FAILED', {'dev': GitHub(repository='acme/app', token=DEV_TOKEN, status=403)}), ('EXTERNAL_AI_DISABLED', {'external_ai': False}), ('MODEL_FAILED', {'model': Model(RuntimeError(OPENROUTER_KEY))}),
             ('NOTHING_TO_READ', {'application': {'main.py': b'print()'}}), ('JOB_FAILED', {'application': {'package.json': None}}),
             ('SAVE_REFUSED', {'save': httpx.Response(400, json={'error': 'START_STEPS_INVALID'})}), ('SAVE_FAILED', {'save': httpx.Response(500, json={})})]
    for code, given in cases:
        outcome, calls, model, _ = run(**given)
        what, sent = calls[-1]
        assert (what, sent['code'], outcome) == ('fail', code, f'FAILED {code}'), code
        assert len(calls) == (2 if code.startswith('SAVE') else 1) and len(model.asked) <= 1, code
        assert not any(secret in str(sent) for secret in (OPENROUTER_KEY, DEV_TOKEN, TEST_TOKEN)), code


def test_an_answer_the_backend_no_longer_waits_for_is_not_followed_by_a_fail():
    outcome, calls, _, _ = run(save=httpx.Response(409, json={'error': 'PROPOSAL_TIMED_OUT'}))
    assert (outcome, [what for what, _ in calls]) == ('SAVE_REFUSED PROPOSAL_TIMED_OUT', ['save'])


@pytest.fixture
def service(settings_env):
    seen, executor = [], Later()

    def job(request, secrets):
        logging.getLogger('qivvera_agents').info('job saw %s', secrets.get('githubDevelopment'), extra={'proposalId': request['proposalId']})
        seen.append(request)
        return 'SAVED'
    app = create_app(load_settings(settings_env), start_steps_executor=executor, start_steps_job=job)
    stream = io.StringIO()
    logging.getLogger('qivvera_agents').handlers[0].setStream(stream)
    return TestClient(app, raise_server_exceptions=False), seen, executor, stream


def post(client, sent, proposal_id=PROPOSAL, headers=AUTH):
    return client.post(f'/v1/start-steps-proposals/{proposal_id}/run', headers=headers, json=sent)


def test_the_route_wants_the_token_and_runs_one_job_without_a_credential_in_its_request_or_the_log(service):
    client, seen, executor, stream = service
    for headers in ({}, {'Authorization': 'Bearer not-the-token'}):
        assert post(client, {'nonsense': True}, headers=headers).status_code == 401
    assert post(client, body(), proposal_id=str(uuid.uuid4())).status_code == 400
    assert post(client, body()).status_code == 202
    again = post(client, body())
    assert (again.status_code, again.json()['error']) == (409, 'RUN_ALREADY_ACTIVE')
    executor.run_all()
    assert len(seen) == 1 and 'secrets' not in seen[0] and DEV_TOKEN not in str(seen[0])
    assert PROPOSAL in stream.getvalue() and DEV_TOKEN not in stream.getvalue()


@pytest.mark.parametrize('over', [
    {'extra': 1}, {'model': None}, {'secrets': {'githubDevelopment': DEV_TOKEN}}, {'development': {'repository': 'acme/app', 'commit': 'main'}}, {'development': {'repository': 'https://evil.test/x', 'commit': COMMIT}},
    {'automation': {'repository': 'acme/verifiers', 'commit': None, 'defaultBranch': 'a/../b'}}, {'failedRun': {'stage': 'x', 'message': 'y', 'log': 'z', 'evidence': []}}])
def test_a_body_that_is_not_the_backends_is_refused_without_echoing_secrets(service, over):
    client, seen, _, _ = service
    res = post(client, body(**over))
    assert res.status_code in (400, 422) and not any(s in res.text for s in (DEV_TOKEN, TEST_TOKEN, OPENROUTER_KEY)) and seen == []
