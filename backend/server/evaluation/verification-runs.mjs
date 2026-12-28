/**
 * Verification of a frozen set, step 5: running an approved plan's tests (spec/verification-workflow/SPEC-test-execution.md and
 * SPEC-execution-worker.md).
 *
 * - An Author starts a run of the approved, current plan. That stores a waiting run, and Qivvera's execution worker takes it
 *   (run-queue.mjs). The web server never runs a test, and nothing here takes a result from a caller.
 * - `sync` ends a run that no worker holds any more; `cancel` ends a waiting run at once, and tells the worker of a running one.
 * - What each test did is worked out from the stored text when it is read. Nothing here says READY or NOT READY.
 * - Until the first run went through the worker, the operator can still let GitHub Actions run the tests (`testRunner`). Then the
 *   run is stored first, GitHub is asked once, and the server reads the results itself.
 */
import { randomUUID } from 'node:crypto';
import { fields, identifier, actorEmail, InputError } from '../workflow-input.mjs';
import { createGitHubRunner } from './github-runner.mjs';
import { runProblem, runs, testsOf, readCheckRun } from './run-rules.mjs';
import { abandoned, countsOf } from './run-record.mjs';
import { latestSteps } from './start-steps-store.mjs';

const REQUEST_KEY = /^[A-Za-z0-9_-]{8,80}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const TIMEOUT_MS = 30 * 60_000;
/** GitHub is asked at most this often for one run, however many people have the page open. */
const SYNC_EVERY_MS = 4_000;
/** How long a run GitHub never answered about may still turn up. */
const LOST_MS = 2 * 60_000;
/** How long after a run ended its results may still be on their way through GitHub. */
const SETTLE_MS = 60_000;
/** Answers with which GitHub certainly started nothing. Any other failure leaves it open. */
const NOT_STARTED = ['GITHUB_PERMISSION_MISSING', 'GITHUB_TOKEN_REJECTED', 'GITHUB_REQUEST_INVALID', 'GITHUB_RATE_LIMITED', 'GITHUB_REDIRECT_REFUSED'];
const NO_STEPS = { code: 'START_STEPS_MISSING', message: 'Qivvera does not know yet how to start this application. An Author approves its start steps first.' };
const conflict = (code, message) => new InputError(code, message, 409);

