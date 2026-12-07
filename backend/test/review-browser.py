"""Native review-and-freeze journey (obligation workflow) over real HTTP, authentication, PostgreSQL and service code:
Evaluate a pull request; the (stand-in) agents publish a draft; the Author checks it and submits it; the Policy
Authority hears about it, accepts it with a reason and a criticality, freezes the set and downloads it with its digest.

Only the outside services and the agents are stand-ins (review-browser-fixture.mjs). Checks labels, the polite status
region, role-bound actions, the version-bound freeze and the digest. Missing Chromium fails, never skips.
"""
from pathlib import Path
from datetime import datetime, timezone
import hashlib
import json
import os
import queue
import re
import secrets
import subprocess
import threading

from playwright.sync_api import sync_playwright, expect

WORK = Path(__file__).resolve().parents[1]
OUTPUT = Path(os.environ.get('QIVVERA_TEST_OUTPUT', str(WORK / 'review-test-results'))) / 'review'
OUTPUT.mkdir(parents=True, exist_ok=True)
checks = []
report = {
    'status': 'running', 'passed': False, 'checks': checks,
    'method': 'Native Chromium, real HTTP/authentication, disposable PostgreSQL; GitHub, Jira, Xray, OpenRouter and the agents service replaced by stand-ins.',
    'hostedHTTPS': False, 'realAgents': False,
    'startedAt': datetime.now(timezone.utc).isoformat(),
}


def check(description):
    checks.append(description)


def canonical(value):
    if isinstance(value, list):
        return '[' + ','.join(canonical(v) for v in value) + ']'
    if isinstance(value, dict):
        return '{' + ','.join(json.dumps(k) + ':' + canonical(value[k]) for k in sorted(value)) + '}'
    return json.dumps(value, ensure_ascii=False)


