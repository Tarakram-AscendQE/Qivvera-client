/**
 * Telling a pull request on GitHub its verification result (spec/verification-workflow/SPEC-disposition.md): the commit status
 * "Qivvera verification" on the exact commit, and one comment of its own kept up to date. PR assurance's "Qivvera" status and
 * comment are separate and are not touched.
 *
 * - Nothing is written unless the operator set QIVVERA_VERIFICATION_GITHUB_WRITE=true. It uses the token of the application's development repository.
 * - Success only for READY, and never for a result that is already out of date.
 * - Only the request that ended the run writes, once. A refusal is returned as a notice and logged; the result stays as it is.
 * - The comment names obligations. It holds no test output, policy text or people.
 */
import { InputError } from '../errors.mjs';
import { githubRequester, repositoryName } from '../pr-assurance/github.mjs';

export const STATUS_CONTEXT = 'Qivvera verification';
export const MARKER = '<!-- qivvera-verification -->';
const MOST_LISTED = 20;
const WORDS = { READY: 'READY', NOT_READY: 'NOT READY', INDETERMINATE: 'INDETERMINATE' };
const IN_THE_WAY = { VIOLATED: 'Broken', INSUFFICIENT: 'Not fully tested', NOT_ASSESSED: 'Could not be checked' };
const RULE = '_READY means that every accepted obligation has approved tests that check all of it, and they passed at this commit. It is not a release approval._';

/** Text from people or a model, on one line in a code span: GitHub then notifies nobody, links nothing and formats nothing. */
const quoted = text => `\`${String(text).replace(/\s+/g, ' ').replaceAll('`', "'").trim().slice(0, 200)}\``;

/** The status and the comment for a result as people read it (verification-results.mjs), or for a run that gave none (null). */
export function tellingOf(result, link) {
    const body = result?.body;
    const say = (state, description, lines) => ({ status: { state, description: description.slice(0, 140), ...(link ? { targetUrl: link } : {}) }, comment: [MARKER, ...lines, '', RULE].join('\n') });
    const open = link ? ` · [Open it in Qivvera](${link})` : '';
    if (!body) return say('error', 'The last run gave no usable result. Run the tests again.', ['### ⚠️ Qivvera verification: no result', '', `The last run gave no usable result. Run the tests again.${open}`]);
    const word = WORDS[body.disposition], about = `Commit \`${body.pins.headSha.slice(0, 7)}\` · result ${result.number}${open}`;
    const failed = body.items.filter(i => i.state !== 'SUPPORTED'), listed = failed.slice(0, MOST_LISTED).map(i => `- ${IN_THE_WAY[i.state]}: ${quoted(i.title)}`);
    if (failed.length > MOST_LISTED) listed.push(`- and ${failed.length - MOST_LISTED} more`);
    const list = listed.length ? ['', '**In the way**', '', ...listed] : [];
    if (result.staleReason) return say(body.disposition === 'NOT_READY' ? 'failure' : 'error', `Out of date: this was ${word}. ${result.staleReason}`,
        ['### ⚠️ Qivvera verification: out of date', '', `This result was ${word}. ${result.staleReason}`, '', about, ...list]);
    return say(body.disposition === 'READY' ? 'success' : 'failure', `${word}. ${body.headline}`, [`### ${body.disposition === 'READY' ? '✅' : '❌'} Qivvera verification: ${word}`, '', body.headline, '', about, ...list]);
}

export function createPullTeller({ enabled, publicOrigin, db, sealer, fetchFn, timeoutMs, plans, resultFor }) {
    async function write({ token, repository, sha, pull, status, comment }) {
        const call = githubRequester({ token, fetchFn, timeoutMs }), { path } = repositoryName(repository);
        const permission = `Commit statuses: read and write on ${repository}`, comments = `Pull requests: read and write on ${repository}`;
        await call('POST', `${path}/statuses/${sha}`, { permission, body: { state: status.state, context: STATUS_CONTEXT, description: status.description, ...(status.targetUrl ? { target_url: status.targetUrl } : {}) } });
        const login = (await call('GET', '/user', { permission: comments }))?.login;
        const found = await call('GET', `${path}/issues/${pull}/comments?per_page=100`, { permission: comments });
        const own = (Array.isArray(found) ? found : []).find(c => typeof login === 'string' && c?.user?.login === login && typeof c.body === 'string' && c.body.startsWith(MARKER) && Number.isSafeInteger(c.id));
        await (own ? call('PATCH', `${path}/issues/comments/${own.id}`, { permission: comments, body: { body: comment } }) : call('POST', `${path}/issues/${pull}/comments`, { permission: comments, body: { body: comment } }));
    }

    /** For the run that this request just ended: `resultId` is its result, or null when none could be made. Returns a notice when GitHub refused. */
    return async function tell({ setId, resultId }) {
        if (!enabled) return null;
        try {
            const { set, repository, result } = await db.transaction(async c => {
                const frozen = await plans.frozenSet(c, setId);
                return { set: frozen, repository: (await plans.repositories(c, frozen.application_id)).development, result: resultId && await resultFor(c, resultId) };
            }, true);
            const token = sealer.open(repository.sealed, set.application_id, repository.kind);
            await write({ token, repository: repository.config.repository, sha: set.head_sha, pull: Number(set.pull_number), ...tellingOf(result, publicOrigin ? `${publicOrigin}/#/frozen-sets/${setId}` : null) });
            return null;
        } catch (error) {
            if (!(error instanceof InputError)) throw error;
            console.warn(`VERIFICATION_GITHUB_WRITE_FAILED set=${setId} ${error.code}: ${error.message}`);
            return `The result is stored, but Qivvera could not update the pull request on GitHub: ${error.message}`;
        }
    };
}
