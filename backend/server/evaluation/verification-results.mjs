/**
 * Verification of a frozen set, step 6: the result of its test runs (spec/verification-workflow/SPEC-disposition.md).
 *
 * - `inside.make` runs in the transaction that ends a completed run (verification-runs.mjs). It reads every completed run of the set
 *   that is not a trial, lets the rules decide (result-rules.mjs), and stores the result once: a canonical body with everything it
 *   rests on, and its digest.
 * - Stored evidence and plans are checked against their digests each time they are read. A damaged one is never used, and never hidden:
 *   the result then cannot be READY.
 * - Reading writes nothing and asks nobody. Whether a result is out of date is worked out when it is read.
 */
import { createHash, randomUUID } from 'node:crypto';
import { identifier, actorEmail, InputError } from '../workflow-input.mjs';
import { canonical, digestOf } from './freeze.mjs';
import { resultsOf } from './run-rules.mjs';
import { RESULT_FORMAT, RESULT_RULES_VERSION, decide, headline } from './result-rules.mjs';
import { conflictsOf } from './conflict-store.mjs';
import { resultReadyMessage } from './notification-text.mjs';

const RUN_AGAIN = 'Run the tests again to get a result.';
const NOT_YET = { code: 'NO_RUN', message: 'There is no result yet. It comes from a completed test run of the approved plan.' };

