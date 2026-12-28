/**
 * What the Execution Agent proposes as start steps (spec/verification-workflow/SPEC-execution-worker.md).
 *
 * - An Author asks from a frozen set, which gives the pull request's commit and the model confirmed for its evaluation. Stored first, then the
 *   agents service is asked once. One proposal at a time for an application; it ends after 15 minutes without an answer.
 * - After a run that ended without results, the agent also gets that run's steps, stage, message and log. Never after a run with results: it
 *   must not become a way to make a failing test pass.
 * - The answer is checked with the same rules as an approval. It is a proposal: only an Author's approval (application-start-steps.mjs)
 *   makes start steps, and nothing here starts a run.
 */
import { createHash, randomUUID } from 'node:crypto';
import { fields, identifier, actorEmail, InputError } from '../workflow-input.mjs';
import { refuseTokens, startSteps } from '../execution/start-steps.mjs';
import { list, matching, oneOf, string } from './agents-store.mjs';
import { CHOICES } from './application-start-steps.mjs';
import { integrationOf, intactBody, modelOf } from './coverage.mjs';
import { canonical } from './freeze.mjs';
import { tenantSlug } from './indexing.mjs';
import { latestSteps, lockSteps, newestVersion, stepsById } from './start-steps-store.mjs';

const REQUEST_KEY = /^[A-Za-z0-9_-]{8,80}$/;
const SHA = /^[0-9a-f]{40}$/;
const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
/** Codes the server writes itself; the agents service may not claim them. */
const SERVER_CODES = ['AGENTS_UNAVAILABLE', 'PROPOSAL_TIMED_OUT'];
const TIMEOUT_MS = 15 * 60 * 1000;
const TIMED_OUT = 'The agents service gave no answer for 15 minutes, so the proposal ended. Ask again.';
/** What a source is about: one of the steps, or why the run could not start. */
const ABOUT = ['application.node', 'application.install', 'application.database', 'application.prepare', 'application.start', 'application.port', 'application.healthPath',
    'application.versionPath', 'application.environment', 'tests.install', 'tests.environment', 'failure'];
const invalid = message => new InputError('INVALID_FIELD', message, 400);
const conflict = (code, message) => new InputError(code, message, 409);
const timedOut = row => row.status === 'RUNNING' && Date.parse(row.asked_at) + TIMEOUT_MS < Date.now();

function askInput(input) {
    fields(input ?? {}, ['requestKey', 'afterRunId', 'aiConfirmed']);
    if (typeof input?.requestKey !== 'string' || !REQUEST_KEY.test(input.requestKey)) throw invalid('requestKey: 8–80 letters, digits, - or _.');
    if (input.afterRunId !== null && typeof input.afterRunId !== 'string') throw invalid('afterRunId: the run that could not start, or null.');
    if (input.aiConfirmed !== true) throw invalid('aiConfirmed: true. The AI model reads files of both repositories, so an Author confirms sending them.');
    return input;
}

function sourcesOf(value, run) {
    return list(value, 'sources', 30, s => {
        fields(s, ['from', 'path', 'quote', 'about']);
        const from = oneOf(s.from, 'from', ['APPLICATION', 'TESTS', 'LOG']), quote = string(s.quote, 'quote', 300);
        if (from === 'LOG' ? s.path !== null : typeof s.path !== 'string' || !s.path || s.path.length > 500) throw invalid('path: of the file, or null for the log.');
        // The files were read by the agents service, which looked its quotes up again. The log is here.
        if (from === 'LOG' && !run?.log?.includes(quote)) throw new InputError('QUOTE_NOT_EXACT', 'A quote is not copied exactly from the run\'s log.', 400);
        return { from, path: s.path, quote, about: oneOf(s.about, 'about', ABOUT) };
    }, { min: 1 });
}

