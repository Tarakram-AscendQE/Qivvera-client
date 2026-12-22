/**
 * PR evaluation (spec/obligation-workflow, module pr-evaluation): the open pull requests of an application's
 * development repository, and evaluations pinned to one exact head commit.
 *
 * Rules kept here:
 * - Checks run in a fixed order: change or application (404) → role (403) → archived (409) → input → rate limit →
 *   decrypt → GitHub. Nobody without access causes a GitHub call. Each write repeats the access check.
 * - Evaluate reads the pull request live: it must be open, in the registered development repository, and still at
 *   the head the person saw (409 PR_HEAD_CHANGED otherwise). That SHA is then fixed for the evaluation's whole life
 *   (a database trigger refuses any change to it).
 * - The AI-processing consent (AGENTS, the application's OpenRouter model) is recorded with the evaluation.
 * - Generations: a change at one commit can hold several unfinished evaluations. One is active (the Author edits and sends it); the
 *   others were set aside. Evaluating again adds a generation while the active one is still unsent; one run at a time, and
 *   none once the active one was sent for review. A newer head supersedes every unfinished evaluation of an older head.
 * - At most once per request key: a repeated request returns the evaluation it created.
 */
import { randomUUID } from 'node:crypto';
import { InputError, fields, identifier, actorEmail } from '../workflow-input.mjs';
import { changeArchiveStates, refuseArchivedChange } from '../change-archive.mjs';
import { githubRequester, repositoryName } from '../pr-assurance/github.mjs';

export const FINAL = Object.freeze(['FROZEN', 'CANCELLED', 'SUPERSEDED']);
/** Not final, but going nowhere by itself: a new Evaluate may replace it, and the page stops polling. */
export const STOPPED = Object.freeze(['FAILED', 'INTERRUPTED']);
/** The agents are working on it: at most one such evaluation per change. */
const RUNNING = Object.freeze(['QUEUED', 'INDEXING', 'ANALYSING']);
/** Evaluations that were given up on: they do not make their pull request the owner of the change. */
const ABANDONED = Object.freeze(['FAILED', 'INTERRUPTED', 'CANCELLED']);
const SHA = /^[0-9a-f]{40}$/;
const REQUEST_KEY = /^[A-Za-z0-9_-]{8,80}$/;
const fail = (code, message, status = 400) => { throw new InputError(code, message, status); };

export function evaluationView(row) {
    return {
        id: row.id, applicationId: row.application_id, changeId: row.change_id, revisionId: row.revision_id, repository: row.repository,
        pullNumber: Number(row.pull_number), prTitle: row.pr_title, prUrl: row.pr_url, headSha: row.head_sha, baseSha: row.base_sha,
        status: row.status, final: FINAL.includes(row.status), llmModel: row.llm_model, embeddingModel: row.embedding_model,
        tokensUsed: Number(row.tokens_used), failureCode: row.failure_code ?? null, requestedBy: row.requested_by,
        createdAt: row.created_at, updatedAt: row.updated_at, finishedAt: row.finished_at ?? null, supersededBy: row.superseded_by ?? null,
    };
}

/**
 * @param deps { db, sealer, fetchFn, timeoutMs, now, iso, access, canRead, consumeCheck, embeddingModel, keyMissing }
 *   access(c, applicationId, email, role) and canRead(c, applicationId, email) come from the evaluation service.
 */
