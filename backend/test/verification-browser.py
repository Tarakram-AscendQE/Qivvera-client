"""Native verification journey (spec/verification-workflow/SPEC-policy-mapping.md, SPEC-test-coverage.md, SPEC-verification-plan.md,
SPEC-test-execution.md, SPEC-disposition.md) over real HTTP, authentication,
PostgreSQL and service code: start a round, confirm the proposed link, see the round stop for the obligation with no
policy, copy the suggested text, Check again, add the missing link by hand and pass, then check the test coverage, make the plan, change it and
approve it, run its tests, cancel a run and run them again, read the result after each run, and have the test that failed compared with
its obligation.

Only the agents service and GitHub are stand-ins (verification-browser-fixture.mjs). Checks keyboard use, labels, the status line,
focus after each write and a narrow screen. Missing Chromium fails, never skips.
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
OUTPUT = Path(os.environ.get('QIVVERA_TEST_OUTPUT', str(WORK / 'review-test-results'))) / 'verification'
OUTPUT.mkdir(parents=True, exist_ok=True)
checks = []
report = {
    'status': 'running', 'passed': False, 'checks': checks,
    'method': 'Native Chromium, real HTTP/authentication, disposable PostgreSQL; the agents service and GitHub replaced by stand-ins.',
    'hostedHTTPS': False, 'realIntegrations': False,
    'startedAt': datetime.now(timezone.utc).isoformat(),
}


def check(description):
    checks.append(description)


class Fixture:
    def __init__(self):
        self.password = secrets.token_urlsafe(32)
        port = int(os.environ.get('VER_TEST_PORT', '3199'))
        self.origin = f'http://127.0.0.1:{port}'
        self.log = (OUTPUT / 'verification-fixture.log').open('w')
        self.process = subprocess.Popen(
            ['node', 'test/verification-browser-fixture.mjs'], cwd=WORK,
            env={**os.environ, 'VER_TEST_PORT': str(port), 'VER_TEST_PASSWORD': self.password},
            stdout=subprocess.PIPE, stderr=self.log, text=True,
        )
        lines = queue.Queue()
        threading.Thread(target=lambda: lines.put(self.process.stdout.readline()), daemon=True).start()
        try:
            started = json.loads(lines.get(timeout=60))
            assert started['origin'] == self.origin
            self.set_id, self.yaml = started['setId'], started['yaml']
        except Exception:
            self.stop()
            raise RuntimeError('Verification fixture did not start; inspect verification-fixture.log.')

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
    expect(page.locator('.account-button')).to_be_visible()


def sign_out(page):
    # Sign out lives in the account menu (header), not on the page itself.
    page.locator('.account-button').click()
    page.get_by_role('menuitem', name='Sign out', exact=True).click()
    expect(page.get_by_role('heading', name='Welcome to Qivvera', exact=True)).to_be_visible()


def key(page, control, pressed):
    """Uses a control from the keyboard: it must take focus, then answer the key."""
    control.focus()
    expect(control).to_be_focused()
    page.keyboard.press(pressed)


def fits_narrow(page, name):
    """At 360px wide nothing may make the page scroll sideways (WCAG reflow); a failure names what sticks out."""
    page.set_viewport_size({'width': 360, 'height': 800})
    page.screenshot(path=str(OUTPUT / f'verification-narrow-{name}.png'), full_page=True)
    overflow = page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')
    outside = page.evaluate("""[...document.querySelectorAll('body *')].filter(e => e.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
        .map(e => `${e.tagName}.${e.className} ${Math.round(e.getBoundingClientRect().width)}px`).slice(0, 12)""")
    assert overflow <= 0, f'the {name} view scrolls sideways by {overflow}px at 360px: {outside}'
    page.set_viewport_size({'width': 1440, 'height': 1000})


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
        context = browser.new_context(viewport={'width': 1440, 'height': 1000}, permissions=['clipboard-read', 'clipboard-write'])
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.on('console', lambda message: errors.append(message.text) if 'Content Security Policy' in message.text else None)

        set_url = f'{fixture.origin}/#/frozen-sets/{fixture.set_id}'
        sign_in(page, fixture, 'author@example.test')
        page.goto(set_url, wait_until='networkidle')
        section = page.get_by_role('region', name='Verification', exact=True)
        status = section.get_by_role('status')
        heading = section.get_by_role('heading', name='Verification', exact=True)
        expect(status).to_have_text('Verification has not started.')
        ai = section.get_by_label(re.compile(r'anthropic/claude-sonnet-4\.5'))
        expect(ai).not_to_be_checked()
        # The consent is one sentence beside the box: loose text and the model name would be laid out as separate columns.
        loose = ai.evaluate('box => [...box.parentElement.childNodes].filter(n => n.nodeType === 3 && n.textContent.trim()).length')
        assert loose == 0, 'the consent text is split into columns'
        page.screenshot(path=str(OUTPUT / 'verification-not-started.png'), full_page=True)
        key(page, ai, 'Space')
        expect(ai).to_be_checked()
        key(page, section.get_by_role('button', name='Start verification', exact=True), 'Enter')
        expect(status).to_have_text('Round 1 is running: reading the policies and proposing links.')
        expect(heading).to_be_focused()
        check('An Author starts round 1 from the keyboard after ticking the AI confirmation, which starts unticked; the status line says it is running.')

        expect(status).to_have_text('Round 1 is waiting for an Author to confirm the policy links.', timeout=15000)
        approval = section.get_by_role('group', name='Self-approval refused', exact=True).first
        masked = section.get_by_role('group', name='Account numbers are masked', exact=True).first
        expect(approval.locator('mark')).to_have_text('who requested a bank account change cannot approve it')
        expect(approval).to_contain_text('FIN-001 · Bank account changes')
        decision = approval.get_by_role('group', name='Decision on FIN-001.1')
        confirm = decision.get_by_role('radio', name='Confirm')
        expect(confirm).not_to_be_checked()
        expect(decision.get_by_role('radio', name='Remove')).not_to_be_checked()
        submit = section.get_by_role('button', name='Submit', exact=True)
        expect(submit).to_be_disabled()
        expect(masked).to_contain_text('No policy link was proposed.')
        expect(masked).to_contain_text('Suggested policy: Masking of account numbers')
        expect(masked.locator('pre')).to_be_hidden()
        expect(section.locator('[aria-current="step"]')).to_contain_text('Author confirms the links')
        next_link = section.get_by_role('button', name='Next to decide', exact=True)
        key(page, next_link, 'Enter')
        expect(confirm).to_be_focused()
        bar = section.locator('.vf-bar')
        expect(bar).to_be_in_viewport()
        clear = "radio => radio.closest('label').getBoundingClientRect().bottom <= document.querySelector('.vf-bar').getBoundingClientRect().top"
        assert confirm.evaluate(clear), 'the decide bar covers the control that has the keyboard'
        unlabelled = page.evaluate("[...document.querySelectorAll('main input, main select, main textarea')].filter(e => !e.labels || !e.labels.length).map(e => e.name)")
        assert unlabelled == [], unlabelled
        page.screenshot(path=str(OUTPUT / 'verification-waiting.png'), full_page=True)
        check('The waiting round appears without a reload: each link in the policy\'s own words with the quote marked, nothing preselected, every control labelled, Submit off.')

        key(page, confirm, 'Space')
        expect(confirm).to_be_checked()
        expect(section).to_contain_text('1 obligation has no policy link, so the round will stop.')
        key(page, submit, 'Enter')
        expect(status).to_have_text('Round 1 stopped: 1 of 2 accepted obligations has no policy.', timeout=15000)
        expect(heading).to_be_focused()
        expect(masked).to_contain_text('Indeterminate: no policy')
        expect(masked).to_contain_text('It is not a policy.')
        expect(approval).to_contain_text('Confirmed by author@example.test')
        key(page, masked.get_by_role('button', name='Copy text', exact=True), 'Enter')
        expect(masked).to_contain_text('Copied.')
        assert page.evaluate('navigator.clipboard.readText()') == fixture.yaml
        expect(section.get_by_role('radio')).to_have_count(0)
        # From the button row to whatever follows it (the obligations' order differs from run to run), in one reading.
        gap = section.get_by_role('button', name='Check again', exact=True).evaluate(
            'button => button.parentElement.nextElementSibling.getBoundingClientRect().top - button.parentElement.getBoundingClientRect().bottom')
        assert gap >= 8, f'Check again touches the record below it ({gap}px)'
        page.screenshot(path=str(OUTPUT / 'verification-stopped.png'), full_page=True)
        fits_narrow(page, 'stopped')
        check('Submitting from the keyboard stops the round for the obligation with no policy; the suggestion\'s text reaches the clipboard unchanged; nothing is left to decide.')

        key(page, ai, 'Space')
        key(page, section.get_by_role('button', name='Check again', exact=True), 'Enter')
        expect(status).to_have_text('Round 2 is waiting for an Author to confirm the policy links.', timeout=15000)
        expect(approval).to_contain_text('Unchanged since round 1')
        key(page, section.get_by_role('button', name='Confirm all unchanged', exact=True), 'Enter')
        expect(confirm).to_be_checked()
        opener = masked.get_by_role('button', name='Add policy', exact=True)
        expect(opener).to_have_attribute('aria-expanded', 'false')
        key(page, opener, 'Enter')
        expect(opener).to_have_attribute('aria-expanded', 'true')
        fits_narrow(page, 'search')
        masked.get_by_label('Search the policies').fill('approval link')
        expect(masked.get_by_role('button', name=re.compile('^Add [A-Z]'))).to_have_count(1)
        key(page, masked.get_by_role('button', name='Add SEC-004.1', exact=True), 'Enter')
        expect(masked).to_contain_text('Added by you')
        expect(opener).to_be_focused()
        expect(section).not_to_contain_text('so the round will stop')
        page.screenshot(path=str(OUTPUT / 'verification-added.png'), full_page=True)
        check('Check again brings the confirmed link back, marked unchanged; a policy is found by search and added by keyboard, and focus returns to Add policy.')

        fits_narrow(page, 'added')
        check('At 360px wide the stopped round, the open policy search and the added link all fit without sideways scrolling.')

        key(page, submit, 'Enter')
        expect(status).to_have_text('Round 2 passed: all 2 accepted obligations rest on a policy. Check the test coverage below.', timeout=15000)
        expect(heading).to_be_focused()
        expect(masked).to_contain_text('Added by author@example.test.')
        earlier = section.locator('details', has_text='Round 1: stopped')
        expect(earlier).not_to_have_attribute('open', '')
        key(page, earlier.locator(':scope > summary'), 'Enter')
        expect(earlier).to_contain_text('Indeterminate: no policy')
        size = 'words => getComputedStyle(words).fontSize'
        assert earlier.locator('blockquote').first.evaluate(size) == approval.locator('blockquote').first.evaluate(size), 'an earlier round is printed smaller'
        page.screenshot(path=str(OUTPUT / 'verification-passed.png'), full_page=True)
        page.reload(wait_until='networkidle')
        expect(status).to_contain_text('Round 2 passed')
        check('With the link added by hand the round passes; round 1 stays readable under Earlier rounds, and the result survives a reload.')

        coverage = page.get_by_role('region', name='Test coverage')
        covered = coverage.get_by_role('status')
        expect(covered).to_have_text('Test coverage has not been checked.')
        consent = coverage.get_by_label(re.compile(r'anthropic/claude-sonnet-4\.5'))
        expect(consent).not_to_be_checked()
        loose = consent.evaluate('box => [...box.parentElement.childNodes].filter(n => n.nodeType === 3 && n.textContent.trim()).length')
        assert loose == 0, 'the consent text is split into columns'
        key(page, consent, 'Space')
        key(page, coverage.get_by_role('button', name='Check test coverage', exact=True), 'Enter')
        expect(covered).to_have_text('Check 1 is running: reading the tests and judging them.')
        expect(coverage.get_by_role('heading', name='Test coverage', exact=True)).to_be_focused()
        expect(covered).to_have_text('Check 1 is done. Test scripts: 1 covered, 1 needs an update, 0 missing. 1 test disagrees with its obligation.', timeout=15000)
        items = coverage.locator('.cv-item')
        expect(items).to_have_count(2)
        expect(items.first).to_contain_text('Account numbers are masked')
        expect(items.first).to_contain_text('Needs an update')
        expect(items.first).to_contain_text('Disagrees with it')
        expect(items.first.locator('pre')).to_contain_text('GB29 NWBK')
        expect(coverage.locator('.vf-banner')).not_to_have_class(re.compile('tone-ready'))
        expect(items.nth(1)).to_contain_text('Not checked')
        tests = items.nth(1).locator('details.cv-tests')
        expect(tests).not_to_have_attribute('open', '')
        key(page, tests.locator(':scope > summary'), 'Enter')
        expect(tests.locator('pre')).to_have_text('expect(res.status()).toBe(403)')
        link = tests.get_by_role('link')
        expect(link).to_have_attribute('href', re.compile(r'^https://github\.com/acme/verifiers/blob/c{40}/tests/e2e/.+\.spec\.ts#L3-L9$'))
        page.screenshot(path=str(OUTPUT / 'verification-coverage.png'), full_page=True)
        fits_narrow(page, 'coverage')
        page.reload(wait_until='networkidle')
        expect(covered).to_contain_text('Check 1 is done.')
        check('After the round passes an Author checks coverage from the keyboard: the test that disagrees comes first with both texts, the covering test is quoted and linked, it fits at 360px and survives a reload.')

        plan = page.get_by_role('region', name='Verification plan')
        planned = plan.get_by_role('status').first
        expect(planned).to_have_text('There is no verification plan yet.')
        key(page, plan.get_by_role('button', name='Make the plan', exact=True), 'Enter')
        expect(planned).to_have_text('Version 1 cannot be approved yet: 1 question to answer, 1 undecided, 1 to run.', timeout=15000)
        expect(plan.get_by_role('heading', name='Verification plan', exact=True)).to_be_focused()
        lines = plan.locator('.cv-item')
        expect(lines).to_have_count(2)
        expect(lines.first).to_contain_text('Account numbers are masked')
        checked = lines.filter(has=page.get_by_role('heading', name='Self-approval refused', exact=True))
        expect(checked).to_contain_text('Run existing tests')
        expect(checked).to_contain_text('Checks all of it, judged by the coverage check')
        expect(checked.get_by_role('link').first).to_have_attribute('href', re.compile(r'^https://github\.com/acme/verifiers/blob/c{40}/tests/e2e/.+\.spec\.ts#L3$'))
        page.screenshot(path=str(OUTPUT / 'verification-plan-made.png'), full_page=True)
        check('An Author makes the plan from the keyboard: each obligation once, what needs work first, and the judged test linked at its line.')

        disputed = lines.filter(has=page.get_by_role('heading', name='Account numbers are masked', exact=True))
        question = disputed.get_by_role('group', name=re.compile('shows the full account number'))
        expect(question.locator('blockquote')).to_have_text(re.compile('.+'))
        expect(question.locator('pre')).to_contain_text('GB29 NWBK')
        expect(question.get_by_role('link')).to_have_attribute('href', re.compile(r'#L27$'))
        choices = question.get_by_role('group', name='Which one is right?').get_by_role('radio')
        expect(choices).to_have_count(3)
        for n in range(3):
            expect(choices.nth(n)).not_to_be_checked()
        answer = question.get_by_role('button', name='Save the answer', exact=True)
        expect(answer).to_be_disabled()
        expect(plan.get_by_role('button', name=re.compile('^Approve'))).to_have_count(0)
        expect(plan).to_contain_text('1 test disagrees with its obligation. Answer the question first.')
        plan.screenshot(path=str(OUTPUT / 'verification-question.png'))
        key(page, choices.nth(2), 'Space')
        expect(question.get_by_role('group', name='How much of the obligation does the test check?')).to_be_visible()
        fits_narrow(page, 'question')
        key(page, choices.nth(0), 'Space')
        question.get_by_label('Reason (optional)').fill('Screens show only the last four digits.')
        key(page, answer, 'Enter')
        expect(planned).to_have_text('Version 2 is waiting for the Author\'s approval: 1 to update, 1 to run.', timeout=15000)
        expect(disputed.get_by_role('heading', name='Account numbers are masked', exact=True)).to_be_focused()
        expect(question).to_contain_text('The test is wrong: author@example.test answered')
        expect(question).to_contain_text('Screens show only the last four digits.')
        expect(disputed).to_contain_text('Its test is wrong, so it must be changed to check what the obligation says.')
        plan.screenshot(path=str(OUTPUT / 'verification-question-answered.png'))
        check('A test that disagrees with its obligation is one question with both texts side by side, nothing chosen for the Author and no approval before it; the answer is given by keyboard, gives the next version, and focus returns to the obligation; it fits at 360px.')

        change = checked.locator('summary', has_text='Change this')
        key(page, change, 'Enter')
        key(page, checked.get_by_role('radio', name=re.compile('^Drop')), 'Space')
        save = checked.get_by_role('button', name='Save change', exact=True)
        expect(save).to_be_disabled()
        checked.get_by_label('Reason *').fill('It tests another rule.')
        page.screenshot(path=str(OUTPUT / 'verification-plan-change.png'), full_page=True)
        key(page, save, 'Enter')
        expect(planned).to_contain_text('Version 3 cannot be approved yet: 1 undecided', timeout=15000)
        expect(checked.get_by_role('heading', name='Self-approval refused', exact=True)).to_be_focused()
        expect(plan).to_contain_text('1 obligation is undecided.')
        expect(plan.get_by_role('button', name=re.compile('^Approve'))).to_have_count(0)
        # An undecided line opens its own form, with no summary to press.
        key(page, checked.get_by_role('radio', name='Add an existing test'), 'Space')
        checked.get_by_label('Find a test by its name or file').fill('REQUESTER CANNOT')
        expect(checked.get_by_role('group', name='Which test?').get_by_role('radio')).to_have_count(1)
        key(page, checked.get_by_role('group', name='Which test?').get_by_role('radio'), 'Space')
        key(page, checked.get_by_role('radio', name='All of it'), 'Space')
        page.screenshot(path=str(OUTPUT / 'verification-plan-add.png'), full_page=True)
        fits_narrow(page, 'plan')
        unlabelled = page.evaluate("[...document.querySelectorAll('main input, main select, main textarea')].filter(e => !e.labels || !e.labels.length).map(e => e.name)")
        assert unlabelled == [], unlabelled
        key(page, save, 'Enter')
        expect(planned).to_contain_text('Version 4 is waiting for the Author\'s approval:', timeout=15000)
        expect(checked).to_contain_text('Checks all of it, said author@example.test')
        check('Dropping the only test needs a reason and leaves the obligation undecided, which blocks approval; a test found by name is added back; focus returns to the obligation; it fits at 360px.')

        suggested = plan.locator('summary', has_text='Suggested tests to run as well: 1 of 1')
        key(page, suggested, 'Enter')
        key(page, plan.get_by_role('checkbox', name='a Finance Approver can approve'), 'Space')
        key(page, plan.get_by_role('button', name='Save the suggested tests', exact=True), 'Enter')
        expect(planned).to_contain_text('Version 5', timeout=15000)
        expect(plan.locator('summary', has_text='Suggested tests to run as well: 0 of 1')).to_be_visible()
        key(page, plan.get_by_role('button', name='Approve version 5', exact=True), 'Enter')
        expect(planned).to_contain_text('Version 5 is approved by the Author:', timeout=15000)
        expect(plan.get_by_role('heading', name='Verification plan', exact=True)).to_be_focused()
        expect(plan).to_contain_text('This is not an independent approval.')
        page.screenshot(path=str(OUTPUT / 'verification-plan-approved.png'), full_page=True)
        page.reload(wait_until='networkidle')
        expect(planned).to_contain_text('Version 5 is approved by the Author:')
        check('A suggested test is left out, then exactly version 5 is approved after GitHub is read again; the page says it is the Author\'s approval, and it survives a reload.')

        phase = 'test runs'
        runs = page.get_by_role('region', name='Test runs', exact=True)
        ran = runs.get_by_role('status').first
        runs_heading = runs.get_by_role('heading', name='Test runs', exact=True)
        expect(ran).to_have_text('The tests have not been run.')
        key(page, runs.get_by_role('button', name='Run the tests', exact=True), 'Enter')
        expect(ran).to_have_text(re.compile(r'^Run 1 (is waiting for GitHub to start it|is going. Now: Run the tests)\.$'), timeout=15000)
        expect(runs_heading).to_be_focused()
        expect(runs.get_by_role('button', name='Run the tests', exact=True)).to_have_count(0)
        expect(ran).to_have_text('Run 1 is going. Now: Run the tests.', timeout=20000)
        page.screenshot(path=str(OUTPUT / 'verification-run-going.png'), full_page=True)
        expect(ran).to_have_text('Run 1 is done. 1 planned test: 1 failed at its check.', timeout=30000)
        broken = runs.locator('.cv-item').first
        expect(broken.get_by_role('heading', name='Self-approval refused', exact=True)).to_be_visible()
        expect(broken).to_contain_text('Failed at its check')
        expect(broken.locator('pre')).to_contain_text('Received: 200')
        expect(broken.get_by_role('link')).to_have_attribute('href', re.compile(r'^https://github\.com/acme/verifiers/blob/c{40}/tests/e2e/.+\.spec\.ts#L3$'))
        expect(runs.get_by_role('link', name='Open run 1 on GitHub')).to_have_attribute('href', 'https://github.com/acme/verifiers/actions/runs/101')
        expect(runs).to_contain_text('Account numbers are masked: its test is outdated and has to be replaced.')
        page.screenshot(path=str(OUTPUT / 'verification-run-failed.png'), full_page=True)
        fits_narrow(page, 'run')
        check('An Author runs the approved plan from the keyboard; the page follows the run by itself, then shows the failed check with its message and links, and the obligation no test ran for; it fits at 360px.')

        phase = 'result'
        result = page.get_by_role('region', name='Result', exact=True)
        decided = result.get_by_role('status').first
        expect(decided).to_have_text('NOT READY. 1 of 2 obligations is broken. 1 more is not fully tested.')
        expect(result.locator('.vf-banner')).to_have_class(re.compile('tone-not-ready'))
        expect(result.get_by_role('heading', level=4)).to_have_text(['Self-approval refused', 'Account numbers are masked'])
        first, second = result.locator('.cv-item').nth(0), result.locator('.cv-item').nth(1)
        expect(first.locator('pre')).to_contain_text('Received: 200')
        expect(first).to_contain_text('failed at its check in run 1.')
        expect(first).to_contain_text('Fix the application.')
        expect(second).to_contain_text('A test of it is wrong, so it does not count.')
        expect(second.get_by_role('group', name=re.compile('shows the full account number'))).to_contain_text('author@example.test answered')
        result.scroll_into_view_if_needed()
        page.screenshot(path=str(OUTPUT / 'verification-result-not-ready.png'), full_page=True)
        result.screenshot(path=str(OUTPUT / 'verification-result-section.png'))
        fits_narrow(page, 'result')
        with page.expect_download() as saved:
            key(page, result.get_by_role('link', name='Download the record', exact=True), 'Enter')
        record = json.loads(Path(saved.value.path()).read_text())
        assert record['body']['disposition'] == 'NOT_READY' and record['digest'] == result.locator('.rs-digest').inner_text(), 'the download is the record on the page'
        check('The result appears by itself when the run ends: NOT READY, the broken obligation first with its message and what to do, then the one whose test is wrong; the exact record downloads from the keyboard; it fits at 360px.')

        phase = 'test runs'
        key(page, runs.get_by_role('button', name='Run the tests again', exact=True), 'Enter')
        expect(ran).to_contain_text('Run 2', timeout=15000)
        key(page, runs.get_by_role('button', name='Cancel the run', exact=True), 'Enter')
        expect(ran).to_have_text('Run 2 was cancelled.', timeout=30000)
        expect(runs_heading).to_be_focused()
        expect(runs.locator('.rn-earlier')).to_contain_text('requester cannot approve (run 1)')
        key(page, runs.get_by_role('button', name='Run the tests again', exact=True), 'Enter')
        expect(ran).to_have_text('Run 3 is done. 1 planned test: 1 passed.', timeout=40000)
        expect(runs.locator('.rn-earlier')).to_contain_text('A later pass does not erase this.')
        expect(runs.locator('.vf-banner')).not_to_have_class(re.compile('tone-ready'))
        key(page, runs.locator('summary', has_text='Run 1 is done.'), 'Enter')
        expect(runs.locator('details', has_text='Run 1 is done.').locator('pre')).to_contain_text('Received: 200')
        page.reload(wait_until='networkidle')
        expect(ran).to_have_text('Run 3 is done. 1 planned test: 1 passed.')
        page.screenshot(path=str(OUTPUT / 'verification-run-passed.png'), full_page=True)
        check('A run is cancelled and another passes; the failure of run 1 stays in sight, its record opens from the list, and the pass is not shown as a success.')

        phase = 'result'
        expect(decided).to_have_text('NOT READY. 1 of 2 obligations is broken. 1 more is not fully tested.')
        expect(first).to_contain_text('failed at its check in run 1.')
        expect(first).to_contain_text('A later pass does not erase a failure at the same commit.')
        expect(first.locator('.pill', has_text='Passed')).to_be_visible()
        key(page, result.locator('summary', has_text='Result 1, from run 1: NOT READY.'), 'Enter')
        expect(result.locator('details', has_text='Result 1, from run 1').get_by_label('Message of the test')).to_contain_text('Received: 200')
        page.screenshot(path=str(OUTPUT / 'verification-result-rerun.png'), full_page=True)
        result.screenshot(path=str(OUTPUT / 'verification-result-rerun-section.png'))
        check('After the test passes the result is still NOT READY and says why; the cancelled run gave no result; the first result opens as it was stored.')

        phase = 'after a failure'
        doubt = first.locator('summary', has_text='Is it the test that is wrong?')
        expect(doubt).to_have_count(1)
        key(page, doubt, 'Enter')
        compare = first.get_by_role('button', name='Compare them', exact=True)
        expect(compare).to_be_disabled()
        agree = first.get_by_label(re.compile(r'anthropic/claude-sonnet-4\.5'))
        expect(agree).not_to_be_checked()
        key(page, agree, 'Space')
        result.screenshot(path=str(OUTPUT / 'verification-compare.png'))
        fits_narrow(page, 'compare')
        key(page, compare, 'Enter')
        expect(first).to_contain_text('The test is being compared with this obligation.', timeout=15000)
        expect(first.get_by_role('heading', name='Self-approval refused', exact=True)).to_be_focused()
        doubted = first.get_by_role('group', name=re.compile('“requester cannot approve” disagrees'))
        expect(doubted).to_be_visible(timeout=20000)
        expect(doubted.locator('blockquote')).to_have_text(re.compile('.+'))
        expect(doubted.locator('pre')).to_have_text('expect(res.status()).toBe(403)')
        expect(doubted.get_by_role('radio')).to_have_count(3)
        expect(decided).to_have_text('NOT READY. 1 of 2 obligations is broken. 1 more is not fully tested.')
        expect(checked).to_contain_text('The test “requester cannot approve” failed and disagrees with this obligation. The question is under Result, beside the failed test.', timeout=15000)
        expect(checked.get_by_role('group', name=re.compile('disagrees'))).to_have_count(0)
        unlabelled = page.evaluate("[...document.querySelectorAll('main input, main select, main textarea')].filter(e => !e.labels || !e.labels.length).map(e => e.name)")
        assert unlabelled == [], unlabelled
        result.screenshot(path=str(OUTPUT / 'verification-failure-question.png'))
        fits_narrow(page, 'failure-question')
        key(page, doubted.get_by_role('radio').nth(0), 'Space')
        key(page, doubted.get_by_role('button', name='Save the answer', exact=True), 'Enter')
        expect(decided).to_have_text('NOT READY. 2 of 2 obligations are not fully tested.', timeout=15000)
        answered = result.locator('.cv-item', has=page.get_by_role('heading', name='Self-approval refused', exact=True)).first
        expect(answered.get_by_role('heading', name='Self-approval refused', exact=True)).to_be_focused()
        expect(answered).to_contain_text('Does not count: the test is wrong.')
        expect(answered).to_contain_text('The test is wrong: author@example.test answered')
        expect(answered.locator('summary', has_text='Change the answer')).to_have_count(1)
        expect(result.locator('summary', has_text='Result 2, from run 3: NOT READY.')).to_have_count(1)
        expect(planned).to_contain_text('Version 5 is approved by the Author:')
        expect(checked).to_contain_text('An Author answered “The test is wrong”.', timeout=15000)
        page.reload(wait_until='networkidle')
        expect(decided).to_have_text('NOT READY. 2 of 2 obligations are not fully tested.')
        result.screenshot(path=str(OUTPUT / 'verification-failure-answered.png'))
        check('An Author has the failed test compared with its obligation from the keyboard, after confirming what is sent; the page follows it and shows one question beside the failure; the answer gives the next result, still NOT READY, and leaves the approved plan as it is; it fits at 360px.')

        sign_out(page)
        sign_in(page, fixture, 'viewer@example.test')
        page.goto(set_url, wait_until='networkidle')
        expect(status).to_contain_text('Round 2 passed')
        expect(section.get_by_role('radio')).to_have_count(0)
        for name in ['Start verification', 'Check again', 'Submit']:
            expect(section.get_by_role('button', name=name, exact=True)).to_have_count(0)
        expect(covered).to_contain_text('Check 1 is done.')
        expect(coverage.get_by_role('button')).to_have_count(0)
        expect(coverage.get_by_role('checkbox')).to_have_count(0)
        expect(planned).to_contain_text('Version 5 is approved by the Author:')
        for role in ['button', 'checkbox', 'radio', 'textbox']:
            expect(plan.get_by_role(role)).to_have_count(0)
            expect(runs.get_by_role(role)).to_have_count(0)
        expect(ran).to_have_text('Run 3 is done. 1 planned test: 1 passed.')
        expect(decided).to_contain_text('NOT READY.')
        for role in ['button', 'checkbox', 'radio', 'textbox']:
            expect(result.get_by_role(role)).to_have_count(0)
        check('A Viewer reads the passed round, its coverage, the approved plan, the test runs and the result, and is offered no action.')

        assert not errors, errors
        check('The verification journey has no uncaught page errors and no Content Security Policy violations.')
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
    (OUTPUT / 'verification-browser-report.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report, indent=2))
if not report['passed']:
    raise SystemExit(1)