export function createVerificationRuns({ db, sealer, fetchFn, timeoutMs, now, iso, access, canRead, keyMissing, plans, record, testRunner }) {
    const { runRow, resultsFor } = record;
    const activeRun = async (c, setId) => (await c.query('SELECT id FROM verification_runs WHERE frozen_set_id = $1 AND finished_at IS NULL', [setId])).rows[0];
    const asRun = row => ({ id: row.id, headSha: row.head_sha, automationCommit: row.automation_commit, createdAt: row.created_at, githubRunId: row.github_run_id });

    function runnerFor(applicationId, { automation }) {
        if (!sealer) throw keyMissing();
        const { repository, repositoryId, defaultBranch } = automation.config;
        return createGitHubRunner({ token: sealer.open(automation.sealed, applicationId, automation.kind), repository, repositoryId, branch: defaultBranch, fetchFn, timeoutMs });
    }

    async function summary(c, row, results) {
        const { version } = (await c.query('SELECT version FROM verification_plans WHERE id = $1', [row.plan_id])).rows[0];
        return { id: row.id, number: Number(row.number), planId: row.plan_id, planVersion: Number(version), trial: row.trial, status: row.status, step: row.step, runner: row.runner, taken: row.worker_id !== null,
            headSha: row.head_sha, automationCommit: row.automation_commit, automationRepository: row.automation_repository, githubUrl: row.github_run_url,
            createdBy: row.created_by, createdAt: row.created_at, finishedAt: row.finished_at, cancelRequestedBy: row.cancel_requested_by,
            failure: row.failure_code ? { code: row.failure_code, message: row.failure_message } : null,
            counts: results && results.counts ? countsOf(results) : null, problem: results?.problem ?? null };
    }
    /** One run in full: each obligation of its plan with the places of its tests, and what every asked test did. */
    async function detail(c, row) {
        const results = await resultsFor(c, row), body = plans.bodyOf(await plans.planRow(c, row.plan_id));
        const asked = JSON.parse(row.asked), ran = new Set(asked.filter(t => t.planned).map(t => `${t.line} ${t.path}`));
        return { ...await summary(c, row, results), asked, results, log: row.log, lines: body.lines.map(l => ({ obligationId: l.obligationId, title: l.title, action: l.action, mode: l.mode,
            tests: runs(l) ? l.tests.filter(t => ran.has(`${t.startLine} ${t.path}`)).map(t => ({ path: t.path, line: t.startLine })) : [] })) };
    }

    /** Tests an earlier run found failing at their check, for the same commit: a later pass does not erase that (AGENTS.md). */
    async function earlierFailures(c, rows) {
        const found = [];
        for (const row of rows) {
            const results = await resultsFor(c, row);
            if (results?.counts) for (const t of results.tests) if (t.planned && t.outcome === 'FAILED_AT_CHECK') found.push({ number: Number(row.number), runId: row.id, title: t.title, path: t.path });
        }
        return found;
    }

    async function stepsProblem(c, applicationId) {
        try { return (await latestSteps(c, applicationId)) ? null : NO_STEPS; }
        catch (error) { if (error instanceof InputError) return { code: error.code, message: error.message }; throw error; }
    }
    /** Why no run can start now; null when one can. */
    async function startProblem(c, set, plan) {
        if (!plan || !(await plans.approvalOf(c, plan.id))) return { code: 'PLAN_NOT_APPROVED', message: 'Approve the plan first.' };
        const body = plans.bodyOf(plan), stale = await plans.staleReason(c, set, plan, body);
        if (stale) return { code: 'PLAN_STALE', message: `This plan is out of date. ${stale}` };
        return runProblem(body) ?? (testRunner === 'WORKER' ? await stepsProblem(c, set.application_id) : null) ?? ((await activeRun(c, set.id)) ? { code: 'RUN_ACTIVE', message: 'A test run is already going for this frozen set.' } : null);
    }

    /**
     * Asks GitHub how an active run is doing and stores what it finds. Its results are looked at before anything else can end the
     * run. Returns a notice when GitHub could not be read: the run then stays as it is.
     */
    async function advance(row, applicationId, email) {
        const run = asRun(row), cancelling = row.cancel_requested_by !== null, age = now() - Date.parse(row.created_at);
        const end = async outcome => (await record.end(run.id, outcome, email))?.notice ?? null;
        const cancelled = message => end({ status: 'CANCELLED', code: 'RUN_CANCELLED', message });
        try {
            const runner = runnerFor(applicationId, await db.transaction(c => plans.repositories(c, applicationId), true));
            const found = run.githubRunId ? await runner.get(run) : await runner.find(run);
            if (!found) {
                if (cancelling && age > LOST_MS) await cancelled('It was cancelled. GitHub shows no run for it.');
                else if (age > TIMEOUT_MS) await end({ status: 'TIMED_OUT', code: 'RUN_TIMED_OUT', message: 'GitHub shows no run for it after 30 minutes. It probably never started.' });
                return null;
            }
            const text = await runner.results(run, found.commit);
            if (text !== null) {
                const read = found.commit !== run.automationCommit ? { problem: 'GitHub ran a newer commit of the automation repository than the plan. Check coverage again and make a new plan.' }
                    : readCheckRun(text, { runId: run.id, appCommit: run.headSha, automationCommit: run.automationCommit, asked: JSON.parse(row.asked) });
                if (read.facts) return end({ status: 'COMPLETED', facts: read });
                else if (cancelling || found.cancelled) await cancelled('It was cancelled before it had results.');
                else await end({ status: 'FAILED', code: 'RUN_FAILED', message: read.problem });
                return null;
            }
            if (found.state === 'ENDED') {
                if (now() - found.changedAt < SETTLE_MS) return null;
                if (cancelling || found.cancelled) await cancelled('It was cancelled before it had results.');
                else await end({ status: 'FAILED', code: 'RUN_FAILED', message: 'The GitHub run ended without results. Its page on GitHub shows why.' });
                return null;
            }
            const late = age > TIMEOUT_MS;
            if (cancelling || late) await runner.cancel(found.id);
            if (late) return end({ status: 'TIMED_OUT', code: 'RUN_TIMED_OUT', message: 'GitHub had no results after 30 minutes.' });
            const step = found.state === 'RUNNING' ? await runner.step(found.id) : null;
            await db.transaction(c => c.query(`UPDATE verification_runs SET status = $2, step = $3, github_run_id = $4, github_run_url = $5 WHERE id = $1 AND finished_at IS NULL`,
                [run.id, found.state === 'RUNNING' ? 'RUNNING' : 'WAITING', step, found.id, found.url]));
            return null;
        } catch (error) {
            // GitHub trouble says nothing about the run.
            if (/^(GITHUB_|CREDENTIAL_|INTEGRATION_)/.test(String(error?.code ?? ''))) return error.message;
            throw error;
        }
    }

    const shown = (runId, email) => db.transaction(async c => {
        const row = await runRow(c, runId), set = await plans.frozenSet(c, row.frozen_set_id);
        await canRead(c, set.application_id, email);
        return detail(c, row);
    }, true);

    return {
        async view(setId, session) {
            const email = actorEmail(session), id = identifier(setId, 'Frozen set');
            return db.transaction(async c => {
                const set = await plans.frozenSet(c, id), app = await canRead(c, set.application_id, email);
                const author = app.roles.includes('AUTHOR') && !app.archived;
                const plan = await plans.latestPlan(c, id), problem = await startProblem(c, set, plan);
                const rows = (await c.query('SELECT * FROM verification_runs WHERE frozen_set_id = $1 ORDER BY number DESC', [id])).rows;
                const history = [];
                for (const row of rows) history.push(await summary(c, row, await resultsFor(c, row)));
                return { frozenSetId: id, planId: plan?.id ?? null, planDigest: plan?.digest ?? null, canStart: author && !problem, startBlocked: problem,
                    canCancel: author && rows.some(r => r.finished_at === null && r.cancel_requested_by === null),
                    latest: rows[0] ? await detail(c, rows[0]) : null, history, earlierFailures: await earlierFailures(c, rows.slice(1)) };
            }, true);
        },

        one: async (runId, session) => shown(identifier(runId, 'Test run'), actorEmail(session)),

        async start(planId, input, session) {
            const email = actorEmail(session), id = identifier(planId, 'Verification plan');
            /** Everything that must hold to start, from the database; run again after GitHub was read. */
            async function startable(c) {
                const plan = await plans.planRow(c, id), set = await plans.frozenSet(c, plan.frozen_set_id);
                await access(c, set.application_id, email, 'AUTHOR', 'run a plan\'s tests');
                fields(input ?? {}, ['requestKey', 'digest']);
                if (typeof input?.requestKey !== 'string' || !REQUEST_KEY.test(input.requestKey)) throw new InputError('INVALID_FIELD', 'requestKey: 8–80 letters, digits, - or _.');
                if (typeof input.digest !== 'string' || !DIGEST.test(input.digest)) throw new InputError('INVALID_FIELD', 'digest: the digest of the plan the page showed (sha256:…).');
                await plans.lock(c, set.id);
                const again = (await c.query('SELECT id, created_by FROM verification_runs WHERE frozen_set_id = $1 AND request_key = $2', [set.id, input.requestKey])).rows[0];
                if (again && again.created_by !== email) throw conflict('REQUEST_KEY_REUSED', 'This request key was already used by someone else. Reload the page.');
                if (again) return { again: again.id };
                await record.endAbandonedIn(c, set.id, email);
                if ((await plans.latestPlan(c, set.id)).id !== id || plan.digest !== input.digest) throw conflict('PLAN_CHANGED', 'The plan has a newer version than the page showed. Reload the page.');
                const problem = await startProblem(c, set, plan);
                if (problem) throw conflict(problem.code, problem.message);
                return { plan, set, body: plans.bodyOf(plan) };
            }
            const before = await db.transaction(async c => {
                const ready = await startable(c);
                return ready.again ? ready : { ...ready, repositories: await plans.repositories(c, ready.set.application_id) };
            });
            if (before.again) return { replayed: true, run: await shown(before.again, email), notice: null };
            const { application_id: applicationId, pull_number: pull } = before.set, latest = await plans.heads(applicationId, pull, before.repositories);
            const github = testRunner === 'GITHUB' ? runnerFor(applicationId, before.repositories) : null;
            if (github && latest.head === before.body.pins.headSha && latest.commit === before.body.pins.automationCommit) await github.ready();
            const stored = await db.transaction(async c => {
                const ready = await startable(c);
                if (ready.again) return ready;
                const { plan, set, body } = ready, moved = await plans.recordMoved(c, { ...ready, now: latest, email });
                if (moved) return { moved };       // committed first, so the finding is kept
                const runId = randomUUID(), tests = testsOf(body);
                const number = Number((await c.query('SELECT coalesce(max(number), 0) AS n FROM verification_runs WHERE frozen_set_id = $1', [set.id])).rows[0].n) + 1;
                await c.query(`INSERT INTO verification_runs (id, frozen_set_id, number, plan_id, plan_digest, trial, head_sha, automation_commit, automation_repository, asked, status,
                    request_key, created_by, created_at, runner, start_steps_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'WAITING', $11, $12, $13, $14, $15)`, [runId, set.id, number, id, plan.digest, body.trial,
                    body.pins.headSha, body.pins.automationCommit, before.repositories.automation.config.repository, JSON.stringify(tests), input.requestKey, email, iso(),
                    testRunner, github ? null : (await latestSteps(c, set.application_id)).id]);
                return { run: asRun(await runRow(c, runId)), tests };
            });
            if (stored.moved) throw plans.stalePlan(stored.moved);
            if (stored.again) return { replayed: true, run: await shown(stored.again, email), notice: null };
            let notice = null;
            if (github) try { await github.start(stored.run, stored.tests); }
            catch (error) {
                if (NOT_STARTED.includes(error?.code)) await record.end(stored.run.id, { status: 'FAILED', code: 'NOT_STARTED', message: `GitHub did not start it. ${error.message}` }, email);
                else if (error instanceof InputError) notice = 'GitHub did not answer, so the run may or may not have started. Qivvera looks for it and does not start another.';
                else throw error;
            }
            return { replayed: false, run: await shown(stored.run.id, email), notice };
        },

        /** Any role. It makes Qivvera look how the run is: whether a worker still holds it, or, for GitHub, what GitHub says (one caller at a time). */
        async sync(runId, input, session) {
            const email = actorEmail(session), id = identifier(runId, 'Test run');
            fields(input ?? {}, []);
            const claimed = await db.transaction(async c => {
                const row = await runRow(c, id), set = await plans.frozenSet(c, row.frozen_set_id);
                await canRead(c, set.application_id, email);
                if (row.runner === 'WORKER') return void await record.endIn(c, id, abandoned, email);
                const mine = (await c.query(`UPDATE verification_runs SET checked_at = $2 WHERE id = $1 AND finished_at IS NULL AND (checked_at IS NULL OR checked_at < $3) RETURNING *`,
                    [id, iso(), new Date(now() - SYNC_EVERY_MS).toISOString()])).rows[0];
                return mine && { row: mine, applicationId: set.application_id };
            });
            const notice = claimed ? await advance(claimed.row, claimed.applicationId, email) : null;
            return { run: await shown(id, email), notice };
        },

        /** An Author stops a run. One that no worker has taken ends at once; a running one ends when its worker has stopped, and keeps results it already has. */
        async cancel(runId, input, session) {
            const email = actorEmail(session), id = identifier(runId, 'Test run');
            fields(input ?? {}, []);
            const asked = await db.transaction(async c => {
                const set = await plans.frozenSet(c, (await runRow(c, id)).frozen_set_id);
                await access(c, set.application_id, email, 'AUTHOR', 'cancel a test run');
                await plans.lock(c, set.id);
                const row = (await c.query('SELECT * FROM verification_runs WHERE id = $1 FOR UPDATE', [id])).rows[0];
                if (row.finished_at !== null) throw conflict('RUN_ENDED', 'This run has already ended.');
                if (row.cancel_requested_by === null) await c.query('UPDATE verification_runs SET cancel_requested_by = $2, cancel_requested_at = $3 WHERE id = $1', [id, email, iso()]);
                if (row.runner === 'WORKER') await record.endIn(c, id, (now, at) => (now.worker_id === null ? { status: 'CANCELLED', code: 'RUN_CANCELLED', message: 'It was cancelled before it started.' } : abandoned(now, at)), email);
                return { row: await runRow(c, id), applicationId: set.application_id };
            });
            const notice = asked.row.runner === 'GITHUB' ? await advance(asked.row, asked.applicationId, email) : null;
            return { run: await shown(id, email), notice };
        },
    };
}