export function createEvaluationRuns(deps) {
    const { db, sealer, fetchFn, timeoutMs, now, iso, access, canRead, consumeCheck, embeddingModel, keyMissing } = deps;

    async function integration(c, applicationId, kind) {
        const row = (await c.query('SELECT config, secret_ciphertext, key_id FROM application_integrations WHERE application_id = $1 AND kind = $2', [applicationId, kind])).rows[0];
        if (!row) fail(`${kind}_NOT_CONFIGURED`, 'This application is missing an integration that PR evaluation needs. Add it in the application\'s integrations.', 409);
        return { config: JSON.parse(row.config), sealed: { ciphertext: row.secret_ciphertext, keyId: row.key_id } };
    }
    function githubFor(applicationId, dev) {
        if (!sealer) throw keyMissing();
        const token = sealer.open(dev.sealed, applicationId, 'GITHUB_DEVELOPMENT');
        const call = githubRequester({ token, fetchFn, timeoutMs });
        const { path } = repositoryName(dev.config.repository);
        return { call, path, repository: dev.config.repository, repositoryId: dev.config.repositoryId };
    }
    async function nextSeq(c, evaluationId) {
        return Number((await c.query('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM evaluation_events WHERE evaluation_id = $1', [evaluationId])).rows[0].seq);
    }
    async function event(c, evaluationId, kind, message, { step = null, data = null } = {}) {
        // Numbers are taken under the evaluation's row lock, as the agents service does, so writers never collide.
        await c.query('SELECT 1 FROM evaluations WHERE id = $1 FOR UPDATE', [evaluationId]);
        const seq = await nextSeq(c, evaluationId);
        await c.query('INSERT INTO evaluation_events (evaluation_id, seq, step_key, kind, message, data, at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
            [evaluationId, seq, step, kind, message.slice(0, 2000), data ? JSON.stringify(data) : null, iso()]);
        return seq;
    }
    /**
     * A run that stopped showing signs of life (the agents service restarted, or never started it) is marked
     * INTERRUPTED with an event, so its page stops waiting and Evaluate again can replace it. Checked on every read.
     */
    const STALE_MS = 30 * 60 * 1000;
    async function settle(evaluationId, email) {
        await db.transaction(async c => {
            const row = await evaluationRow(c, evaluationId, true);
            await canRead(c, row.application_id, email);
            if (!['QUEUED', 'INDEXING', 'ANALYSING'].includes(row.status)) return;
            const last = Date.parse(row.heartbeat_at ?? row.created_at);
            if (!(now() - last > STALE_MS)) return;
            const at = iso(), code = row.heartbeat_at ? 'HEARTBEAT_LOST' : 'RUN_NOT_STARTED';
            await c.query("UPDATE evaluations SET status = 'INTERRUPTED', failure_code = $1, updated_at = $2 WHERE id = $3", [code, at, row.id]);
            await event(c, row.id, 'INTERRUPTED', code === 'HEARTBEAT_LOST'
                ? 'The agents stopped reporting progress (the service may have restarted). Evaluate again.'
                : 'The agents never started this evaluation. Evaluate again.');
        });
    }
    async function evaluationRow(c, evaluationId, lock = false) {
        const row = (await c.query(`SELECT * FROM evaluations WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [identifier(evaluationId, 'Evaluation')])).rows[0];
        if (!row) fail('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
        return row;
    }

    return {
        event,

        /** Open pull requests with their status for their current head commit, and the application's changes. Any role. */
        async listPulls(applicationId, session) {
            const email = actorEmail(session).trim().toLowerCase(), id = identifier(applicationId, 'Application');
            const { dev, changes, deleted, llmModel, roles } = await db.transaction(async c => {
                const app = await canRead(c, id, email);
                const openrouter = (await c.query("SELECT config FROM application_integrations WHERE application_id = $1 AND kind = 'OPENROUTER'", [id])).rows[0];
                // Deleted changes are not offered, and their evaluations say nothing about a pull request.
                const deleted = [...await changeArchiveStates(c)].filter(([, state]) => state.action === 'CHANGE_ARCHIVED').map(([changeId]) => changeId);
                return { dev: await integration(c, id, 'GITHUB_DEVELOPMENT'), llmModel: openrouter ? JSON.parse(openrouter.config).defaultModel : null, roles: app.roles, deleted,
                    changes: (await c.query('SELECT id, title, created_at FROM changes WHERE application_id = $1 AND NOT (id = ANY($2)) ORDER BY created_at DESC LIMIT 50', [id, deleted])).rows };
            }, true);
            await consumeCheck(email, 'github-read', 120);
            const gh = githubFor(id, dev);
            const raw = await gh.call('GET', `${gh.path}/pulls?state=open&per_page=30&sort=updated&direction=desc`, { permission: `Pull requests: read on ${gh.repository}` });
            if (!Array.isArray(raw)) fail('GITHUB_INVALID_RESPONSE', 'GitHub returned an unreadable list of pull requests.', 502);
            const pulls = raw.filter(p => Number.isSafeInteger(p?.number) && p.number > 0 && p.state === 'open' && p.base?.repo?.id === gh.repositoryId && SHA.test(p.head?.sha ?? '')).map(p => ({
                number: p.number, title: typeof p.title === 'string' ? p.title.slice(0, 256) : `#${p.number}`, author: typeof p.user?.login === 'string' ? p.user.login.slice(0, 100) : 'unknown',
                draft: p.draft === true, headRef: typeof p.head?.ref === 'string' ? p.head.ref.slice(0, 255) : '', headSha: p.head.sha,
                updatedAt: typeof p.updated_at === 'string' ? p.updated_at : null, url: `https://github.com/${gh.repository}/pull/${p.number}`,
            }));
            const evaluations = pulls.length ? (await db.transaction(c => c.query(`SELECT id, change_id, pull_number, head_sha, status, is_active, created_at, llm_model, requested_by,
                EXISTS (SELECT 1 FROM obligation_details d WHERE d.evaluation_id = evaluations.id) AS published FROM evaluations
                WHERE application_id = $1 AND pull_number = ANY($2) AND NOT (change_id = ANY($3)) ORDER BY created_at DESC, id DESC`, [id, pulls.map(p => p.number), deleted]), true)).rows : [];
            for (const pull of pulls) {
                const mine = evaluations.filter(e => Number(e.pull_number) === pull.number);
                const current = mine.filter(e => e.head_sha === pull.headSha);
                // Several generations can be unfinished: the card follows the active one.
                const frozen = current.find(e => e.status === 'FROZEN'), open = current.find(e => e.is_active && !FINAL.includes(e.status)) ?? current.find(e => !FINAL.includes(e.status));
                const earlier = mine.find(e => e.head_sha !== pull.headSha && !['CANCELLED', 'SUPERSEDED'].includes(e.status));
                Object.assign(pull, frozen ? { status: 'OBLIGATIONS_FROZEN', evaluationId: frozen.id }
                    : open && STOPPED.includes(open.status) ? { status: 'EVALUATION_FAILED', evaluationId: open.id }
                    : open && ['AWAITING_REVIEW', 'IN_REVIEW'].includes(open.status) ? { status: 'AWAITING_REVIEW', evaluationId: open.id }
                    : open ? { status: 'IN_PROGRESS', evaluationId: open.id }
                    : earlier ? { status: 'NEW_COMMITS', evaluationId: earlier.id, evaluatedSha: earlier.head_sha }
                    : { status: 'NEEDS_EVALUATION', evaluationId: null });
                // Evaluate again starts from the change the latest evaluation of this pull request was for.
                const latest = mine.find(e => e.status !== 'SUPERSEDED') ?? mine[0];
                if (latest) pull.changeId = latest.change_id;
                // The latest evaluation of this exact commit was given up on (cancelled, failed or interrupted): named so the
                // change page can offer Restart. Whose consent it carries, for which model, and whether it already published
                // requirements decide there whether a restart may reuse the consent without adding a second set.
                const stopped = current[0];
                if (stopped && ABANDONED.includes(stopped.status)) pull.stopped = { evaluationId: stopped.id, status: stopped.status, changeId: stopped.change_id,
                    llmModel: stopped.llm_model, consentedByMe: stopped.requested_by === email, published: stopped.published === true };
            }
            // A frozen pull request names its set (the latest version), so the change page can link straight to it.
            const frozenIds = pulls.filter(p => p.status === 'OBLIGATIONS_FROZEN').map(p => p.evaluationId);
            if (frozenIds.length) {
                const sets = (await db.transaction(c => c.query(`SELECT DISTINCT ON (evaluation_id) evaluation_id, id FROM frozen_obligation_sets
                    WHERE evaluation_id = ANY($1) ORDER BY evaluation_id, version DESC`, [frozenIds]), true)).rows;
                for (const pull of pulls) if (pull.status === 'OBLIGATIONS_FROZEN') pull.frozenSetId = sets.find(r => r.evaluation_id === pull.evaluationId)?.id ?? null;
            }
            return { repository: gh.repository, llmModel, myRoles: roles, pulls, changes: changes.map(c => ({ id: c.id, title: c.title })) };
        },

        /**
         * Evaluate one pull request for one change. `createRevision` is the workflow repository's: a revision whose
         * source is the head SHA is created (or reused) and the evaluation is written on the same transaction.
         */
        async evaluate(changeId, input, session, createRevision) {
            const email = actorEmail(session).trim().toLowerCase(), cid = identifier(changeId, 'Change');
            const change = (await db.transaction(c => c.query('SELECT id, application_id, intent FROM changes WHERE id = $1', [cid]), true)).rows[0];
            if (!change) fail('CHANGE_NOT_FOUND', 'Change not found.', 404);
            const appId = change.application_id;
            const { dev, model } = await db.transaction(async c => {
                await access(c, appId, email, 'AUTHOR', 'evaluate pull requests');
                await refuseArchivedChange(c, cid);
                const openrouter = await integration(c, appId, 'OPENROUTER');
                return { dev: await integration(c, appId, 'GITHUB_DEVELOPMENT'), model: openrouter.config.defaultModel };
            }, true);
            fields(input, ['pullNumber', 'expectedHeadSha', 'aiConfirmed', 'requestKey']);
            if (typeof input.requestKey !== 'string' || !REQUEST_KEY.test(input.requestKey)) fail('INVALID_FIELD', 'requestKey: 8–80 letters, digits, - or _.');
            // A request key answers only the request it was made for: the same key with other inputs is refused.
            const replay = async () => {
                const row = (await db.transaction(c => c.query('SELECT id, change_id, pull_number, head_sha FROM evaluations WHERE requested_by = $1 AND request_key = $2',
                    [email, input.requestKey]), true)).rows[0];
                if (!row) return null;
                if (row.change_id !== cid || Number(row.pull_number) !== input.pullNumber || row.head_sha !== input.expectedHeadSha)
                    fail('REQUEST_KEY_REUSED', 'This request key was already used for a different evaluation. Reload the page and try again.', 409);
                return { evaluationId: row.id, replayed: true };
            };
            const earlier = await replay();
            if (earlier) return earlier;
            if (!Number.isSafeInteger(input.pullNumber) || input.pullNumber < 1 || input.pullNumber > 2147483647) fail('INVALID_FIELD', 'pullNumber: a pull-request number.');
            if (typeof input.expectedHeadSha !== 'string' || !SHA.test(input.expectedHeadSha)) fail('INVALID_FIELD', 'expectedHeadSha: the full 40-character commit the page showed.');
            if (input.aiConfirmed !== true) fail('AI_CONFIRMATION_REQUIRED', `Confirm that this change's sources may be sent to ${model} before evaluating.`);
            await consumeCheck(email, 'github-read', 120);
            const gh = githubFor(appId, dev), n = input.pullNumber;
            const pull = await gh.call('GET', `${gh.path}/pulls/${n}`, { missing: true, permission: `Pull requests: read on ${gh.repository}` });
            if (!pull) fail('PULL_NOT_FOUND', `${gh.repository} has no pull request #${n}.`, 404);
            if (pull.state !== 'open' || pull.merged === true) fail('PULL_NOT_OPEN', `Pull request #${n} is not open.`, 409);
            if (pull.base?.repo?.id !== gh.repositoryId) fail('GITHUB_REPOSITORY_MISMATCH', 'GitHub answered for a different repository.', 502);
            if (!SHA.test(pull.head?.sha ?? '') || !SHA.test(pull.base?.sha ?? '')) fail('PULL_SOURCE_UNAVAILABLE', 'The pull request has no exact head and base commit.', 409);
            if (pull.head.sha !== input.expectedHeadSha)
                fail('PR_HEAD_CHANGED', `Pull request #${n} moved to ${pull.head.sha.slice(0, 7)} after the page loaded. Reload and evaluate the new commit.`, 409);
            const sha = pull.head.sha, evaluationId = randomUUID();
            const title = typeof pull.title === 'string' && pull.title ? pull.title.slice(0, 256) : `#${n}`;

            async function write(c, revisionId) {
                await access(c, appId, email, 'AUTHOR', 'evaluate pull requests');
                // Holds off "Delete change" until this evaluation is written (it then counts as running work).
                await c.query('SELECT id FROM changes WHERE id = $1 FOR UPDATE', [cid]);
                await refuseArchivedChange(c, cid);
                // One pull request per change: a change is one line of commits, so a different pull request's commit is not its
                // next version. The pull request that owns the change is the one of its latest evaluation that was not abandoned
                // (failed, interrupted or cancelled evaluations leave it free). Refused here, in the same transaction as the
                // revision, so a refused start leaves nothing behind. Earlier evaluations are never touched.
                const owner = (await c.query(`SELECT pull_number, head_sha FROM evaluations WHERE change_id = $1 AND status <> ALL($2) ORDER BY created_at DESC, id DESC LIMIT 1`,
                    [cid, ABANDONED])).rows[0];
                if (owner && Number(owner.pull_number) !== n)
                    fail('CHANGE_HAS_OTHER_PULL', `This change already belongs to pull request #${owner.pull_number} (evaluated at ${String(owner.head_sha).slice(0, 7)}). Each pull request gets its own change, `
                        + `with its own requirements, review and freeze. Create a new change for pull request #${n}.`, 409);
                // Requirements can only be saved on the change's latest revision. A commit that already belongs to an older
                // revision cannot get a new one (no duplicate source reference), so refuse now, before any agent runs,
                // instead of letting the evaluation fail when it publishes. Nothing is changed by this refusal.
                const latest = (await c.query('SELECT id, revision_number, source_revision FROM change_revisions WHERE change_id = $1 ORDER BY revision_number DESC LIMIT 1', [cid])).rows[0];
                if (latest && latest.id !== revisionId) {
                    const own = (await c.query('SELECT revision_number FROM change_revisions WHERE id = $1', [revisionId])).rows[0];
                    fail('REVISION_CONFLICT', `Commit ${sha.slice(0, 7)} belongs to revision ${own?.revision_number} of this change, but the change has moved on to revision ${latest.revision_number}`
                        + ` (commit ${String(latest.source_revision).slice(0, 7)}), and requirements can only be saved on the latest revision. Evaluate the newer commit, or evaluate this pull request for a new change.`, 409);
                }
                const at = iso();
                const open = (await c.query(`SELECT * FROM evaluations WHERE change_id = $1 AND status <> ALL($2) ORDER BY created_at, id FOR UPDATE`, [cid, FINAL])).rows;
                const same = open.filter(e => e.head_sha === sha);
                if (same.some(e => RUNNING.includes(e.status)))
                    fail('EVALUATION_IN_PROGRESS', `Pull request #${n} at ${sha.slice(0, 7)} is already being evaluated for this change.`, 409);
                if ((await c.query("SELECT 1 FROM evaluations WHERE change_id = $1 AND head_sha = $2 AND status = 'FROZEN'", [cid, sha])).rows.length)
                    fail('GENERATION_LOCKED', `The obligations for ${sha.slice(0, 7)} are already frozen.`, 409);
                // Once the Author sent anything of the active generation for review, it is the one under review: no other generation yet.
                if (same.some(e => e.is_active && e.status === 'IN_REVIEW'))
                    fail('GENERATION_LOCKED', `The obligations for ${sha.slice(0, 7)} were sent for review, so they cannot be generated again.`, 409);
                // A newer commit replaces every unfinished evaluation of an older one; a failed or interrupted one of this commit is replaced too.
                // What is left (generations awaiting review) stays; the new one becomes the active one only if none of them is.
                const replaced = open.filter(e => e.head_sha !== sha || STOPPED.includes(e.status));
                const active = !same.some(e => e.is_active && !STOPPED.includes(e.status));
                for (const old of replaced) {
                    await c.query("UPDATE evaluations SET status = 'SUPERSEDED', superseded_by = $1, finished_at = $2, updated_at = $2, is_active = FALSE WHERE id = $3", [evaluationId, at, old.id]);
                    await event(c, old.id, 'SUPERSEDED', `Superseded by an evaluation of ${sha.slice(0, 7)}.`);
                }
                const consentId = randomUUID();
                await c.query(`INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at) VALUES ($1, $2, 'AGENTS', 'openrouter', $3, $4, $5)`,
                    [consentId, appId, model, email, at]);
                await c.query(`INSERT INTO evaluations (id, application_id, change_id, revision_id, repository_id, repository, pull_number, pr_title, pr_url, head_sha, base_sha,
                    status, llm_model, embedding_model, ai_consent_id, requested_by, request_key, created_at, updated_at, is_active)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'QUEUED', $12, $13, $14, $15, $16, $17, $17, $18)`,
                    [evaluationId, appId, cid, revisionId, gh.repositoryId, gh.repository, n, title, `https://github.com/${gh.repository}/pull/${n}`, sha, pull.base.sha,
                        model, embeddingModel, consentId, email, input.requestKey, at, active]);
                await event(c, evaluationId, 'QUEUED', `Evaluation queued for pull request #${n} at ${sha.slice(0, 7)}.`);
            }
            try {
                const existing = (await db.transaction(c => c.query('SELECT id FROM change_revisions WHERE change_id = $1 AND source_revision = $2', [cid, sha]), true)).rows[0];
                if (existing) await db.transaction(c => write(c, existing.id));
                else {
                    const head = (await db.transaction(c => c.query('SELECT id FROM change_revisions WHERE change_id = $1 ORDER BY revision_number DESC LIMIT 1', [cid]), true)).rows[0];
                    await createRevision(cid, { expectedRevisionId: head.id, sourceRevision: sha, intent: (change.intent || `Changes in pull request #${n}.`).slice(0, 4000),
                        reason: `Evaluation of pull request #${n} at ${sha.slice(0, 7)}.`, copyObligations: false }, session, { within: (c, revision) => write(c, revision.id) });
                }
            } catch (error) {
                // The same request key sent twice at once: the second answer is the first evaluation.
                if (error?.code === '23505' || error?.status === 409) { const again = await replay(); if (again) return again; }
                // Two different requests for one change at once: the database keeps one open evaluation; the other is told so.
                if (error?.code === '23505' && ['evaluations_one_active_per_change', 'evaluations_one_running_per_change'].includes(error.constraint))
                    fail('EVALUATION_IN_PROGRESS', 'Another evaluation of this change started at the same moment. Reload to see it.', 409);
                throw error;
            }
            return { evaluationId };
        },

        async get(evaluationId, session) {
            const email = actorEmail(session).trim().toLowerCase();
            await settle(evaluationId, email);
            return db.transaction(async c => {
                const row = await evaluationRow(c, evaluationId);
                const { roles } = await canRead(c, row.application_id, email);
                const steps = (await c.query('SELECT step_key, attempt, status, tokens_in, tokens_out, tool_calls, failure_code, started_at, finished_at FROM evaluation_steps WHERE evaluation_id = $1 ORDER BY started_at NULLS LAST, step_key, attempt', [row.id])).rows;
                const change = (await c.query('SELECT title FROM changes WHERE id = $1', [row.change_id])).rows[0];
                const frozenSetId = row.status === 'FROZEN' ? (await c.query('SELECT id FROM frozen_obligation_sets WHERE evaluation_id = $1 ORDER BY version DESC LIMIT 1',
                    [row.id])).rows[0]?.id ?? null : null;
                return { ...evaluationView(row), changeTitle: change?.title ?? '', myRoles: roles, frozenSetId, steps: steps.map(s => ({ stepKey: s.step_key, attempt: Number(s.attempt), status: s.status,
                    tokensIn: Number(s.tokens_in), tokensOut: Number(s.tokens_out), toolCalls: Number(s.tool_calls), failureCode: s.failure_code, startedAt: s.started_at, finishedAt: s.finished_at })) };
            }, true);
        },

        /** The timeline after `after` (exclusive), at most 200 events, with the evaluation's status. Any role. */
        async events(evaluationId, after, session) {
            const email = actorEmail(session).trim().toLowerCase();
            if (!Number.isSafeInteger(after) || after < 0) fail('INVALID_FIELD', 'after: a non-negative event number.');
            await settle(evaluationId, email);
            return db.transaction(async c => {
                const row = await evaluationRow(c, evaluationId);
                await canRead(c, row.application_id, email);
                const events = (await c.query('SELECT seq, step_key, kind, message, data, at FROM evaluation_events WHERE evaluation_id = $1 AND seq > $2 ORDER BY seq LIMIT 200', [row.id, after])).rows;
                return { status: row.status, final: FINAL.includes(row.status), events: events.map(e => ({ seq: Number(e.seq), stepKey: e.step_key, kind: e.kind, message: e.message, data: e.data ? JSON.parse(e.data) : null, at: e.at })) };
            }, true);
        },

        /** The agents service could not be asked to run it: say so now rather than leave it QUEUED. */
        async notStarted(evaluationId) {
            await db.transaction(async c => {
                const row = await evaluationRow(c, evaluationId, true);
                if (row.status !== 'QUEUED') return;
                await c.query("UPDATE evaluations SET status = 'INTERRUPTED', failure_code = 'RUN_NOT_STARTED', updated_at = $1 WHERE id = $2", [iso(), row.id]);
                await event(c, row.id, 'INTERRUPTED', 'The agents service could not be reached to start this evaluation. Evaluate again.');
            });
        },

        /** Stops an evaluation that is not final. Author on the application. */
        async cancel(evaluationId, session) {
            const email = actorEmail(session).trim().toLowerCase();
            return db.transaction(async c => {
                const row = await evaluationRow(c, evaluationId, true);
                await access(c, row.application_id, email, 'AUTHOR', 'cancel evaluations');
                if (FINAL.includes(row.status)) fail('EVALUATION_FINAL', `This evaluation is already ${row.status.toLowerCase()}.`, 409);
                const at = iso();
                await c.query("UPDATE evaluations SET status = 'CANCELLED', finished_at = $1, updated_at = $1 WHERE id = $2", [at, row.id]);
                await event(c, row.id, 'CANCELLED', `Cancelled by ${email}.`);
                return evaluationView({ ...row, status: 'CANCELLED', finished_at: at, updated_at: at });
            });
        },
    };
}
