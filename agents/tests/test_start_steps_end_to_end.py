"""The Execution Agent end to end: the real backend asks it, the request it sent is posted to this service's real route, the job runs with a
scripted model and two fake repositories, and the backend's real internal save accepts the answer with its own rules for start steps. So both
directions of the contract are the real ones. Run through `npm run test:agents`."""
import copy

import pytest
from fastapi.testclient import TestClient

from qivvera_agents.app import create_app
from qivvera_agents.backend_client import BackendClient
from qivvera_agents.config import load_settings
from qivvera_agents.start_steps_job import run_proposal
from test_coverage_end_to_end import check_server
from test_coverage_job import Model
from test_index_api import Later
from test_mapping_job import HEAD, GitHub
from test_start_steps import ANSWER, APPLICATION, STEPS, TESTS, source


def answered(server, tmp_path, answer):
    """The request of the real backend, worked on with this answer of the model: (outcome, the model, what the Author then reads)."""
    started = server.started
    request, outcomes, executor, model = started['request'], [], Later(), Model(answer)
    settings = load_settings({'QIVVERA_AGENTS_SERVICE_TOKEN': started['token'], 'QIVVERA_BACKEND_URL': started['backendUrl'], 'QIVVERA_AGENTS_WORKDIR': str(tmp_path)})
    development = GitHub(repository=request['development']['repository'], token=request['secrets']['githubDevelopment'])
    automation = GitHub(repository=request['automation']['repository'], token=request['secrets']['githubAutomation'])
    development.commits, automation.commits = {request['development']['commit']: APPLICATION}, {request['automation']['commit'] or HEAD: TESTS}

    def job(req, _):
        backend = BackendClient(settings.backend_url, settings.service_token, req['tenant'])
        try:
            outcomes.append(run_proposal(req, development=development.reader(), automation=automation.reader(), backend=backend, model_for=lambda: model, external_ai=True))
        finally:
            backend.close()
        return outcomes[-1]
    app = create_app(settings, start_steps_executor=executor, start_steps_job=job)
    res = TestClient(app).post(f'/v1/start-steps-proposals/{request["proposalId"]}/run', headers={'Authorization': 'Bearer ' + started['token']}, json=request)
    assert res.status_code == 202, res.text
    executor.run_all()
    return outcomes, model, server.ask('view')


def test_the_proposed_steps_reach_the_author_and_start_nothing(tmp_path):
    with check_server(tmp_path, 'test/start-steps-server.mjs') as server:
        outcomes, _, seen = answered(server, tmp_path, ANSWER)
    latest = seen['proposals']['latest']
    assert (outcomes, latest['status'], latest['steps']) == (['SAVED start steps'], 'DONE', {'format': 'qivvera.start-steps/1', **STEPS})
    assert (len(latest['sources']), latest['unsure'], latest['automationCommit'], latest['approvedAs']) == (len(ANSWER['sources']), ANSWER['unsure'], HEAD, None)
    assert (seen['startSteps']['version'], seen['startSteps']['latest']) == (0, None), 'a proposal approves nothing'


def test_after_a_run_that_could_not_start_the_agent_reads_its_log_and_its_change_reaches_the_author(tmp_path):
    steps = {**STEPS, 'application': {**STEPS['application'], 'prepare': ['npm run db:migrate']}}
    fixed = {**ANSWER, 'steps': steps, 'explanation': 'package.json has no script db:seed.', 'sources': [source('Missing script: "db:seed"', 'failure', 'LOG', None)], 'unsure': []}
    with check_server(tmp_path, 'test/start-steps-server.mjs', 'failed') as server:
        outcomes, model, seen = answered(server, tmp_path, fixed)
    asked, latest = model.asked[0][1].content, seen['proposals']['latest']
    assert 'Preparing the database' in asked and '"npm run db:seed"' in asked and 'Missing script' in asked
    assert (outcomes, latest['steps']['application']['prepare'], latest['afterRun']['number']) == (['SAVED start steps'], ['npm run db:migrate'], 1)
    assert latest['sources'] == [{'from': 'LOG', 'path': None, 'quote': 'Missing script: "db:seed"', 'about': 'failure'}]
    assert seen['startSteps']['version'] == 1, 'still the version that the Author approved'


@pytest.mark.parametrize('change', [{'image': 'evil/image'}, {'node': 18}, {'start': 'node dist/server.js {{app_url}}'}, {'environment': {'LD_PRELOAD': '/x.so'}},
                                    {'environment': {'TOKEN': 'ghp_' + 'a1B2' * 9}}])
def test_steps_that_break_a_rule_are_refused_and_the_author_reads_that_it_failed(change, tmp_path):
    steps = copy.deepcopy(STEPS)
    steps['application'].update(change)
    with check_server(tmp_path, 'test/start-steps-server.mjs') as server:
        outcomes, _, seen = answered(server, tmp_path, {**ANSWER, 'steps': steps})
    latest = seen['proposals']['latest']
    assert (latest['status'], latest['steps'], seen['startSteps']['version']) == ('FAILED', None, 0)
    assert outcomes == ['FAILED ANSWER_INVALID' if 'image' in change else 'FAILED SAVE_REFUSED'] and 'ghp_' not in str(seen)
