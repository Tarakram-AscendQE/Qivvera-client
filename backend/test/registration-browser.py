"""Native registration journey (obligation workflow) over real HTTP, authentication, PostgreSQL and service code:
register an application with its three repositories, Jira, Xray and OpenRouter, each checked before saving.

Only the outside services are stand-ins (registration-browser-fixture.mjs). Checks keyboard use, labels, the
polite live region, that a failed check names the integration and blocks saving, and that no secret stays on the
page after saving. Missing Chromium fails, never skips.
"""
from pathlib import Path
from datetime import datetime, timezone
import json
import os
import queue
import re
import secrets
import subprocess
import threading

from playwright.sync_api import sync_playwright, expect

WORK = Path(__file__).resolve().parents[1]
OUTPUT = Path(os.environ.get('QIVVERA_TEST_OUTPUT', str(WORK / 'review-test-results'))) / 'registration'
OUTPUT.mkdir(parents=True, exist_ok=True)
checks = []
report = {
    'status': 'running', 'passed': False, 'checks': checks,
    'method': 'Native Chromium, real HTTP/authentication, disposable PostgreSQL; GitHub, Jira, Xray and OpenRouter replaced by stand-ins.',
    'hostedHTTPS': False, 'realIntegrations': False,
    'startedAt': datetime.now(timezone.utc).isoformat(),
}
SECRET_VALUES = {
    'dev': 'github_pat_' + secrets.token_hex(16), 'pol': 'github_pat_' + secrets.token_hex(16), 'aut': 'github_pat_' + secrets.token_hex(16),
    'jira': 'ATATT3x' + secrets.token_hex(16), 'xray': 'xraysecret' + secrets.token_hex(12), 'or': 'sk-or-v1-' + secrets.token_hex(16),
}


def check(description):
    checks.append(description)


class Fixture:
    def __init__(self):
        self.password = secrets.token_urlsafe(32)
        port = int(os.environ.get('REG_TEST_PORT', '3197'))
        self.origin = f'http://127.0.0.1:{port}'
        self.log = (OUTPUT / 'registration-fixture.log').open('w')
        self.process = subprocess.Popen(
            ['node', 'test/registration-browser-fixture.mjs'], cwd=WORK,
            env={**os.environ, 'REG_TEST_PORT': str(port), 'REG_TEST_PASSWORD': self.password},
            stdout=subprocess.PIPE, stderr=self.log, text=True,
        )
        lines = queue.Queue()
        threading.Thread(target=lambda: lines.put(self.process.stdout.readline()), daemon=True).start()
        try:
            assert json.loads(lines.get(timeout=20))['origin'] == self.origin
        except Exception:
            self.stop()
            raise RuntimeError('Registration fixture did not start; inspect registration-fixture.log.')

    def stop(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=3)
        self.log.close()


def sign_in(page, fixture, email):
    page.goto(fixture.origin + '/', wait_until='networkidle')
    page.get_by_label('Email address').fill(email)
    page.get_by_label('Password', exact=True).fill(fixture.password)
    page.locator('#login-form').get_by_role('button', name='Open workspace').click()
    expect(page.get_by_role('button', name='Sign out', exact=True)).to_be_visible()


def sign_out(page):
    page.get_by_role('button', name='Sign out', exact=True).click()
    expect(page.get_by_role('heading', name='Welcome to Qivvera', exact=True)).to_be_visible()


