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
    expect(page.locator('.account-button')).to_be_visible()


def sign_out(page):
    # Sign out lives in the account menu (header), not on the page itself.
    page.locator('.account-button').click()
    page.get_by_role('menuitem', name='Sign out', exact=True).click()
    expect(page.get_by_role('heading', name='Welcome to Qivvera', exact=True)).to_be_visible()


FIRST, SECOND, THIRD = 'Self-approval refused', 'Bank details stay unchanged until approved', 'Approval links expire'


def bell(page):
    """The header link to the notifications page; its label carries the unread count."""
    return page.get_by_role('banner').get_by_role('link', name=re.compile(r'^Notifications'))


def shoot(page, name):
    """A screenshot once the page's own motion (fade-ins, the bell's pop) has finished, so the picture shows the settled screen."""
    for _ in range(40):                      # polled with evaluate: wait_for_function evaluates a string, which the page's CSP refuses
        running = page.evaluate("document.getAnimations().filter(a => a.playState === 'running' && a.effect.getTiming().iterations !== Infinity).length")
        if not running:
            break
        page.wait_for_timeout(100)
    page.screenshot(path=str(OUTPUT / name), full_page=True)


def level(card, word):
    """Chooses the criticality; the chosen one is named with a leading tick, so match with or without it."""
    card.get_by_role('radio', name=re.compile(rf'^(\u2713 )?{word}$')).check()