class Fixture:
    def __init__(self):
        self.password = secrets.token_urlsafe(32)
        port = int(os.environ.get('REVIEW_TEST_PORT', '3198'))
        self.log = (OUTPUT / 'review-fixture.log').open('w')
        self.process = subprocess.Popen(['node', 'test/review-browser-fixture.mjs'], cwd=WORK,
                                        env={**os.environ, 'REVIEW_TEST_PORT': str(port), 'REVIEW_TEST_PASSWORD': self.password},
                                        stdout=subprocess.PIPE, stderr=self.log, text=True)
        lines = queue.Queue()
        threading.Thread(target=lambda: lines.put(self.process.stdout.readline()), daemon=True).start()
        try:
            started = json.loads(lines.get(timeout=30))
            self.origin, self.application = started['origin'], started['applicationId']
        except Exception:
            self.stop()
            raise RuntimeError('Review fixture did not start; inspect review-fixture.log.')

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
        context = browser.new_context(viewport={'width': 1440, 'height': 1000}, accept_downloads=True)
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))

        # The Author evaluates the pull request; the agents publish one draft.
        sign_in(page, fixture, 'author@example.test')
        page.goto(f'{fixture.origin}/#/applications/{fixture.application}/pulls', wait_until='networkidle')
        page.get_by_role('button', name='Evaluate pull request #6', exact=True).click()
        page.get_by_label(re.compile(r'anthropic/claude-sonnet-4\.5')).check()
        page.get_by_role('button', name='Start evaluation', exact=True).click()
        page.wait_for_url(re.compile(r'#/evaluations/[0-9a-f-]{36}$'), timeout=15000)
        evaluation_url = page.url
        review_link = page.get_by_role('link', name='Review the proposed obligations', exact=True)
        expect(review_link).to_be_visible(timeout=20000)
        check('After Evaluate, the evaluation page follows the run until its obligations wait for review, then links to the review.')

        review_link.click()
        expect(page.get_by_role('heading', name='Review obligations', exact=True)).to_be_visible()
        card = page.get_by_role('region', name=re.compile('Self-approval refused'))
        expect(card).to_contain_text('Draft')
        expect(card).to_contain_text("The requester can't approve their own change.")
        expect(card).to_contain_text('agents suggested CRITICAL')
        expect(card.get_by_role('button', name='Accept')).to_have_count(0)
        unlabelled = page.evaluate("[...document.querySelectorAll('main input, main select, main textarea')].filter(e => !e.labels || !e.labels.length).map(e => e.id)")
        assert unlabelled == [], unlabelled
        page.screenshot(path=str(OUTPUT / 'review-author.png'), full_page=True)
        card.get_by_role('button', name='Submit for review').click()
        expect(page.get_by_role('status').filter(has_text='submitted for review')).to_be_visible()
        expect(card).to_contain_text('In review')
        check('The Author sees each obligation with its exact quote and evidence, cannot decide, and submits it; a polite status says so.')
        sign_out(page)

        # The Policy Authority is notified, accepts with a reason and a criticality, and freezes.
        sign_in(page, fixture, 'authority@example.test')
        page.get_by_role('navigation', name='Main navigation').get_by_role('link', name='Notifications', exact=True).click()
        expect(page.get_by_role('heading', name='Notifications', exact=True)).to_be_visible()
        notice = page.locator('li').filter(has_text='Review waiting')
        expect(notice).to_have_count(1)
        notice.get_by_role('link', name='Open').click()
        expect(page.get_by_role('heading', name='Review obligations', exact=True)).to_be_visible()
        card = page.get_by_role('region', name=re.compile('Self-approval refused'))
        accept = card.get_by_role('button', name='Accept')
        expect(accept).to_be_disabled()
        card.get_by_label(re.compile('^Reason')).fill('Required by SEC-004; checked against VP-184.')
        card.get_by_label('Criticality if accepted').select_option('HIGH')
        accept.focus()
        page.keyboard.press('Enter')
        expect(page.get_by_role('status').filter(has_text='accepted')).to_be_visible()
        expect(card).to_contain_text('Accepted')
        expect(card).to_contain_text('criticality HIGH')
        check('The Policy Authority is notified, opens the review, and accepts (from the keyboard) with a required reason and their criticality.')

        freeze = page.get_by_role('button', name='Freeze set', exact=True)
        expect(freeze).to_be_disabled()
        page.get_by_label(re.compile('^Reason')).last.fill('All obligations decided for c0ffee1.')
        page.screenshot(path=str(OUTPUT / 'review-freeze.png'), full_page=True)
        freeze.click()
        page.wait_for_url(re.compile(r'#/frozen-sets/[0-9a-f-]{36}$'), timeout=15000)
        expect(page.get_by_role('heading', name='Frozen obligation set', exact=True)).to_be_visible()
        expect(page.get_by_text('Digest verified', exact=True)).to_be_visible()
        expect(page.get_by_role('table', name='Frozen obligations')).to_contain_text('Accepted')
        expect(page.get_by_role('table', name='Frozen obligations')).to_contain_text('HIGH')
        with page.expect_download() as info:
            page.get_by_role('link', name='Download JSON').click()
        downloaded = json.loads(Path(info.value.path()).read_text())
        assert downloaded['digest'] == 'sha256:' + hashlib.sha256(canonical(downloaded['body']).encode()).hexdigest(), 'the download matches its digest'
        assert downloaded['body']['obligations'][0]['decision'] == 'ACCEPTED'
        page.screenshot(path=str(OUTPUT / 'frozen-set.png'), full_page=True)
        check('Freezing needs a reason, opens the frozen set with its verified digest, and the downloaded JSON matches that digest.')

        page.goto(evaluation_url, wait_until='networkidle')
        expect(page.get_by_text('Obligations frozen', exact=True)).to_be_visible()
        expect(page.get_by_role('button', name='Cancel evaluation')).to_have_count(0)
        page.goto(f'{fixture.origin}/#/applications/{fixture.application}/pulls', wait_until='networkidle')
        expect(page.get_by_text('Obligations frozen', exact=True)).to_be_visible(timeout=15000)
        check('The evaluation is final and the pull request shows Obligations frozen.')

        assert not errors, errors
        check('The review and freeze journey has no uncaught page JavaScript errors.')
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
    (OUTPUT / 'review-browser-report.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report, indent=2))
if not report['passed']:
    raise SystemExit(1)