def fill(page, jira_token):
    page.get_by_label('Name *').fill('VendorPay')
    page.get_by_label('Description', exact=True).fill('Supplier payments')
    page.get_by_label('Development repository URL *').fill('https://github.com/acme/app')
    page.get_by_label('Development repository token *').fill(SECRET_VALUES['dev'])
    page.get_by_label('Policies repository URL *').fill('https://github.com/acme/policies')
    page.get_by_label('Policies repository token *').fill(SECRET_VALUES['pol'])
    page.get_by_label('Automation repository URL *').fill('https://github.com/acme/verifiers')
    page.get_by_label('Automation repository token *').fill(SECRET_VALUES['aut'])
    page.get_by_label('Jira site *').fill('https://acme-team.atlassian.net')
    page.get_by_label('Account email *').fill('reader@acme.example')
    page.get_by_label('API token *').fill(jira_token)
    page.get_by_label('Project keys *').fill('VP, INC')
    page.get_by_label('Acceptance-criteria field').fill('customfield_10034')
    page.get_by_label('Region').select_option('eu')
    page.get_by_label('Client ID').fill('XRAYCLIENTID0123456789AB')
    page.get_by_label('Client secret').fill(SECRET_VALUES['xray'])
    page.get_by_label('API key *').fill(SECRET_VALUES['or'])
    page.get_by_label('Default model *').fill('anthropic/claude-sonnet-4.5')