def pick(page, title):
    """Opens one obligation from the review list and returns its card."""
    page.get_by_role('navigation', name='Obligations').get_by_role('button', name=re.compile(re.escape(title))).click()
    card = page.get_by_role('region', name=title, exact=True)
    expect(card).to_be_visible()
    return card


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

        # The Author evaluates the pull request; the agents publish three drafts.
        sign_in(page, fixture, 'author@example.test')
        page.goto(f'{fixture.origin}/#/applications/{fixture.application}/pulls', wait_until='networkidle')
        page.get_by_role('button', name='Evaluate pull request #6', exact=True).click()
        page.get_by_label(re.compile(r'anthropic/claude-sonnet-4\.5')).check()
        page.get_by_role('button', name='Start evaluation', exact=True).click()
        page.wait_for_url(re.compile(r'#/evaluations/[0-9a-f-]{36}$'), timeout=15000)
        evaluation_url = page.url
        review_link = page.get_by_role('link', name='Review 3 obligations', exact=True)
        expect(review_link).to_be_visible(timeout=20000)
        check('After Evaluate, the evaluation page follows the run until its obligations wait for review, then links to the review.')

        review_link.click()
        expect(page.get_by_role('heading', name='Review obligations', exact=True)).to_be_visible()
        card = pick(page, FIRST)
        expect(card).to_contain_text('Draft')
        expect(card).to_contain_text("The requester can't approve their own change.")
        expect(card).to_contain_text('agents suggested CRITICAL')
        expect(card.get_by_role('button', name='Accept')).to_have_count(0)
        unlabelled = page.evaluate("[...document.querySelectorAll('main input, main select, main textarea')].filter(e => !e.labels || !e.labels.length).map(e => e.id)")
        assert unlabelled == [], unlabelled
        shoot(page, 'review-author.png')
        for title in (FIRST, SECOND, THIRD):
            card = pick(page, title)
            card.get_by_role('button', name='Submit for review').click()
            expect(page.get_by_role('status').filter(has_text=f'"{title}": submitted for review')).to_be_visible()
            expect(card).to_contain_text('In review')
        # Their own submissions send them nothing: the one unread notice is the "drafts are ready" one from the publish step.
        expect(bell(page)).to_have_attribute('aria-label', 'Notifications, 1 unread')
        check('The Author sees each obligation with its exact quote and evidence, cannot decide, and submits all three; a polite status names each. Their bell counts only the "drafts are ready" notice.')
        sign_out(page)

        # The Policy Authority sees the bell count, reads the notices, accepts one and rejects another.
        sign_in(page, fixture, 'authority@example.test')
        expect(bell(page)).to_have_attribute('aria-label', 'Notifications, 3 unread')
        page.get_by_role('navigation', name='Main navigation').get_by_role('link', name='Notifications', exact=True).click()
        expect(page.get_by_role('heading', name='Notifications', exact=True)).to_be_visible()
        waiting = page.locator('li.note').filter(has_text='Review waiting')
        expect(waiting).to_have_count(3)
        shoot(page, 'notifications-authority.png')
        marks = page.get_by_role('button', name=re.compile(r'^Mark ".*" as read$'))
        marks.first.click()
        expect(page.get_by_role('status').filter(has_text='Marked as read.')).to_be_visible()
        expect(marks).to_have_count(2)
        expect(bell(page)).to_have_attribute('aria-label', 'Notifications, 2 unread')
        marks.first.click()
        expect(marks).to_have_count(1)
        expect(bell(page)).to_have_attribute('aria-label', 'Notifications, 1 unread')
        check('The Authority\'s bell counts the three waiting reviews; "Mark read" lowers the count in the header as well as on the page.')
        page.locator('li.note-new').get_by_role('link', name=re.compile('^Open')).click()
        expect(page.get_by_role('heading', name='Review obligations', exact=True)).to_be_visible()

        card = pick(page, FIRST)
        accept = card.get_by_role('button', name='Accept')
        expect(accept).to_be_disabled()
        card.get_by_label(re.compile('^Reason')).fill('Required by SEC-004; checked against VP-184.')
        level(card, 'High')
        accept.focus()
        page.keyboard.press('Enter')
        expect(page.get_by_role('status').filter(has_text=f'"{FIRST}": accepted')).to_be_visible()
        card = pick(page, FIRST)
        expect(card).to_contain_text('Accepted')
        expect(card).to_contain_text('Required by SEC-004; checked against VP-184.')
        card = pick(page, SECOND)
        card.get_by_label(re.compile('^Reason')).fill('Out of scope: this belongs to the payments change.')
        card.get_by_role('button', name='Reject').click()
        expect(page.get_by_role('status').filter(has_text=f'"{SECOND}": rejected')).to_be_visible()
        check('The Policy Authority opens the review from a notice, accepts one obligation (from the keyboard) with a reason and a criticality, and rejects another with a reason.')
        sign_out(page)

        # The Author hears both decisions, takes the third obligation back, and sends it again.
        sign_in(page, fixture, 'author@example.test')
        expect(bell(page)).to_have_attribute('aria-label', 'Notifications, 3 unread')
        page.get_by_role('navigation', name='Main navigation').get_by_role('link', name='Notifications', exact=True).click()
        expect(page.get_by_role('heading', name='Notifications', exact=True)).to_be_visible()
        expect(page.locator('li.note').filter(has_text='3 draft obligations from the agents for pull request #6 are ready for you to check and submit.')).to_have_count(1)
        accepted = page.locator('li.note').filter(has_text=f'Accepted: "{FIRST}" for pull request #6. Criticality: HIGH.')
        rejected = page.locator('li.note').filter(has_text=f'Rejected: "{SECOND}" for pull request #6.')
        expect(accepted).to_have_count(1)
        expect(accepted).to_contain_text('Required by SEC-004')
        expect(rejected).to_have_count(1)
        expect(rejected).to_contain_text('Out of scope: this belongs to the payments change.')
        shoot(page, 'notifications-author.png')
        accepted.get_by_role('button', name=re.compile('^Mark')).click()
        expect(bell(page)).to_have_attribute('aria-label', 'Notifications, 2 unread')
        rejected.get_by_role('link', name=re.compile('^Open')).click()
        expect(page.get_by_role('heading', name='Review obligations', exact=True)).to_be_visible()
        check('The Author\'s bell counts the two decisions (and the drafts notice); each notice names the obligation, the reason and (for the acceptance) the criticality.')

        card = pick(page, THIRD)
        card.get_by_role('button', name='Withdraw', exact=True).click()
        expect(page.get_by_role('status').filter(has_text=f'"{THIRD}": withdrawn')).to_be_visible()
        expect(card).to_contain_text('Draft')
        card.get_by_role('button', name='Submit for review').click()
        expect(page.get_by_role('status').filter(has_text=f'"{THIRD}": submitted for review')).to_be_visible()
        check('The Author withdraws the third obligation and submits it again.')
        sign_out(page)

        # The Authority is told about the withdrawal and the new submission, then decides the last one.
        sign_in(page, fixture, 'authority@example.test')
        expect(bell(page)).to_have_attribute('aria-label', 'Notifications, 3 unread')
        page.get_by_role('navigation', name='Main navigation').get_by_role('link', name='Notifications', exact=True).click()
        expect(page.get_by_role('heading', name='Notifications', exact=True)).to_be_visible()
        withdrawn = page.locator('li.note').filter(has_text=f'Withdrawn: "{THIRD}" for pull request #6 was taken back from review by author@example.test')
        expect(withdrawn).to_have_count(1)
        expect(withdrawn).to_contain_text('no longer waiting for you')
        check('The Authority is notified of the withdrawal, and of the new submission, with their bell count.')
        withdrawn.get_by_role('link', name=re.compile('^Open')).click()
        expect(page.get_by_role('heading', name='Review obligations', exact=True)).to_be_visible()
        card = pick(page, THIRD)
        card.get_by_label(re.compile('^Reason')).fill('Checked against the link policy in SEC-009.')
        level(card, 'Medium')
        card.get_by_role('button', name='Accept').click()
        expect(page.get_by_role('status').filter(has_text=f'"{THIRD}": accepted')).to_be_visible()

        freeze = page.get_by_role('button', name='Freeze set', exact=True)
        expect(freeze).to_be_disabled()
        page.get_by_label(re.compile('^Reason')).last.fill('All obligations decided for c0ffee1.')
        shoot(page, 'review-freeze.png')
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
        assert sorted((o['title'], o['decision']) for o in downloaded['body']['obligations']) == sorted([(FIRST, 'ACCEPTED'), (SECOND, 'REJECTED'), (THIRD, 'ACCEPTED')]), downloaded['body']['obligations']
        shoot(page, 'frozen-set.png')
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
