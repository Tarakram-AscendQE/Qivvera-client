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
# The ideas the agents could not back with evidence (review-browser-fixture.mjs): the Author submits one, dismisses one and leaves one.
SUBMITTED_IDEA, DISMISSED_IDEA, LEFT_IDEA = 'Approval links are single-use', 'Approval attempts are rate-limited', 'The supplier is told when their account changes'
IDEA_NOTE = 'Forwarded approval links are a real risk, so a link should work once.'
IDEA_REASON = 'Rate limits belong to the gateway change, not this one.'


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

        # The progress boxes agree with the finished run, and no word spills out of a box at a laptop, a wide or a narrow window.
        expect(page.locator('.ev-node .ev-s em', has_text='Working')).to_have_count(0)
        spill = """() => {
          const bad = [];
          for (const n of document.querySelectorAll('.ev-node')) {
            const b = n.getBoundingClientRect(), cs = getComputedStyle(n);
            const right = b.right - parseFloat(cs.paddingRight) - parseFloat(cs.borderRightWidth);
            for (const sel of ['.ev-t', '.ev-s', '.ev-r']) {
              const el = n.querySelector(sel); if (!el) continue;
              const range = document.createRange(); range.selectNodeContents(el);
              if (el.scrollWidth > el.clientWidth + 1) bad.push(n.dataset.step + ' ' + sel + ' is cut');
              else if (range.getBoundingClientRect().right > right + 0.5) bad.push(n.dataset.step + ' ' + sel + ' passes the box edge');
            }
          }
          return bad;
        }"""
        for width in (1000, 1440, 1920):
            page.set_viewport_size({'width': width, 'height': 1000})
            expect(page.locator('.ev-node').first).to_be_visible()
            assert page.evaluate(spill) == [], (width, page.evaluate(spill))
            if width == 1920:
                shoot(page, 'evaluation-progress-wide.png')
        page.set_viewport_size({'width': 1440, 'height': 1000})
        check('The finished evaluation shows no box still working, and no word in a progress box passes its edge at 1000, 1440 or 1920 pixels wide.')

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

        # The agents' ideas with no evidence sit in their own section, as opinion. The Author dismisses one and submits one.
        section = page.get_by_role('region', name='Agent-Speculated Obligations', exact=True)
        expect(section).to_be_visible()
        expect(section).to_contain_text('3 kept')
        expect(section).to_contain_text('AI opinion. Not evidence. Not checked against any source.')
        expect(section.get_by_text('No evidence', exact=True)).to_have_count(3)
        expect(section.get_by_role('heading', name=LEFT_IDEA, level=3)).to_be_visible()
        expect(section).to_contain_text('Dropped by the Critic or code (1)')
        expect(page.get_by_role('navigation', name='Obligations').get_by_role('button', name=re.compile(re.escape(SUBMITTED_IDEA)))).to_have_count(0)
        shoot(page, 'review-speculation.png')
        section.get_by_role('button', name=f'Dismiss: {DISMISSED_IDEA}', exact=True).click()
        reason = section.get_by_label(re.compile('^Why dismiss it\\?'))
        expect(reason).to_be_focused()
        reason.fill('too short')                                   # nine characters once trimmed
        expect(section.get_by_role('button', name='Dismiss', exact=True)).to_be_disabled()
        reason.fill(IDEA_REASON)
        section.get_by_role('button', name='Dismiss', exact=True).click()
        expect(page.get_by_role('status').filter(has_text=f'"{DISMISSED_IDEA}": dismissed')).to_be_visible()
        expect(section).to_contain_text('2 kept')
        expect(section.get_by_role('heading', name=DISMISSED_IDEA, level=3)).to_have_count(0)
        section.get_by_role('button', name=f'Submit to Policy Authority: {SUBMITTED_IDEA}', exact=True).click()
        note = section.get_by_label(re.compile('^Why is this valid and relevant\\?'))
        expect(note).to_be_focused()
        note.fill(IDEA_NOTE)
        section.get_by_role('button', name='Submit to Policy Authority', exact=True).click()
        expect(page.get_by_role('status').filter(has_text=f'"{SUBMITTED_IDEA}": submitted to the Policy Authority')).to_be_visible()
        expect(section).to_contain_text('1 kept')
        # The new obligation is in the list, marked speculated, with no facts: the Critic's words and the Author's note instead.
        card = page.get_by_role('region', name=SUBMITTED_IDEA, exact=True)
        expect(card).to_be_visible()
        expect(card).to_contain_text('In review')
        expect(card).to_contain_text('Speculated')
        expect(card).to_contain_text('No evidence cited')
        expect(card).to_contain_text(IDEA_NOTE)
        expect(card).to_contain_text('Speculated by the agents, submitted by author@example.test')
        expect(card.get_by_role('button', name='Accept')).to_have_count(0)
        shoot(page, 'review-speculated-obligation.png')
        check('The Author sees the agents\' ideas in their own section as AI opinion with no evidence, dismisses one with a reason (the form takes focus and needs ten characters) and submits one with a note; the submitted one joins the list in review, marked speculated, showing the Critic\'s words and the note instead of facts.')
        # The quality card: counts and lists, always with its note; strength is words on each obligation.
        quality = page.get_by_role('region', name='Obligation quality', exact=True)
        expect(quality).to_contain_text('3 of 3 obligations from the agents have strong evidence, 0 weak. 1 made from an idea has no evidence.')
        expect(quality).to_contain_text('Needs a person: 1 kept idea waiting for an Author.')
        expect(quality).to_contain_text('Measured against what the agents found. It does not show that nothing was missed.')
        toggle = quality.get_by_role('button', name='What do these numbers mean?')
        expect(toggle).to_have_attribute('aria-expanded', 'false')
        toggle.click()
        expect(quality.get_by_role('button', name='Hide the explanation')).to_have_attribute('aria-expanded', 'true')
        expect(quality).to_contain_text('1 of 1')
        expect(quality).to_contain_text('4 ideas raised: 0 removed automatically as copies, 1 dropped by the Critic after looking into it, 3 kept for an Author.')
        expect(quality).to_contain_text('1 submitted (0 accepted, 0 rejected, 1 still open), 1 dismissed, 1 not decided yet')
        expect(page.get_by_role('navigation', name='Obligations').get_by_text(re.compile('Evidence: strong')).first).to_be_visible()
        expect(pick(page, FIRST)).to_contain_text('Strong: a requirement cited from Jira, Xray, API text or a policy')
        # Change coverage: two of the three changed items are named by an obligation; the third is listed as not named.
        expect(quality).to_contain_text('2 of 3 changed items are named by an obligation.')
        expect(quality.get_by_role('list', name='Changed items not named')).to_contain_text('POST /api/payments/cancel')
        quality.get_by_role('button', name='Hide the explanation').click()
        check('The review page shows the Obligation quality card: a plain summary, what needs a person and the standing note, with the numbers explained behind an expanding button (each a question with its answer, counts with lists, the speculation funnel adding up), and "Evidence: strong" in words on each obligation with its explanation.')
        first = pick(page, FIRST)
        expect(first.get_by_role('list', name='Changes it names')).to_contain_text('POST /api/payments/approve')
        expect(first).to_contain_text('Only the names were checked; nobody has tested that the change meets it.')
        expect(first).to_contain_text("The AI's own estimate of how sure it is: 0.85 out of 1. It is not evidence and is not counted anywhere.")
        expect(pick(page, THIRD).get_by_role('list', name='Changes it names')).to_have_count(0)
        check('Change coverage reads "2 of 3 changed items named by an obligation" and lists the one nobody names; the detail lists the changes an obligation names, says only the names were checked, and shows the model\'s own estimate as not evidence.')
        # One panel offers every draft at once, and says where they came from; nobody is warned about a missing Policy Authority because one holds the role.
        send = page.get_by_role('region', name='Send for review', exact=True)
        expect(send).to_contain_text('3 obligations are still drafts, not yet with a Policy Authority: 3 from the agents.')
        expect(send.get_by_role('button', name='Send all 3 for review', exact=True)).to_be_visible()
        expect(page.get_by_text('No Policy Authority is assigned')).to_have_count(0)
        shoot(page, 'review-send-all.png')
        for title in (FIRST, SECOND):
            card = pick(page, title)
            card.get_by_role('button', name='Submit for review').click()
            expect(page.get_by_role('status').filter(has_text=f'"{title}": submitted for review')).to_be_visible()
            expect(card).to_contain_text('In review')
        # The last draft goes through the panel: one request naming the draft the page showed, the page reads the review again, and the message takes focus (the button is gone).
        expect(send).to_contain_text('1 obligation is still a draft')
        send.get_by_role('button', name='Send all 1 for review', exact=True).click()
        sent = page.get_by_role('status').filter(has_text='1 obligation sent for review.')
        expect(sent).to_be_visible()
        expect(sent).to_be_focused()
        expect(page.get_by_role('region', name='Send for review', exact=True)).to_have_count(0)
        expect(pick(page, THIRD)).to_contain_text('In review')
        # Their own submissions send them nothing: the unread notices are the two the publish step wrote ("drafts are ready", "ideas are waiting").
        expect(bell(page)).to_have_attribute('aria-label', 'Notifications, 2 unread')
        check('The Author sees each obligation with its exact quote and evidence, cannot decide, submits two one by one (a polite status names each) and sends the last through the "Send for review" panel, which counted three drafts and where they came from, reads the review again and moves focus to its message. Their bell counts only the two notices from the publish step (drafts ready, kept ideas waiting).')
        sign_out(page)

        # The Policy Authority sees the bell count, reads the notices, accepts one and rejects another.
        sign_in(page, fixture, 'authority@example.test')
        expect(bell(page)).to_have_attribute('aria-label', 'Notifications, 4 unread')
        page.get_by_role('navigation', name='Main navigation').get_by_role('link', name='Notifications', exact=True).click()
        expect(page.get_by_role('heading', name='Notifications', exact=True)).to_be_visible()
        waiting = page.locator('li.note').filter(has_text='Review waiting')
        expect(waiting).to_have_count(4)
        speculated_note = waiting.filter(has_text=f'"{SUBMITTED_IDEA}" is waiting for your review. It was speculated by an agent with no evidence, and submitted by author@example.test.')
        expect(speculated_note).to_have_count(1)
        expect(waiting.filter(has_text='1 obligation is waiting for your review for pull request #6, sent by author@example.test. It came from the agents.')).to_have_count(1)
        shoot(page, 'notifications-authority.png')
        marks = page.get_by_role('button', name=re.compile(r'^Mark ".*" as read$'))
        marks.first.click()
        expect(page.get_by_role('status').filter(has_text='Marked as read.')).to_be_visible()
        expect(marks).to_have_count(3)
        expect(bell(page)).to_have_attribute('aria-label', 'Notifications, 3 unread')
        marks.first.click()
        expect(marks).to_have_count(2)
        expect(bell(page)).to_have_attribute('aria-label', 'Notifications, 2 unread')
        check('The Authority\'s bell counts the four waiting reviews (three drafts and the speculated one, whose notice says nothing supports it); "Mark read" lowers the count in the header as well as on the page.')
        page.locator('li.note-new').get_by_role('link', name=re.compile('^Open')).first.click()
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

        # The speculated obligation shows no facts, only the Critic's words and the Author's note, and warns before it is accepted.
        card = pick(page, SUBMITTED_IDEA)
        expect(card).to_contain_text('Speculated')
        expect(card).to_contain_text('No evidence cited')
        expect(card).to_contain_text('Plausible here: the change adds links, and nothing says how they behave.')
        expect(card).to_contain_text('Searched the policies and tickets for this rule and found none.')
        expect(card).to_contain_text(IDEA_NOTE)
        warning = 'No evidence supports this obligation. Accept it only if you are setting this rule on purpose, and say why.'
        expect(card).to_contain_text(warning)
        accept = card.get_by_role('button', name='Accept')
        expect(accept).to_have_accessible_description(re.compile(re.escape(warning)))
        expect(accept).to_be_disabled()
        shoot(page, 'review-authority-speculated.png')
        card.get_by_label(re.compile('^Reason')).fill('We are setting this rule on purpose: links are forwarded by email.')
        level(card, 'Medium')
        accept.click()
        expect(page.get_by_role('status').filter(has_text=f'"{SUBMITTED_IDEA}": accepted')).to_be_visible()
        card = pick(page, SUBMITTED_IDEA)
        expect(card).to_contain_text('Accepted')
        expect(card).to_contain_text('We are setting this rule on purpose: links are forwarded by email.')
        check('The Policy Authority is told the speculated obligation has no evidence, reads the Critic\'s words and the Author\'s note instead of facts, sees the warning tied to Accept, and accepts it with a reason and a criticality.')
        sign_out(page)

        # The Author hears both decisions, takes the third obligation back, and sends it again.
        sign_in(page, fixture, 'author@example.test')
        expect(bell(page)).to_have_attribute('aria-label', 'Notifications, 5 unread')
        page.get_by_role('navigation', name='Main navigation').get_by_role('link', name='Notifications', exact=True).click()
        expect(page.get_by_role('heading', name='Notifications', exact=True)).to_be_visible()
        expect(page.locator('li.note').filter(has_text='3 draft obligations from the agents for pull request #6 are ready for you to check and submit.')).to_have_count(1)
        ready = page.locator('li.note').filter(has_text='Speculation ready')
        expect(ready).to_have_count(1)
        expect(ready).to_contain_text('3 speculated obligations the Critic kept for pull request #6 are waiting for your decision. They are not with the Policy Authority until you submit them.')
        told = page.locator('li.note').filter(has_text=f'Your speculated obligation "{SUBMITTED_IDEA}" was accepted for pull request #6. Criticality: MEDIUM.')
        expect(told).to_have_count(1)
        expect(told).to_contain_text('We are setting this rule on purpose')
        accepted = page.locator('li.note').filter(has_text=f'Accepted: "{FIRST}" for pull request #6. Criticality: HIGH.')
        rejected = page.locator('li.note').filter(has_text=f'Rejected: "{SECOND}" for pull request #6.')
        expect(accepted).to_have_count(1)
        expect(accepted).to_contain_text('Required by SEC-004')
        expect(rejected).to_have_count(1)
        expect(rejected).to_contain_text('Out of scope: this belongs to the payments change.')
        shoot(page, 'notifications-author.png')
        accepted.get_by_role('button', name=re.compile('^Mark')).click()
        expect(bell(page)).to_have_attribute('aria-label', 'Notifications, 4 unread')
        rejected.get_by_role('link', name=re.compile('^Open')).click()
        expect(page.get_by_role('heading', name='Review obligations', exact=True)).to_be_visible()
        check('The Author\'s bell counts the three decisions and the two publish notices; each decision notice names the obligation, the reason and (for an acceptance) the criticality, and the speculated one is worded as "Your speculated obligation ...".')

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
        expect(bell(page)).to_have_attribute('aria-label', 'Notifications, 4 unread')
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
        expect(page.get_by_text('1 kept idea has not been submitted or dismissed. Freezing does not wait for it; the set records that 1 was never triaged.')).to_be_visible()
        page.get_by_label(re.compile('^Reason')).last.fill('All obligations decided for c0ffee1.')
        shoot(page, 'review-freeze.png')
        freeze.click()
        page.wait_for_url(re.compile(r'#/frozen-sets/[0-9a-f-]{36}$'), timeout=15000)
        expect(page.get_by_role('heading', name='Frozen obligation set', exact=True)).to_be_visible()
        expect(page.get_by_text('Digest verified', exact=True)).to_be_visible()
        expect(page.get_by_role('table', name='Frozen obligations')).to_contain_text('Accepted')
        expect(page.get_by_role('table', name='Frozen obligations')).to_contain_text('HIGH')
        table = page.get_by_role('table', name='Frozen obligations')
        expect(table.get_by_text('Speculated', exact=True)).to_have_count(1)
        expect(table.get_by_text('No evidence', exact=True)).to_have_count(1)
        expect(page.get_by_text('1 kept idea was never submitted or dismissed before this set was frozen. It is not in it.')).to_be_visible()
        expect(page.get_by_text(LEFT_IDEA)).to_have_count(0)               # an idea nobody triaged is counted, never listed as an obligation
        snapshot = page.get_by_role('region', name='Obligation quality, as it stood when frozen', exact=True)
        expect(snapshot).to_contain_text('3 of 3 obligations from the agents have strong evidence, 0 weak. 1 made from an idea has no evidence.')
        expect(snapshot.get_by_role('button', name='Hide the explanation')).to_have_attribute('aria-expanded', 'true')
        expect(table.get_by_text('Evidence: strong', exact=True)).to_have_count(3)
        with page.expect_download() as info:
            page.get_by_role('link', name='Download JSON').click()
        downloaded = json.loads(Path(info.value.path()).read_text())
        assert downloaded['digest'] == 'sha256:' + hashlib.sha256(canonical(downloaded['body']).encode()).hexdigest(), 'the download matches its digest'
        assert sorted((o['title'], o['decision']) for o in downloaded['body']['obligations']) == sorted(
            [(FIRST, 'ACCEPTED'), (SECOND, 'REJECTED'), (THIRD, 'ACCEPTED'), (SUBMITTED_IDEA, 'ACCEPTED')]), downloaded['body']['obligations']
        assert downloaded['body']['kind'] == 'qivvera.frozen-obligation-set/v2', downloaded['body']['kind']
        assert downloaded['body']['speculation'] == {'untriaged': 1}, downloaded['body']['speculation']
        marked = {o['title']: o['speculation'] for o in downloaded['body']['obligations']}
        assert marked[FIRST] is None and marked[SECOND] is None and marked[THIRD] is None, marked
        assert marked[SUBMITTED_IDEA]['note'] == IDEA_NOTE and marked[SUBMITTED_IDEA]['submittedBy'] == 'author@example.test', marked[SUBMITTED_IDEA]
        assert marked[SUBMITTED_IDEA]['criticReason'].startswith('Plausible here'), marked[SUBMITTED_IDEA]
        assert not any(DISMISSED_IDEA in json.dumps(o) or LEFT_IDEA in json.dumps(o) for o in downloaded['body']['obligations']), 'only the submitted idea became an obligation'
        quality_body = downloaded['body']['quality']
        assert quality_body['rule'] == 'strength/v1' and quality_body['speculation']['untriaged'] == 1, quality_body
        strengths = {o['title']: o['strength'] for o in downloaded['body']['obligations']}
        assert strengths == {FIRST: 'STRONG', SECOND: 'STRONG', THIRD: 'STRONG', SUBMITTED_IDEA: 'NONE'}, strengths
        shoot(page, 'frozen-set.png')
        check('Freezing needs a reason, opens the frozen set with its verified digest, and the downloaded JSON matches that digest.')
        check('The frozen page shows the card "as it stood when frozen" with each obligation\'s strength, and the digest-checked download carries the card (rule strength/v1) and a strength per obligation, NONE for the speculated one.')
        check('The frozen set marks the speculated obligation "Speculated" and "No evidence", says one kept idea was never triaged and is not in it, and its download (digest-checked) is body v2 carrying the Critic\'s words and the Author\'s note for that obligation and nothing for the others.')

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
