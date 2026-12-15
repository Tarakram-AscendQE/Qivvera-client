/**
 * The words of the review notifications (spec/obligation-workflow/SPEC-review-notifications.md, section 3). Pure text,
 * no database, so the length and wording rules are tested without one.
 *
 * A notification message is plain text of at most 500 characters (the table refuses more). Titles come from a model or
 * a person, and reasons and addresses from people, so every piece is flattened to one line and cut by characters with a
 * visible mark, never in the middle of a surrogate pair. The page shows the text as text, never as markup.
 */
export const MESSAGE_LIMIT = 500;
const TITLE_LIMIT = 120, REASON_LIMIT = 200, PERSON_LIMIT = 80;

/** One line, no run of spaces, at most `max` characters; a cut ends in "…". Counts characters (code points), as the database does. */
export function clip(value, max) {
    const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
    const characters = Array.from(flat);
    return characters.length <= max ? flat : `${characters.slice(0, max - 1).join('')}…`;
}

/**
 * What a Policy Authority's decision, or an Author's withdrawal, says to the person it is for.
 * `action`: ACCEPT, REJECT or WITHDRAW. Anything else is a programming error, not an empty notice.
 */
export function decisionMessage({ action, title, origin, pull, criticality, reason, actor }) {
    const name = clip(title, TITLE_LIMIT), speculated = origin === 'SPECULATED';
    const why = clip(reason, REASON_LIMIT);
    let text;
    if (action === 'ACCEPT' || action === 'REJECT') {
        const verb = action === 'ACCEPT' ? 'accepted' : 'rejected';
        const lead = speculated ? `Your speculated obligation "${name}" was ${verb} for pull request #${pull}.` : `${action === 'ACCEPT' ? 'Accepted' : 'Rejected'}: "${name}" for pull request #${pull}.`;
        text = `${lead}${action === 'ACCEPT' && criticality ? ` Criticality: ${clip(criticality, 20)}.` : ''}${why ? ` Reason: ${why}` : ''}`;
    } else if (action === 'WITHDRAW') {
        text = `Withdrawn: ${speculated ? 'the speculated obligation ' : ''}"${name}" for pull request #${pull} was taken back from review by ${clip(actor, PERSON_LIMIT)} and is no longer waiting for you.`;
    } else {
        throw new Error('NOTIFICATION_ACTION_UNKNOWN');
    }
    return clip(text, MESSAGE_LIMIT);
}

/**
 * What a Policy Authority is told when an obligation is submitted for review. For an evidence-backed or hand-made one
 * this is exactly the sentence the review has always sent; a speculated one says that nothing supports it.
 */
export function submitMessage({ title, origin, actor }) {
    if (origin !== 'SPECULATED') return `"${title}" is waiting for your review.`;
    return clip(`"${clip(title, TITLE_LIMIT)}" is waiting for your review. It was speculated by an agent with no evidence, and submitted by ${clip(actor, PERSON_LIMIT)}.`, MESSAGE_LIMIT);
}

/**
 * What the person who asked for an evaluation is told when the Critic kept speculated ideas (obligations the agents raised with no
 * evidence behind them). They are not with the Policy Authority until that person submits them, and the notice says so. `count` is
 * a whole number of at least one: with none kept there is no notice at all, so zero is a programming error, not an empty sentence.
 */
export function speculationReadyMessage({ count, pull }) {
    if (!Number.isInteger(count) || count < 1) throw new RangeError('A speculation notice needs at least one kept idea.');
    return count === 1
        ? `1 speculated obligation the Critic kept for pull request #${pull} is waiting for your decision. It is not with the Policy Authority until you submit it.`
        : `${count} speculated obligations the Critic kept for pull request #${pull} are waiting for your decision. They are not with the Policy Authority until you submit them.`;
}
