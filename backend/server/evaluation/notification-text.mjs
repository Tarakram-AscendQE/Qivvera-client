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

const ORIGIN_WORDS = [['GENERATED', () => 'came from the agents'], ['MANUAL', n => `${n === 1 ? 'was' : 'were'} written by hand`],
    ['SPECULATED', n => `${n === 1 ? 'was' : 'were'} speculated with no evidence`]];

/**
 * What a Policy Authority is told when an Author sends several obligations for review in one go: one notice for the whole
 * batch, not one per obligation. `count` is a whole number of at least one (with none sent there is no notice at all, so
 * zero is a programming error). `origins` is optional: how many of them came from the agents, were written by hand or
 * were speculated, so the Authority knows what kind of obligations are waiting. Counts only, never a title or a quote.
 */
export function submitAllMessage({ count, origins, pull, actor }) {
    if (!Number.isInteger(count) || count < 1) throw new RangeError('A send-all notice needs at least one obligation.');
    const head = `${count} ${count === 1 ? 'obligation is' : 'obligations are'} waiting for your review for pull request #${pull}, sent ${count === 1 ? '' : 'together '}by ${clip(actor, PERSON_LIMIT)}.`;
    const parts = ORIGIN_WORDS.filter(([key]) => Number.isInteger(origins?.[key]) && origins[key] > 0).map(([key, words]) => [origins[key], words]);
    let about = '';
    if (parts.length === 1 && parts[0][0] === count) about = ` ${count === 1 ? 'It' : count === 2 ? 'Both' : `All ${count}`} ${parts[0][1](count)}.`;
    else if (parts.length) {
        const said = parts.map(([n, words]) => `${n} ${words(n)}`);
        about = ` ${said.length === 1 ? said[0] : `${said.slice(0, -1).join(', ')} and ${said.at(-1)}`}.`;
    }
    return clip(`${head}${about}`, MESSAGE_LIMIT);
}

/**
 * What the Author who started a verification round is told when its links are saved and wait for them (the
 * VERIFICATION_LINKS_READY notice). Counts only, never obligation or policy text. `model` is null when the Author started
 * the round without AI: then nothing was proposed and the notice says to link by hand.
 */
export function verificationReadyMessage({ round, pull, links, suggestions, model, unchanged = 0 }) {
    const lead = `Verification round ${round} for pull request #${pull} is ready.`;
    if (model === null) {
        if (!unchanged) return `${lead} Nothing was sent to a model: link the obligations to policies by hand, then submit the round.`;
        return `${lead} Nothing was sent to a model. ${unchanged} link${unchanged === 1 ? '' : 's'} confirmed in an earlier round ${unchanged === 1 ? 'is' : 'are'} `
            + 'listed again for you to confirm; link anything else by hand, then submit the round.';
    }
    const parts = [];
    if (links) parts.push(`${links} proposed policy link${links === 1 ? ' is' : 's are'} waiting for you to confirm.`);
    if (unchanged) parts.push(`${unchanged} of them ${unchanged === 1 ? 'was' : 'were'} confirmed in an earlier round.`);
    if (suggestions) parts.push(suggestions === 1 ? '1 obligation has no matching policy; a policy is suggested for it.'
        : `${suggestions} obligations have no matching policy; a policy is suggested for each.`);
    if (!parts.length) parts.push('No policy links were proposed: link the obligations by hand, then submit the round.');
    return clip(`${lead} ${parts.join(' ')}`, MESSAGE_LIMIT);
}

/**
 * What the Author who started a verification round is told when it failed after their start had answered (the
 * VERIFICATION_FAILED notice, the user's decision 3a). `reason` is the round's failure sentence, which may name policy files.
 */
export function verificationFailedMessage({ round, pull, reason }) {
    return clip(`Verification round ${round} for pull request #${pull} failed. ${clip(reason, 400)}`, MESSAGE_LIMIT);
}

/**
 * What every Author and Policy Authority on the application is told when a submitted verification round stopped (the
 * VERIFICATION_STOPPED notice): an accepted obligation rests on no policy. Counts only, never obligation or policy text.
 */
export function verificationStoppedMessage({ round, pull, missing, total }) {
    const count = `${missing} of ${total} accepted obligation${total === 1 ? '' : 's'} ${missing === 1 ? 'has' : 'have'} no policy.`;
    return clip(`Verification round ${round} for pull request #${pull} stopped: ${count} When a policy owner has added what is missing, an Author uses Check again.`, MESSAGE_LIMIT);
}

/** The notices of a coverage check (spec/verification-workflow/SPEC-test-coverage.md). Counts only, never obligation or test text. */
export function coverageReadyMessage({ pull, trial, total, covered, update, missing, conflicts = 0 }) {
    const lead = `${trial ? 'Trial test' : 'Test'} coverage for pull request #${pull} is ready.`;
    return clip(`${lead} Test scripts for ${total} obligation${total === 1 ? '' : 's'}: ${covered} covered, ${update} need an update, ${missing} missing, `
        + `${total - covered - update - missing} not confirmed or not checked.${conflicts ? ` ${disagreeing(conflicts)}` : ''}`, MESSAGE_LIMIT);
}
const disagreeing = n => `${n} test${n === 1 ? ' disagrees with its obligation and waits' : 's disagree with their obligations and wait'} for an Author's answer.`;
/** A question waits for the Authors (D30). Counts only: the texts are on the page. */
export function conflictFoundMessage({ pull, conflicts }) {
    return clip(`Pull request #${pull}: ${disagreeing(conflicts)}`, MESSAGE_LIMIT);
}
export function coverageFailedMessage({ pull, reason }) {
    return clip(`Test coverage for pull request #${pull} failed. ${clip(reason, 400)}`, MESSAGE_LIMIT);
}

/** The notices of a verification plan (spec/verification-workflow/SPEC-verification-plan.md). Counts and a fixed reason only. */
export function planReadyMessage({ pull, trial, run, update, write, gap, undecided, questions = 0 }) {
    return clip(`${trial ? 'Trial verification' : 'Verification'} plan for pull request #${pull} is ready to read: ${run} to run, ${update} to update, ${write} to write, `
        + `${gap} gap${gap === 1 ? '' : 's'}, ${undecided} undecided.${questions ? ` ${disagreeing(questions)}` : ''}`, MESSAGE_LIMIT);
}
export function planStaleMessage({ pull, reason }) {
    return clip(`The verification plan for pull request #${pull} is out of date. ${reason}`, MESSAGE_LIMIT);
}

/** The notice of a verification run that ended (spec/verification-workflow/SPEC-test-execution.md). Counts and a fixed reason; never a verdict. */
export function runEndedMessage({ pull, number, trial, tests, passed, failed, problem }) {
    const lead = `${trial ? 'Trial test' : 'Test'} run ${number} for pull request #${pull} ended`;
    if (problem) return clip(`${lead} without usable results. ${clip(problem, 400)}`, MESSAGE_LIMIT);
    const other = tests - passed - failed;
    return clip(`${lead}. Of ${tests} planned test${tests === 1 ? '' : 's'}: ${passed} passed, ${failed} failed at ${failed === 1 ? 'its' : 'their'} check, ${other} did neither.`, MESSAGE_LIMIT);
}

const RESULT_WORDS = { READY: 'READY', NOT_READY: 'NOT READY', INDETERMINATE: 'INDETERMINATE' };
/** For the people who act on a result. Counts only, never obligation or policy text. */
export function resultReadyMessage({ pull, number, disposition, headline }) {
    return clip(`Result ${number} for pull request #${pull}: ${RESULT_WORDS[disposition]}. ${headline}`, MESSAGE_LIMIT);
}