export function createStartStepsProposals({ db, database, sealer, agents, access, canRead, iso, keyMissing, plans }) {
    const row = async (c, id) => (await c.query('SELECT * FROM start_steps_proposals WHERE id = $1 FOR UPDATE', [id])).rows[0];
    const fail = (c, id, code, message) => c.query("UPDATE start_steps_proposals SET status = 'FAILED', failure_code = $2, failure_message = $3, finished_at = $4 WHERE id = $1 AND status = 'RUNNING'",
        [id, code, message.slice(0, 500), iso()]);
    const newest = async (c, applicationId) => (await c.query('SELECT * FROM start_steps_proposals WHERE application_id = $1 ORDER BY asked_at DESC, id DESC LIMIT 1', [applicationId])).rows[0];
    const newestRun = async (c, setId) => (await c.query('SELECT * FROM verification_runs WHERE frozen_set_id = $1 ORDER BY number DESC LIMIT 1', [setId])).rows[0];

    const usedBy = async (c, run) => (await c.query('SELECT version, digest FROM application_start_steps WHERE id = $1', [run.start_steps_id])).rows[0];

    async function shown(c, p) {
        const { pull_number: pull } = (await c.query('SELECT e.pull_number FROM frozen_obligation_sets s JOIN evaluations e ON e.id = s.evaluation_id WHERE s.id = $1', [p.frozen_set_id])).rows[0];
        const run = p.after_run_id && (await c.query('SELECT id, number FROM verification_runs WHERE id = $1', [p.after_run_id])).rows[0];
        const approved = (await c.query('SELECT max(version) AS n FROM application_start_steps WHERE proposal_id = $1', [p.id])).rows[0].n;
        return { id: p.id, frozenSetId: p.frozen_set_id, pullNumber: Number(pull), afterRun: run ? { id: run.id, number: Number(run.number) } : null, status: p.status, timedOut: timedOut(p),
            headSha: p.head_sha, automationCommit: p.automation_commit, steps: p.steps && JSON.parse(p.steps), explanation: p.explanation, sources: p.sources && JSON.parse(p.sources), unsure: p.unsure && JSON.parse(p.unsure),
            failure: p.failure_code ? { code: p.failure_code, message: p.failure_message } : null, askedBy: p.asked_by, askedAt: p.asked_at, finishedAt: p.finished_at, approvedAs: approved === null ? null : Number(approved) };
    }
    const byId = id => db.transaction(async c => shown(c, (await c.query('SELECT * FROM start_steps_proposals WHERE id = $1', [id])).rows[0]), true);

    /** What asking needs from the application, or why nobody can ask now. */
    async function askable(c, set) {
        const kinds = { development: 'GITHUB_DEVELOPMENT', automation: 'GITHUB_AUTOMATION', openrouter: 'OPENROUTER' }, has = {};
        for (const [name, kind] of Object.entries(kinds)) has[name] = await integrationOf(c, set.application_id, kind);
        let model = null;
        try { model = modelOf(intactBody(set)); } catch { /* a damaged set has no model to name */ }
        const running = (await c.query("SELECT * FROM start_steps_proposals WHERE application_id = $1 AND status = 'RUNNING'", [set.application_id])).rows[0];
        const problem = !has.openrouter || !model ? conflict('OPENROUTER_NOT_CONFIGURED', 'This application has no AI model to read its repositories with.')
            : !agents ? new InputError('AGENTS_NOT_CONFIGURED', 'This deployment has no agents service, so start steps cannot be proposed.', 503)
            : !has.development || !has.automation ? conflict('REPOSITORY_NOT_CONFIGURED', 'This application needs its development and its automation repository first.')
            : running && !timedOut(running) ? conflict('PROPOSAL_RUNNING', 'The Execution Agent is already working on a proposal for this application.') : null;
        return { ...has, model, problem, abandoned: running && timedOut(running) ? running : null };
    }
    /** Why this run cannot be asked about; null when it can. */
    async function runProblem(c, set, run) {
        const not = message => conflict('RUN_NOT_ASKABLE', message);
        if (run.status !== 'FAILED' || run.failure_code !== 'RUN_FAILED') return not('Only a run that a worker began and that ended without results can be explained.');
        if ((await newestRun(c, set.id)).id !== run.id) return not('There is a newer run than this one. Reload the page.');
        if ((await usedBy(c, run)).version !== await newestVersion(c, set.application_id)) return not('The start steps were changed after this run. Run the tests again first.');
        if ((await c.query("SELECT 1 FROM start_steps_proposals WHERE after_run_id = $1 AND status = 'DONE'", [run.id])).rows.length) return conflict('RUN_ALREADY_EXPLAINED', 'The Execution Agent already explained this run.');
        return null;
    }
    const stepsNow = async read => {
        try { return (await read)?.steps ?? null; }
        catch (error) { if (error instanceof InputError) return null; throw error; }        // cannot be used any more, so of no help either
    };

    /** Runs `work` on a RUNNING proposal under its row lock. A timed-out one is ended first, and the late answer refused. */
    async function onRunning(proposalId, input, allowed, work) {
        fields(input ?? {}, ['tenant', ...allowed]);
        if (input?.tenant !== tenantSlug(database)) throw conflict('TENANT_MISMATCH', 'This server does not serve that tenant.');
        const id = identifier(proposalId, 'Proposal');
        const outcome = await db.transaction(async c => {
            const p = await row(c, id);
            if (!p) throw new InputError('PROPOSAL_NOT_FOUND', 'Proposal not found.', 404);
            if (p.status !== 'RUNNING') throw conflict('PROPOSAL_NOT_RUNNING', 'This proposal has ended; its answer was already recorded.');
            if (timedOut(p)) { await fail(c, id, 'PROPOSAL_TIMED_OUT', TIMED_OUT); return { late: true }; }
            return { result: await work(c, p) };
        });
        if (outcome.late) throw conflict('PROPOSAL_TIMED_OUT', 'This proposal had no answer for 15 minutes and has ended; its answer is refused.');
        return outcome.result;
    }

    return {
        /** What an Author may ask from this frozen set, and the application's newest proposal, whichever pull request it was asked for. */
        async view(setId, session) {
            const email = actorEmail(session), id = identifier(setId, 'Frozen set');
            return db.transaction(async c => {
                const set = await plans.frozenSet(c, id), app = await canRead(c, set.application_id, email);
                const author = app.roles.includes('AUTHOR') && !app.archived, { problem, model } = await askable(c, set), run = await newestRun(c, id), last = await newest(c, set.application_id);
                const about = run && !(await runProblem(c, set, run)) ? { id: run.id, number: Number(run.number) } : null;
                return { frozenSetId: id, model, canAsk: author && !problem, askBlocked: author && problem ? { code: problem.code, message: problem.message } : null, afterRun: about, latest: last ? await shown(c, last) : null };
            }, true);
        },

        async ask(setId, input, session) {
            const email = actorEmail(session), id = identifier(setId, 'Frozen set');
            const prepared = await db.transaction(async c => {
                const set = await plans.frozenSet(c, id), applicationId = set.application_id;
                await access(c, applicationId, email, 'AUTHOR', 'ask for start steps');
                const wanted = askInput(input);
                await lockSteps(c, database, applicationId);
                const again = (await c.query('SELECT id, asked_by, after_run_id, frozen_set_id FROM start_steps_proposals WHERE application_id = $1 AND request_key = $2', [applicationId, wanted.requestKey])).rows[0];
                if (again && (again.asked_by !== email || again.after_run_id !== wanted.afterRunId || again.frozen_set_id !== id)) throw conflict('REQUEST_KEY_REUSED', 'This request key was already used for something else. Reload the page.');
                if (again) return { replay: again.id };
                const { problem, model, abandoned, development, automation, openrouter } = await askable(c, set);
                if (problem) throw problem;
                let run = null;
                if (wanted.afterRunId !== null) {
                    run = (await c.query('SELECT * FROM verification_runs WHERE id = $1 AND frozen_set_id = $2', [identifier(wanted.afterRunId, 'Test run'), id])).rows[0];
                    if (!run) throw new InputError('RUN_NOT_FOUND', 'Test run not found.', 404);
                    const why = await runProblem(c, set, run);
                    if (why) throw why;
                }
                if (!sealer) throw keyMissing();
                if (abandoned) await fail(c, abandoned.id, 'PROPOSAL_TIMED_OUT', TIMED_OUT);
                const at = iso(), proposalId = randomUUID(), consentId = randomUUID(), headSha = run?.head_sha ?? set.head_sha, commit = run?.automation_commit ?? null;
                await c.query(`INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at)
                    VALUES ($1, $2, 'AGENTS', 'openrouter', $3, $4, $5)`, [consentId, applicationId, model, email, at]);
                await c.query(`INSERT INTO start_steps_proposals (id, application_id, frozen_set_id, after_run_id, head_sha, automation_commit, status, request_key, ai_consent_id, asked_by, asked_at)
                    VALUES ($1, $2, $3, $4, $5, $6, 'RUNNING', $7, $8, $9, $10)`, [proposalId, applicationId, id, wanted.afterRunId, headSha, commit, wanted.requestKey, consentId, email, at]);
                return { proposalId, request: { tenant: tenantSlug(database), applicationId, proposalId, model, choices: CHOICES,
                    development: { repository: development.config.repository, commit: headSha }, automation: { repository: automation.config.repository, commit, defaultBranch: automation.config.defaultBranch },
                    currentSteps: await stepsNow(run ? stepsById(c, run.start_steps_id) : latestSteps(c, applicationId)), failedRun: run && { stage: run.step ?? '', message: run.failure_message, log: run.log ?? '' },
                    secrets: { githubDevelopment: sealer.open(development.sealed, applicationId, 'GITHUB_DEVELOPMENT'), githubAutomation: sealer.open(automation.sealed, applicationId, 'GITHUB_AUTOMATION'),
                        openrouterApiKey: sealer.open(openrouter.sealed, applicationId, 'OPENROUTER') } } };
            });
            if (prepared.replay) return { replayed: true, proposal: await byId(prepared.replay) };
            try { await agents.requestStartStepsProposal(prepared.proposalId, prepared.request); }
            catch (error) {
                await db.transaction(c => fail(c, prepared.proposalId, 'AGENTS_UNAVAILABLE', error instanceof InputError ? error.message : 'The agents service could not be reached.'));
            }
            return { replayed: false, proposal: await byId(prepared.proposalId) };
        },

        /** The agent's answer. `steps` may be null only after a failed run: then the fault is not in the start steps. */
        async save(proposalId, input) {
            return onRunning(proposalId, input, ['model', 'automationCommit', 'steps', 'explanation', 'sources', 'unsure'], async (c, p) => {
                const { model } = (await c.query('SELECT model FROM ai_processing_consents WHERE id = $1', [p.ai_consent_id])).rows[0];
                if (input.model !== model) throw conflict('MODEL_NOT_CONFIRMED', 'The Author did not confirm sending the repositories to that model.');
                const commit = matching(input.automationCommit, 'automationCommit', SHA), explanation = string(input.explanation, 'explanation', 2000);
                const run = p.after_run_id && (await c.query('SELECT log, start_steps_id FROM verification_runs WHERE id = $1', [p.after_run_id])).rows[0];
                const sources = sourcesOf(input.sources, run), unsure = list(input.unsure, 'unsure', 10, u => string(u, 'unsure', 300));
                if (input.steps === null && !run) throw new InputError('STEPS_REQUIRED', 'Start steps are needed: there is no failed run to explain.', 400);
                let text = null;
                if (input.steps !== null) {
                    const steps = startSteps(input.steps);
                    refuseTokens(steps);
                    text = canonical(steps);
                    // The steps that just failed are no proposal.
                    if (run && digest(text) === (await usedBy(c, run)).digest) text = null;
                }
                await c.query("UPDATE start_steps_proposals SET status = 'DONE', automation_commit = $2, steps = $3, explanation = $4, sources = $5, unsure = $6, finished_at = $7 WHERE id = $1",
                    [p.id, commit, text, explanation, JSON.stringify(sources), JSON.stringify(unsure), iso()]);
                return { status: 'DONE', steps: text !== null };
            });
        },

        async fail(proposalId, input) {
            return onRunning(proposalId, input, ['code', 'message'], async (c, p) => {
                const code = matching(input.code, 'code', CODE), message = string(input.message, 'message', 500);
                if (SERVER_CODES.includes(code)) throw invalid(`code: ${code} is written by the server only.`);
                await fail(c, p.id, code, message);
                return { status: 'FAILED', failureCode: code };
            });
        },
    };
}
const digest = text => `sha256:${createHash('sha256').update(text).digest('hex')}`;