export function createVerificationResults({ db, canRead, notify, iso, plans }) {
    /** The plain facts a run stored, or null when they are missing or no longer match their SHA-256. The stored text stays exact; what is read from it can be stored again. */
    async function facts(c, runId) {
        const row = (await c.query('SELECT body, sha256 FROM verification_evidence WHERE run_id = $1', [runId])).rows[0];
        if (!row || createHash('sha256').update(row.body).digest('hex') !== row.sha256) return null;
        return JSON.parse(row.body, (_, value) => (typeof value === 'string' ? value.toWellFormed().replaceAll('\0', '') : value));
    }
    /** The plan's content, or null when it no longer matches its digest. */
    function planBody(plan) { try { return plans.bodyOf(plan); } catch { return null; } }

    /** A completed run as the rules read it: null for both its plan and its results when either can no longer be trusted. */
    async function readable(c, row) {
        const plan = await plans.planRow(c, row.plan_id), found = await facts(c, row.id), body = plan.digest === row.plan_digest ? planBody(plan) : null;
        const usable = !!found && !!body;
        return { id: row.id, number: Number(row.number), automationCommit: row.automation_commit, lines: usable ? body.lines : null,
            results: usable ? resultsOf(found, JSON.parse(row.asked)) : null };
    }
    const completed = async (c, setId) => (await c.query("SELECT * FROM verification_runs WHERE frozen_set_id = $1 AND status = 'COMPLETED' ORDER BY number", [setId])).rows;

    /** Works out and stores the result of the run that just ended, and tells the people who act on it. */
    async function make(c, { set, runId, email }) {
        const rows = (await completed(c, set.id)).filter(r => !r.trial), row = rows.at(-1);
        if (row?.id !== runId) throw new Error('RESULT_NOT_FOR_THE_LATEST_RUN');
        const runs = [];
        for (const r of rows) runs.push(await readable(c, r));
        const questions = (await conflictsOf(c, set.id)).map(({ answers, ...q }) => ({ ...q, answer: answers.at(-1) ?? null }));
        const decided = decide({ runs, conflicts: questions.map(q => ({ ...q, answer: q.answer?.answer ?? null })) }), plan = await plans.planRow(c, row.plan_id), approval = await plans.approvalOf(c, plan.id);
        const { sha256 } = (await c.query('SELECT sha256 FROM verification_evidence WHERE run_id = $1', [row.id])).rows[0];
        const body = { format: RESULT_FORMAT, rules: RESULT_RULES_VERSION, ...decided, headline: headline(decided), pull: Number(set.pull_number), pins: plans.bodyOf(plan).pins,
            plan: { id: plan.id, version: Number(plan.version), digest: plan.digest, approvedBy: approval.approved_by, approvedAt: approval.approved_at },
            run: { id: row.id, number: Number(row.number), githubUrl: row.github_run_url, automationRepository: row.automation_repository, startedBy: row.created_by,
                startedAt: row.created_at, finishedAt: row.finished_at, evidenceSha256: sha256 },
            runsRead: runs.map(r => r.number),
            conflicts: questions.filter(q => q.answer && (q.answer.answer === 'OBLIGATION_WRONG' || rows.some(r => r.automation_commit === q.automationCommit))) };
        const number = Number((await c.query('SELECT coalesce(max(number), 0) AS n FROM verification_results WHERE frozen_set_id = $1', [set.id])).rows[0].n) + 1, id = randomUUID();
        await c.query(`INSERT INTO verification_results (id, frozen_set_id, number, run_id, disposition, body, digest, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [id, set.id, number, row.id, body.disposition, canonical(body), digestOf(body), iso()]);
        await notify(c, set.application_id, { roles: ['AUTHOR', 'POLICY_AUTHORITY'] }, 'RESULT_READY', set.id,
            resultReadyMessage({ pull: body.pull, number, disposition: body.disposition, headline: body.headline }), email);
        return id;
    }

    /** The stored record, or null when it no longer matches its digest: then nothing of it is shown. */
    function bodyOf(row) {
        try {
            const body = JSON.parse(row.body);
            return digestOf(body) === row.digest && body.disposition === row.disposition ? body : null;
        } catch { return null; }
    }

    /** Why a result is no longer the answer for this frozen set; null when nothing says so. */
    async function staleReason(c, set, row, newest, runs) {
        if (row.id !== newest.id) return 'There is a newer result.';
        const run = (await c.query('SELECT number, plan_id FROM verification_runs WHERE id = $1', [row.run_id])).rows[0];
        if (runs.some(r => !r.trial && Number(r.number) > Number(run.number))) return `A newer test run ended and no result could be made from it. ${RUN_AGAIN}`;
        const plan = await plans.planRow(c, run.plan_id), body = planBody(plan);
        if (!body) return 'The stored plan of this result is damaged.';
        if ((await plans.latestPlan(c, set.id)).id !== plan.id) return 'The plan has changed since.';
        return plans.staleReason(c, set, plan, body);
    }
    async function shown(c, set, row, newest, runs) {
        const body = bodyOf(row);
        return { id: row.id, number: Number(row.number), digest: row.digest, createdAt: row.created_at, damaged: body === null, staleReason: await staleReason(c, set, row, newest, runs), body };
    }

    /** Why there is no result to show, from the newest completed run. */
    async function whyNone(c, runs) {
        const last = runs.at(-1);
        if (!last) return NOT_YET;
        if (!last.trial) return { code: 'NOT_MADE', message: `Run ${last.number} ended, but no result was made from it. ${RUN_AGAIN}` };
        const lines = planBody(await plans.planRow(c, last.plan_id))?.lines ?? [], open = lines.filter(l => !l.policies.length).length;
        const why = open ? ` ${open} of ${lines.length} obligation${lines.length === 1 ? '' : 's'} ${open === 1 ? 'has' : 'have'} no policy, so the change stays INDETERMINATE.` : '';
        return { code: 'TRIAL', message: `Run ${last.number} was a trial, and a trial gives no result.${why}` };
    }

    const newestFirst = async (c, setId) => (await c.query('SELECT * FROM verification_results WHERE frozen_set_id = $1 ORDER BY number DESC', [setId])).rows;
    /** `allowed` decides whether the reader may see the set's application, before anything of the result is read. */
    async function byId(c, id, allowed) {
        const row = (await c.query('SELECT * FROM verification_results WHERE id = $1', [id])).rows[0];
        if (!row) throw new InputError('RESULT_NOT_FOUND', 'Verification result not found.', 404);
        const set = await plans.frozenSet(c, row.frozen_set_id);
        await allowed(set);
        return shown(c, set, row, (await newestFirst(c, set.id))[0], await completed(c, set.id));
    }
    const one = (resultId, session) => {
        const id = identifier(resultId, 'Verification result'), email = actorEmail(session);
        return db.transaction(c => byId(c, id, set => canRead(c, set.application_id, email)), true);
    };

    return {
        /** For the runs (verification-runs.mjs) and the pull request (pull-status.mjs): the server's own reads, for nobody's page. */
        inside: { make, facts, resultFor: (c, id) => byId(c, id, () => {}) },

        async view(setId, session) {
            const id = identifier(setId, 'Frozen set'), email = actorEmail(session);
            return db.transaction(async c => {
                const set = await plans.frozenSet(c, id);
                await canRead(c, set.application_id, email);
                const rows = await newestFirst(c, id), runs = await completed(c, id);
                const history = rows.map(row => {
                    const body = bodyOf(row);
                    return { id: row.id, number: Number(row.number), createdAt: row.created_at, damaged: body === null, disposition: body?.disposition ?? null,
                        headline: body?.headline ?? null, runNumber: body?.run.number ?? null };
                });
                return { frozenSetId: id, latest: rows[0] ? await shown(c, set, rows[0], rows[0], runs) : null, none: rows[0] ? null : await whyNone(c, runs), history };
            }, true);
        },

        one,

        /** The exact stored record with its digest. */
        async record(resultId, session) {
            const { id, digest, body } = await one(resultId, session);
            if (!body) throw new InputError('RESULT_INTEGRITY_FAILED', 'The stored result no longer matches its digest, so it cannot be downloaded.', 409);
            return { id, digest, body };
        },
    };
}