phase = 'runtime'
fixture = None
try:
    phase = 'fixture'
    fixture = Fixture()
    with sync_playwright() as playwright:
        phase = 'browser launch'
        launch = {'headless': True}
        if os.environ.get('CHROMIUM_EXECUTABLE'):
            launch['executable_path'] = os.environ['CHROMIUM_EXECUTABLE']
        browser = playwright.chromium.launch(**launch)
        phase = 'browser assertions'
        page = browser.new_page(viewport={'width': 1440, 'height': 1000})
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))

        sign_in(page, fixture, 'author@example.test')
        page.get_by_role('navigation', name='Main navigation').get_by_role('link', name='Applications', exact=True).click()
        page.get_by_role('button', name='+ Register application', exact=True).click()
        page.wait_for_url(re.compile(r'#/register-application$'))
        expect(page.get_by_role('heading', name='Register Application', exact=True)).to_be_visible()
        # Xray and the Jira issue-type mapping start collapsed: open them, as a person who uses them would.
        page.locator('summary', has_text='Xray Cloud').click()
        page.locator('summary', has_text='Issue types and acceptance criteria').click()
        register_button = page.get_by_role('button', name='Register Application', exact=True)
        expect(register_button).to_be_disabled()
        for label in ['Development repository token *', 'API token *', 'Client secret', 'API key *']:
            expect(page.get_by_label(label)).to_have_attribute('type', 'password')
            expect(page.get_by_label(label)).to_have_attribute('autocomplete', 'new-password')
        unlabelled = page.evaluate("[...document.querySelectorAll('main input, main select, main textarea')].filter(e => !e.labels || !e.labels.length).map(e => e.name)")
        assert unlabelled == [], unlabelled
        page.screenshot(path=str(OUTPUT / 'registration-empty.png'), full_page=True)
        check('With the obligation workflow on, + Register application opens the full registration page: every control is labelled, secrets are password fields, and Register starts disabled.')

        fill(page, SECRET_VALUES['jira'] + 'WRONG')
        page.get_by_role('button', name='Check access', exact=True).click()
        results = page.locator('.check-results')
        expect(results).to_have_attribute('aria-live', 'polite')
        expect(page.locator('#result-JIRA')).to_contain_text('rejected this email and API token', timeout=15000)
        expect(results.get_by_text('Failed', exact=True)).to_have_count(1)
        expect(results.get_by_text('Passed', exact=True)).to_have_count(5)
        expect(page.get_by_label('Jira site *')).to_have_attribute('aria-invalid', 'true')
        expect(register_button).to_be_disabled()
        for value in SECRET_VALUES.values():
            assert value not in page.locator('main').inner_text()
        page.screenshot(path=str(OUTPUT / 'registration-failed-check.png'), full_page=True)
        check('A rejected Jira token is reported on the Jira row in words (Failed), linked to its fields, never echoed, and Register stays disabled.')

        page.get_by_label('API token *').fill(SECRET_VALUES['jira'])
        expect(page.get_by_text('You changed a field after the last check', exact=False)).to_be_visible()
        # Keyboard: Check access is reached and pressed without a mouse.
        page.get_by_role('button', name='Check access', exact=True).focus()
        page.keyboard.press('Enter')
        expect(results.get_by_text('Passed', exact=True)).to_have_count(6, timeout=15000)
        expect(register_button).to_be_enabled()
        page.get_by_label(re.compile('I confirm that Jira, Xray')).check()
        register_button.focus()
        page.keyboard.press('Enter')
        page.wait_for_url(re.compile(r'#/applications/[0-9a-f-]{36}$'), timeout=15000)
        expect(page.get_by_role('heading', name='VendorPay', exact=True)).to_be_visible()
        content = page.content()
        for value in SECRET_VALUES.values():
            assert value not in content
        page.screenshot(path=str(OUTPUT / 'registration-saved.png'), full_page=True)
        check('After every check passes (pressed from the keyboard), Register saves and opens the new application; no secret remains anywhere in the page.')

        # Capture a change from Jira: search, preview (nothing saved), create.
        app_url = page.url
        page.get_by_role('button', name='+ Register change request', exact=True).click()
        page.wait_for_url(re.compile(r'#/applications/[0-9a-f-]{36}/capture-change$'))
        expect(page.get_by_role('heading', name='Capture new change request', exact=True)).to_be_visible()
        expect(page.get_by_role('tab', name='From Jira')).to_have_attribute('aria-selected', 'true')
        page.get_by_label('Issue key or words').fill('bank account')
        page.get_by_role('button', name='Search', exact=True).click()
        page.get_by_role('button', name='Preview VP-184', exact=True).click()
        expect(page.get_by_role('heading', name='Preview: VP-184', exact=True)).to_be_visible(timeout=15000)
        expect(page.get_by_text('Preview, not saved', exact=True)).to_be_visible()
        expect(page.get_by_text("The requester can't approve their own change.", exact=True)).to_be_visible()
        page.screenshot(path=str(OUTPUT / 'capture-preview.png'), full_page=True)
        page.get_by_role('button', name='Proceed', exact=True).click()
        page.wait_for_url(re.compile(r'#/changes/[0-9a-f-]{36}'), timeout=15000)
        expect(page.get_by_role('heading', name='Supplier bank-account changes need independent approval', exact=True)).to_be_visible()
        check('A change is captured from Jira: search, a labelled preview that saves nothing, then Create opens the new change.')

        # Capture a change from the form.
        page.goto(app_url, wait_until='networkidle')
        page.get_by_role('button', name='+ Register change request', exact=True).click()
        page.wait_for_url(re.compile(r'/capture-change$'))
        page.get_by_role('tab', name='Form').click()
        page.get_by_label('Title *').fill('Retry scheduled payments once')
        page.get_by_label('Change type *').select_option('BUG_FIX')
        page.get_by_label('Acceptance criteria').fill('Retried once\nNever twice')
        page.get_by_role('button', name='Create change', exact=True).click()
        page.wait_for_url(re.compile(r'#/changes/[0-9a-f-]{36}'), timeout=15000)
        expect(page.get_by_role('heading', name='Retry scheduled payments once', exact=True)).to_be_visible()
        check('A change is captured from the form and opens on its own page.')

        # Pull requests → Evaluate: the exact head commit, the change chosen, the AI confirmation, then the evaluation page.
        page.goto(app_url, wait_until='networkidle')
        page.get_by_role('link', name='Pull requests', exact=True).click()
        page.wait_for_url(re.compile(r'#/applications/[0-9a-f-]{36}/pulls$'))
        expect(page.get_by_role('heading', name='Open pull requests', exact=True)).to_be_visible(timeout=15000)
        expect(page.get_by_text('Needs evaluation', exact=True)).to_be_visible()
        page.get_by_role('button', name='Evaluate pull request #6', exact=True).click()
        expect(page.get_by_role('heading', name='Evaluate pull request #6', exact=True)).to_be_visible()
        head = 'c0ffee1'.ljust(40, '0')
        expect(page.get_by_text(head, exact=True)).to_be_visible()
        page.get_by_label('Change this pull request implements').select_option(label='Supplier bank-account changes need independent approval')
        start = page.get_by_role('button', name='Start evaluation', exact=True)
        expect(start).to_be_disabled()
        confirm = page.get_by_label(re.compile(r'anthropic/claude-sonnet-4\.5'))
        confirm.focus()
        page.keyboard.press('Space')
        expect(confirm).to_be_checked()
        expect(start).to_be_enabled()
        page.screenshot(path=str(OUTPUT / 'pulls-evaluate.png'), full_page=True)
        start.focus()
        page.keyboard.press('Enter')
        page.wait_for_url(re.compile(r'#/evaluations/[0-9a-f-]{36}$'), timeout=15000)
        expect(page.get_by_role('heading', name='Evaluation of pull request #6', exact=True)).to_be_visible()
        first_evaluation = page.url
        expect(page.locator('ol.check-results')).to_have_attribute('aria-live', 'polite')
        expect(page.locator('ol.check-results')).to_contain_text('Evaluation queued for pull request #6')
        check('Pull requests lists the open pull request with its status in words; Evaluate shows the exact commit and starts only after the keyboard-checked AI confirmation, then opens the evaluation with its polite timeline.')

        # The (stand-in) agents service records a run whose Change Analyst never answered usably: the page shows why.
        expect(page.get_by_text('Failed', exact=True)).to_be_visible(timeout=15000)
        expect(page.get_by_text('An agent kept answering in a form Qivvera could not check. Evaluate again.')).to_be_visible()
        steps = page.get_by_role('table', name='Workflow steps')
        expect(steps).to_contain_text('Change Analyst')
        expect(steps).to_contain_text('(OUTPUT_INVALID)')
        expect(steps.locator('tbody tr')).to_have_count(5)
        page.screenshot(path=str(OUTPUT / 'evaluation-failed.png'), full_page=True)
        check('A failed run shows its steps and attempts in a labelled table and says, in words, why it failed and what to do.')

        page.get_by_role('link', name='Back to Pull requests', exact=True).click()
        expect(page.get_by_text('Evaluation failed', exact=True)).to_be_visible(timeout=15000)
        page.get_by_role('button', name='Evaluate again pull request #6', exact=True).click()
        page.get_by_label(re.compile(r'anthropic/claude-sonnet-4\.5')).check()
        page.get_by_role('button', name='Start evaluation', exact=True).click()
        page.wait_for_url(re.compile(r'#/evaluations/[0-9a-f-]{36}$'), timeout=15000)
        assert page.url != first_evaluation, 'a new evaluation replaced the failed one'
        expect(page.get_by_role('heading', name='Evaluation of pull request #6', exact=True)).to_be_visible()
        check('Evaluate again at the same commit replaces the failed evaluation with a new one.')

        page.goto(first_evaluation, wait_until='networkidle')
        expect(page.get_by_text('Superseded', exact=True)).to_be_visible(timeout=15000)
        expect(page.get_by_role('link', name='Open the newer evaluation', exact=True)).to_be_visible()
        check('The failed evaluation stays readable, marked superseded, with a link to the newer one.')

        sign_out(page)
        sign_in(page, fixture, 'viewer@example.test')
        page.get_by_role('navigation', name='Main navigation').get_by_role('link', name='Applications', exact=True).click()
        expect(page.get_by_role('button', name='+ Register application', exact=True)).to_be_disabled()
        check('A Viewer cannot start a registration.')

        assert not errors, errors
        check('The registration journey has no uncaught page JavaScript errors.')
        browser.close()
        report['status'] = 'passed'
        report['passed'] = True
except Exception as error:
    report['phase'] = phase
    report['error'] = str(error)
    report['status'] = 'blocked' if phase in ['runtime', 'browser launch'] else 'failed'
finally:
    if fixture:
        fixture.stop()
    report['count'] = len(checks)
    report['finishedAt'] = datetime.now(timezone.utc).isoformat()
    (OUTPUT / 'registration-browser-report.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report, indent=2))
if not report['passed']:
    raise SystemExit(1)
