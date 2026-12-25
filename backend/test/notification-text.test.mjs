/**
 * The words of the review notifications (spec/obligation-workflow/SPEC-review-notifications.md, section 3). Pure text: no
 * database. The limits matter because the table refuses a message over 500 characters, and a model-written title or an
 * authority's reason can be any length and contain anything.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MESSAGE_LIMIT, clip, decisionMessage, submitMessage, speculationReadyMessage, submitAllMessage, verificationReadyMessage, verificationFailedMessage, verificationStoppedMessage }
  from '../server/evaluation/notification-text.mjs';

const count = text => Array.from(text).length;
const base = { title: 'Self-approval refused', origin: 'GENERATED', pull: 42, criticality: 'HIGH', reason: 'Covers admins too; checked against VP-1.', actor: 'authority@example.test' };

test('notification text / clip collapses whitespace, cuts by characters and marks the cut', () => {
  assert.equal(clip('  a \n\t b   c  ', 50), 'a b c');
  assert.equal(clip('abcdef', 6), 'abcdef');
  assert.equal(clip('abcdefg', 6), 'abcde…');
  assert.equal(count(clip('x'.repeat(1000), 120)), 120);
  assert.equal(clip('', 10), '');
  assert.equal(clip(undefined, 10), '');
});

test('notification text / a cut never lands inside a surrogate pair', () => {
  const emoji = '😀'.repeat(300);
  const cut = clip(emoji, 120);
  assert.equal(count(cut), 120);
  assert.ok(cut.endsWith('…'));
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(cut), 'no lone surrogate');
});

test('notification text / accept names the obligation, the pull request, the criticality and the reason', () => {
  assert.equal(decisionMessage({ ...base, action: 'ACCEPT' }),
    'Accepted: "Self-approval refused" for pull request #42. Criticality: HIGH. Reason: Covers admins too; checked against VP-1.');
});

test('notification text / reject carries the reason and no criticality', () => {
  assert.equal(decisionMessage({ ...base, action: 'REJECT', reason: 'Out of scope for this change.' }),
    'Rejected: "Self-approval refused" for pull request #42. Reason: Out of scope for this change.');
});

test('notification text / a speculated obligation is called that, so the Author remembers sending an idea with no evidence', () => {
  assert.equal(decisionMessage({ ...base, action: 'ACCEPT', origin: 'SPECULATED' }),
    'Your speculated obligation "Self-approval refused" was accepted for pull request #42. Criticality: HIGH. Reason: Covers admins too; checked against VP-1.');
  assert.equal(decisionMessage({ ...base, action: 'REJECT', origin: 'SPECULATED', reason: 'No source supports this.' }),
    'Your speculated obligation "Self-approval refused" was rejected for pull request #42. Reason: No source supports this.');
});

test('notification text / withdraw tells the authority who took it back and that nothing is waiting any more', () => {
  assert.equal(decisionMessage({ ...base, action: 'WITHDRAW', actor: 'author@example.test' }),
    'Withdrawn: "Self-approval refused" for pull request #42 was taken back from review by author@example.test and is no longer waiting for you.');
  assert.equal(decisionMessage({ ...base, action: 'WITHDRAW', origin: 'SPECULATED', actor: 'author@example.test' }),
    'Withdrawn: the speculated obligation "Self-approval refused" for pull request #42 was taken back from review by author@example.test and is no longer waiting for you.');
});

test('notification text / the title is cut at 120 characters and the reason at 200', () => {
  const text = decisionMessage({ ...base, action: 'REJECT', title: 'T'.repeat(500), reason: 'R'.repeat(900) });
  assert.ok(text.includes(`"${'T'.repeat(119)}…"`));
  assert.ok(text.endsWith(`Reason: ${'R'.repeat(199)}…`));
});

test('notification text / no input can push a message past the 500 characters the table allows', () => {
  for (const action of ['ACCEPT', 'REJECT', 'WITHDRAW'])
    for (const origin of ['GENERATED', 'MANUAL', 'SPECULATED']) {
      const text = decisionMessage({ action, origin, title: 'T'.repeat(5000), reason: 'R'.repeat(5000), actor: 'a'.repeat(320) + '@example.test', pull: 999999999, criticality: 'CRITICAL' });
      assert.ok(count(text) <= MESSAGE_LIMIT, `${action}/${origin}: ${count(text)}`);
    }
});

test('notification text / newlines, quotes and markup in a model title or a reason stay plain text on one line', () => {
  const text = decisionMessage({ ...base, action: 'REJECT', title: 'Line one\nLine "two" <b>bold</b>', reason: 'Because\r\n\r\nof <script>alert(1)</script>' });
  assert.ok(!/[\r\n]/.test(text));
  assert.ok(text.includes('Line one Line "two" <b>bold</b>'), 'kept as text; the page shows it as text and never as markup');
  assert.ok(text.includes('Because of <script>alert(1)</script>'));
});

test('notification text / the submit notice is exactly today\'s for evidence-backed and hand-made obligations', () => {
  assert.equal(submitMessage({ title: 'Self-approval refused', origin: 'GENERATED', actor: 'author@example.test' }), '"Self-approval refused" is waiting for your review.');
  assert.equal(submitMessage({ title: 'Audit every approval', origin: 'MANUAL', actor: 'author@example.test' }), '"Audit every approval" is waiting for your review.');
});

test('notification text / the submit notice for a speculated obligation says so and who submitted it', () => {
  assert.equal(submitMessage({ title: 'Rate limit', origin: 'SPECULATED', actor: 'author@example.test' }),
    '"Rate limit" is waiting for your review. It was speculated by an agent with no evidence, and submitted by author@example.test.');
  assert.ok(count(submitMessage({ title: 'T'.repeat(300), origin: 'SPECULATED', actor: 'a'.repeat(320) })) <= MESSAGE_LIMIT);
});

test('notification text / an unknown action is a programming error, not a silent empty notice', () => {
  assert.throws(() => decisionMessage({ ...base, action: 'REQUEST_CLARIFICATION' }), /NOTIFICATION_ACTION_UNKNOWN/);
});

test('notification text / the speculation notice counts the ideas kept, in the singular or the plural, and says they are not yet with the Policy Authority', () => {
  assert.equal(speculationReadyMessage({ count: 1, pull: 6 }),
    '1 speculated obligation the Critic kept for pull request #6 is waiting for your decision. It is not with the Policy Authority until you submit it.');
  assert.equal(speculationReadyMessage({ count: 2, pull: 6 }),
    '2 speculated obligations the Critic kept for pull request #6 are waiting for your decision. They are not with the Policy Authority until you submit them.');
  assert.equal(speculationReadyMessage({ count: 10, pull: 123456 }).startsWith('10 speculated obligations the Critic kept for pull request #123456 are'), true);
  assert.ok(count(speculationReadyMessage({ count: 10, pull: 123456 })) <= MESSAGE_LIMIT);
  for (const bad of [0, -1, 1.5, NaN, '2', undefined]) assert.throws(() => speculationReadyMessage({ count: bad, pull: 6 }), /at least one/, String(bad));
});

test('notification text / the send-all notice counts what arrived together, says where it came from and who sent it, in the singular or the plural', () => {
  assert.equal(submitAllMessage({ count: 1, origins: { GENERATED: 1 }, pull: 6, actor: 'author@example.test' }),
    '1 obligation is waiting for your review for pull request #6, sent by author@example.test. It came from the agents.');
  assert.equal(submitAllMessage({ count: 5, origins: { GENERATED: 3, MANUAL: 1, SPECULATED: 1 }, pull: 6, actor: 'author@example.test' }),
    '5 obligations are waiting for your review for pull request #6, sent together by author@example.test. 3 came from the agents, 1 was written by hand and 1 was speculated with no evidence.');
  assert.equal(submitAllMessage({ count: 2, origins: { MANUAL: 2 }, pull: 6, actor: 'a@b.test' }),
    '2 obligations are waiting for your review for pull request #6, sent together by a@b.test. Both were written by hand.');
  assert.equal(submitAllMessage({ count: 2, pull: 6, actor: 'a@b.test' }), '2 obligations are waiting for your review for pull request #6, sent together by a@b.test.',
    'no origins given: the sentence about them is simply left out');
});

test('notification text / the send-all notice stays plain text within the limit, and a count of none is a programming error', () => {
  const long = submitAllMessage({ count: 500, origins: { GENERATED: 250, MANUAL: 200, SPECULATED: 50 }, pull: 123456, actor: `${'x'.repeat(400)}@example.test\n<b>bold</b>` });
  assert.ok(count(long) <= MESSAGE_LIMIT);
  assert.ok(!/\n/.test(long));
  for (const bad of [0, -1, 1.5, NaN, '2', undefined]) assert.throws(() => submitAllMessage({ count: bad, pull: 6, actor: 'a@b.test' }), /at least one/, String(bad));
});

test('notification text / a verification round that is ready counts its links and suggestions, in the singular and the plural', () => {
  const ready = over => verificationReadyMessage({ round: 1, pull: 7, links: 0, suggestions: 0, model: 'anthropic/claude-sonnet-4.5', ...over });
  assert.equal(ready({ links: 1 }), 'Verification round 1 for pull request #7 is ready. 1 proposed policy link is waiting for you to confirm.');
  assert.equal(ready({ links: 3 }), 'Verification round 1 for pull request #7 is ready. 3 proposed policy links are waiting for you to confirm.');
  assert.equal(ready({ suggestions: 1 }), 'Verification round 1 for pull request #7 is ready. 1 obligation has no matching policy; a policy is suggested for it.');
  assert.equal(ready({ links: 2, suggestions: 2, round: 3 }), 'Verification round 3 for pull request #7 is ready. 2 proposed policy links are waiting for you to confirm. '
    + '2 obligations have no matching policy; a policy is suggested for each.');
});

test('notification text / a ready round with nothing proposed says so: every link thrown away, or no model at all', () => {
  assert.equal(verificationReadyMessage({ round: 2, pull: 7, links: 0, suggestions: 0, model: 'anthropic/claude-sonnet-4.5' }),
    'Verification round 2 for pull request #7 is ready. No policy links were proposed: link the obligations by hand, then submit the round.');
  assert.equal(verificationReadyMessage({ round: 1, pull: 7, links: 0, suggestions: 0, model: null }),
    'Verification round 1 for pull request #7 is ready. Nothing was sent to a model: link the obligations to policies by hand, then submit the round.');
});

test('notification text / a ready round says how many links were confirmed in an earlier round, with a model and without', () => {
  const ready = over => verificationReadyMessage({ round: 2, pull: 7, links: 3, suggestions: 0, model: 'anthropic/claude-sonnet-4.5', ...over });
  assert.equal(ready({ unchanged: 1 }), 'Verification round 2 for pull request #7 is ready. 3 proposed policy links are waiting for you to confirm. '
    + '1 of them was confirmed in an earlier round.');
  assert.equal(ready({ unchanged: 2, suggestions: 1 }), 'Verification round 2 for pull request #7 is ready. 3 proposed policy links are waiting for you to confirm. '
    + '2 of them were confirmed in an earlier round. 1 obligation has no matching policy; a policy is suggested for it.');
  assert.equal(ready({ links: 1, unchanged: 1, model: null }), 'Verification round 2 for pull request #7 is ready. Nothing was sent to a model. '
    + '1 link confirmed in an earlier round is listed again for you to confirm; link anything else by hand, then submit the round.');
  assert.ok(Array.from(ready({ round: 10000, pull: 2147483647, links: 10000, unchanged: 10000, suggestions: 500 })).length <= MESSAGE_LIMIT);
});

test('notification text / a failed round gives its reason on one line, within the 500 characters the table allows', () => {
  assert.equal(verificationFailedMessage({ round: 1, pull: 7, reason: 'A policy file could not be read.' }),
    'Verification round 1 for pull request #7 failed. A policy file could not be read.');
  const long = verificationFailedMessage({ round: 10000, pull: 2147483647, reason: `policies/${'x'.repeat(2000)}.yaml\nnot <b>valid</b>` });
  assert.ok(Array.from(long).length <= MESSAGE_LIMIT);
  assert.equal(long.includes('\n'), false);
  assert.ok(long.endsWith('…'));
  assert.ok(Array.from(verificationReadyMessage({ round: 10000, pull: 2147483647, links: 2500, suggestions: 500, model: 'm' })).length <= MESSAGE_LIMIT);
});

test('notification text / a stopped verification round counts the obligations without a policy, and says what follows', () => {
  assert.equal(verificationStoppedMessage({ round: 2, pull: 7, missing: 1, total: 3 }),
    'Verification round 2 for pull request #7 stopped: 1 of 3 accepted obligations has no policy. When a policy owner has added what is missing, an Author uses Check again.');
  assert.match(verificationStoppedMessage({ round: 1, pull: 6, missing: 2, total: 2 }), /2 of 2 accepted obligations have no policy\./);
  assert.match(verificationStoppedMessage({ round: 1, pull: 6, missing: 1, total: 1 }), /1 of 1 accepted obligation has no policy\./);
});
