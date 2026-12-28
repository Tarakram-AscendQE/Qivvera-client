/**
 * Verification of a frozen set, step 3: the plan (spec/verification-workflow/SPEC-verification-plan.md).
 *
 * - Made by an Author from the latest coverage check done with AI for the latest policy round. Code builds it (plan-rules.mjs);
 *   no model writes any of it. Each version is stored once with its digest and never changed; a change is the next version.
 * - Approval is by an Author, of the exact digest they saw, after both repositories' heads are read again from GitHub. If GitHub
 *   cannot be read, nothing is approved.
 * - Out of date: worked out from the stored pins when read (a newer policy round, coverage check or pull request commit), or
 *   recorded when approval found that a repository had moved. Reading never writes and never calls GitHub.
 * - Questions about tests that disagree with their obligation (test-conflicts.mjs) are part of a plan. An answer gives the next version of
 *   a plan that is not approved yet; an approved plan is not changed, and uses the answer when it is next changed or made.
 * - "Approved by the Author" is all the record says: it is not an independent approval.
 */
import { randomUUID } from 'node:crypto';
import { fields, identifier, actorEmail, InputError } from '../workflow-input.mjs';
import { githubRequester, repositoryName } from '../pr-assurance/github.mjs';
import { canonical, digestOf } from './freeze.mjs';
import { tenantSlug } from './indexing.mjs';
import { buildPlan, applyChanges, withConflicts, isAbout, blockers, PLAN_RULES_VERSION } from './plan-rules.mjs';
import { conflictsOf } from './conflict-store.mjs';
import { runProblem } from './run-rules.mjs';
import { planReadyMessage, planStaleMessage } from './notification-text.mjs';

const REQUEST_KEY = /^[A-Za-z0-9_-]{8,80}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,255}$/;
const MAX_CHANGES = 50;

const STALE = {
    rules: 'This plan was made by older rules.',
    round: 'A newer policy check was started.',
    coverage: 'Coverage was checked again.',
    pull: 'The pull request has a newer commit.',
    pullMoved: 'The pull request has a newer commit on GitHub. Evaluate it again.',
    automation: 'The automation repository has a newer commit. Check coverage again, then make a new plan.',
};
const parsed = value => { try { return JSON.parse(value); } catch { return null; } };
const conflict = (code, message) => new InputError(code, message, 409);
const stalePlan = reason => conflict('PLAN_STALE', `This plan is out of date. ${reason}`);
const requestKeyOf = input => {
    if (typeof input?.requestKey !== 'string' || !REQUEST_KEY.test(input.requestKey)) throw new InputError('INVALID_FIELD', 'requestKey: 8–80 letters, digits, - or _.');
    return input.requestKey;
};
const digestIn = input => {
    if (typeof input?.digest !== 'string' || !DIGEST.test(input.digest)) throw new InputError('INVALID_FIELD', 'digest: the digest of the plan the page showed (sha256:…).');
    return input.digest;
};

export function createVerificationPlans({ db, database, sealer, fetchFn, timeoutMs, access, canRead, iso, notify, keyMissing }) {
    async function frozenSet(c, id) {
        const row = (await c.query(`SELECT s.*, e.application_id, e.pull_number FROM frozen_obligation_sets s
            JOIN evaluations e ON e.id = s.evaluation_id WHERE s.id = $1`, [id])).rows[0];
        if (!row) throw new InputError('FROZEN_SET_NOT_FOUND', 'Frozen set not found.', 404);
        return row;
    }
    async function planRow(c, id) {
        const row = (await c.query('SELECT * FROM verification_plans WHERE id = $1', [id])).rows[0];
        if (!row) throw new InputError('PLAN_NOT_FOUND', 'Verification plan not found.', 404);
        return row;
    }
    /** One writer at a time for a set's plans: the web login may only insert, so there is no row it could lock. */
    const lock = (c, setId) => c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 14))', [`plan:${tenantSlug(database)}:${setId}`]);

    const latestRound = async (c, setId) =>
        (await c.query('SELECT id, status, policies_commit FROM policy_mapping_rounds WHERE frozen_set_id = $1 ORDER BY round DESC LIMIT 1', [setId])).rows[0];
    /** The newest check a plan can be made from: done, with AI, for this round. A later failed or no-AI check does not hide it. */
    const usableCheck = async (c, setId, roundId) => (roundId ? (await c.query(`SELECT * FROM coverage_checks WHERE frozen_set_id = $1 AND mapping_round_id = $2
        AND status = 'DONE' AND model IS NOT NULL ORDER BY number DESC LIMIT 1`, [setId, roundId])).rows[0] : undefined);
    const latestPlan = async (c, setId) => (await c.query('SELECT * FROM verification_plans WHERE frozen_set_id = $1 ORDER BY version DESC LIMIT 1', [setId])).rows[0];
    const approvalOf = async (c, planId) => (await c.query('SELECT * FROM verification_plan_approvals WHERE plan_id = $1', [planId])).rows[0];

    const newerCommit = async (c, set) => (await c.query(`SELECT 1 FROM evaluations e WHERE e.application_id = $1 AND e.pull_number = $2 AND e.head_sha <> $3
        AND e.created_at > (SELECT created_at FROM evaluations WHERE id = $4) LIMIT 1`, [set.application_id, set.pull_number, set.head_sha, set.evaluation_id])).rows.length > 0;

    /** Why this coverage check can give no current plan. A pull request that moved on GitHub rules out every check of the set: it is frozen for the old commit. */
    async function outdated(c, set, checkId) {
        if (await newerCommit(c, set)) return STALE.pull;
        return (await c.query(`SELECT f.reason FROM verification_plan_findings f JOIN verification_plans p ON p.id = f.plan_id
            WHERE p.frozen_set_id = $1 AND (p.coverage_check_id = $2 OR f.reason = $3) ORDER BY f.found_at LIMIT 1`, [set.id, checkId, STALE.pullMoved])).rows[0]?.reason ?? null;
    }

    /** Why this version is out of date, from what is stored; null when nothing says so. */
    async function staleReason(c, set, plan, body) {
        const found = (await c.query('SELECT reason FROM verification_plan_findings WHERE plan_id = $1', [plan.id])).rows[0];
        if (found) return found.reason;
        if (body.rules !== PLAN_RULES_VERSION) return STALE.rules;
        const round = await latestRound(c, set.id);
        if (round?.id !== plan.mapping_round_id) return STALE.round;
        if ((await usableCheck(c, set.id, round.id))?.id !== plan.coverage_check_id) return STALE.coverage;
        return (await newerCommit(c, set)) ? STALE.pull : null;
    }

    function bodyOf(plan) {
        const body = parsed(plan.body);
        if (!body || digestOf(body) !== plan.digest) throw conflict('PLAN_INTEGRITY_FAILED', 'The stored plan no longer matches its digest, so it cannot be used.');
        return body;
    }

    const testList = async (c, plan) => parsed((await c.query('SELECT test_list FROM coverage_checks WHERE id = $1', [plan.coverage_check_id])).rows[0].test_list);
    /** The plan's content with the questions about its tests as they stand now: the stored content when nothing new was found or answered. */
    const current = async (c, plan, body) => withConflicts(body, await conflictsOf(c, plan.frozen_set_id), { testList: await testList(c, plan) });

    async function planView(c, set, plan) {
        const body = bodyOf(plan), approval = await approvalOf(c, plan.id);
        const check = (await c.query('SELECT automation_repository FROM coverage_checks WHERE id = $1', [plan.coverage_check_id])).rows[0];
        const blocked = approval ? [] : blockers(await current(c, plan, body));
        return { id: plan.id, frozenSetId: plan.frozen_set_id, version: Number(plan.version), digest: plan.digest, body, automationRepository: check.automation_repository, createdBy: plan.created_by,
            createdAt: plan.created_at, approval: approval ? { approvedBy: approval.approved_by, approvedAt: approval.approved_at, headSha: approval.head_sha,
                automationCommit: approval.automation_commit } : null,
            staleReason: await staleReason(c, set, plan, body), blockers: blocked, runProblem: runProblem(body) };
    }
    const viewById = planId => db.transaction(async c => {
        const plan = await planRow(c, planId);
        return planView(c, await frozenSet(c, plan.frozen_set_id), plan);
    }, true);

    function frozenBody(set) {
        const body = parsed(set.body);
        if (!body || digestOf(body) !== set.digest) throw conflict('SET_INTEGRITY_FAILED', 'The stored frozen set no longer matches its digest, so it cannot be verified.');
        return body;
    }

    async function insert(c, { set, version, checkId, roundId, body, requestKey, email }) {
        const id = randomUUID(), text = canonical(body);
        await c.query(`INSERT INTO verification_plans (id, frozen_set_id, version, coverage_check_id, mapping_round_id, body, digest, request_key, created_by, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [id, set.id, version, checkId, roundId, text, digestOf(body), requestKey, email, iso()]);
        return id;
    }

    async function replayed(c, setId, requestKey, email) {
        const again = (await c.query('SELECT id, created_by FROM verification_plans WHERE frozen_set_id = $1 AND request_key = $2', [setId, requestKey])).rows[0];
        if (again && again.created_by !== email) throw conflict('REQUEST_KEY_REUSED', 'This request key was already used by someone else. Reload the page.');
        return again?.id;
    }

    /** The links the Author confirmed in this round, with what each policy names. */
    const confirmedPolicies = async (c, roundId) => (await c.query(`SELECT p.obligation_id, s.policy_id, s.policy_obligation_id, s.verifier, s.check_name, s.severity
        FROM policy_mapping_proposals p JOIN policy_mapping_decisions d ON d.proposal_id = p.id AND d.action = 'CONFIRM'
        JOIN policy_mapping_policies s ON s.round_id = p.round_id AND s.label = p.policy_label
        WHERE p.round_id = $1 ORDER BY p.obligation_id, substring(s.label from 2)::int`, [roundId])).rows.map(r => ({
        obligationId: r.obligation_id, policyId: r.policy_id, policyObligationId: r.policy_obligation_id, verifier: r.verifier, check: r.check_name, severity: r.severity }));

    function coverageItems(rows) {
        return rows.map(r => ({ obligationId: r.obligation_id, obligationVersion: Number(r.obligation_version), scriptStatus: r.script_status,
            scriptReason: r.script_reason, caseStatus: r.case_status, caseReason: r.case_reason, matches: parsed(r.matches) ?? [] }));
    }

    /** The integrations and branch approval reads GitHub with. */
    async function repositories(c, applicationId) {
        const one = async (kind, name) => {
            const row = (await c.query('SELECT config, secret_ciphertext, key_id FROM application_integrations WHERE application_id = $1 AND kind = $2',
                [applicationId, kind])).rows[0];
            if (!row) throw conflict(`${kind}_NOT_CONFIGURED`, `This application has no ${name} repository, so its latest commit cannot be read.`);
            return { kind, config: JSON.parse(row.config), sealed: { ciphertext: row.secret_ciphertext, keyId: row.key_id } };
        };
        return { development: await one('GITHUB_DEVELOPMENT', 'development'), automation: await one('GITHUB_AUTOMATION', 'automation') };
    }

    async function heads(applicationId, pullNumber, { development, automation }) {
        if (!sealer) throw keyMissing();
        const read = async (integration, path, permission) => {
            const token = sealer.open(integration.sealed, applicationId, integration.kind);
            const call = githubRequester({ token, fetchFn, timeoutMs });
            return call('GET', `${repositoryName(integration.config.repository).path}${path}`, { permission });
        };
        const branch = automation.config.defaultBranch;
        if (typeof branch !== 'string' || !BRANCH.test(branch) || branch.includes('..')) throw conflict('AUTOMATION_NOT_CONFIGURED', 'The automation repository has no usable default branch.');
        const head = (await read(development, `/pulls/${Number(pullNumber)}`, 'Pull requests: read'))?.head?.sha;
        const commit = (await read(automation, `/git/ref/heads/${branch}`, 'Contents: read'))?.object?.sha;
        if (!SHA.test(head ?? '') || !SHA.test(commit ?? '')) throw new InputError('GITHUB_INVALID_RESPONSE', 'GitHub did not return the latest commits.', 502);
        return { head, commit };
    }

    /** Records that a repository moved on since the plan was made, and tells the Authors. Returns the reason, or null when neither did. */
    async function recordMoved(c, { set, plan, body, now, email }) {
        const moved = now.head !== body.pins.headSha ? STALE.pullMoved : now.commit !== body.pins.automationCommit ? STALE.automation : null;
        if (!moved) return null;
        await c.query('INSERT INTO verification_plan_findings (plan_id, reason, found_by, found_at) VALUES ($1, $2, $3, $4)', [plan.id, moved, email, iso()]);
        await notify(c, set.application_id, { role: 'AUTHOR' }, 'PLAN_STALE', set.id, planStaleMessage({ pull: Number(set.pull_number), reason: moved }), null);
        return moved;
    }

    /** Writes what a new answer changes as the next version, when the latest plan is up to date and not approved. The caller holds the set's lock. */
    async function follow(c, set, email) {
        const plan = await latestPlan(c, set.id);
        if (!plan || (await approvalOf(c, plan.id))) return;
        const body = bodyOf(plan);
        if (await staleReason(c, set, plan, body)) return;
        const next = await current(c, plan, body);
        if (digestOf(next) !== plan.digest) await insert(c, { set, version: Number(plan.version) + 1, checkId: plan.coverage_check_id, roundId: plan.mapping_round_id, body: next, requestKey: randomUUID(), email });
    }

    return {
        /** What running a plan (verification-runs.mjs), its result and the questions about its tests need from here. */
        inside: { frozenSet, planRow, lock, latestPlan, approvalOf, bodyOf, staleReason, stalePlan, repositories, heads, recordMoved, follow },

        async view(setId, session) {
            const email = actorEmail(session), id = identifier(setId, 'Frozen set');
            return db.transaction(async c => {
                const set = await frozenSet(c, id);
                const app = await canRead(c, set.application_id, email);
                const author = app.roles.includes('AUTHOR') && !app.archived;
                const round = await latestRound(c, id), check = await usableCheck(c, id, round?.id), plan = await latestPlan(c, id);
                const shown = plan ? await planView(c, set, plan) : null;
                const history = (await c.query(`SELECT p.id, p.version, p.digest, p.created_by, p.created_at, a.approved_by, a.approved_at FROM verification_plans p
                    LEFT JOIN verification_plan_approvals a ON a.plan_id = p.id WHERE p.frozen_set_id = $1 ORDER BY p.version DESC`, [id])).rows
                    .map(r => ({ id: r.id, version: Number(r.version), digest: r.digest, createdBy: r.created_by, createdAt: r.created_at, approvedBy: r.approved_by, approvedAt: r.approved_at }));
                // Why no plan can be made now, when none from the usable check exists.
                let makeBlocked = null;
                const dead = check ? await outdated(c, set, check.id) : null;
                if (!check) makeBlocked = { code: 'NO_COVERAGE_CHECK', message: 'Check test coverage with AI first.' };
                else if (check.test_list === null) makeBlocked = { code: 'TEST_LIST_NOT_RECORDED', message: 'This coverage check kept no list of the tests. Check coverage again, then make the plan.' };
                else if (dead) makeBlocked = { code: 'PLAN_STALE', message: dead };
                const fromCheck = plan && check && plan.coverage_check_id === check.id && !shown.staleReason;
                const canChange = !!shown && author && !shown.staleReason, commit = shown?.body.pins.automationCommit ?? check?.automation_commit;
                return { frozenSetId: id, coverageCheckId: check?.id ?? null, makeBlocked, canMake: author && !makeBlocked && !fromCheck, canChange,
                    canApprove: canChange && !shown.approval && !shown.blockers.length, plan: shown, history,
                    canAnswer: author, conflicts: (await conflictsOf(c, id)).filter(q => isAbout(q, commit)),
                    tests: canChange ? await testList(c, plan) : null };
            }, true);
        },

        async make(setId, input, session) {
            const email = actorEmail(session), id = identifier(setId, 'Frozen set');
            const made = await db.transaction(async c => {
                const set = await frozenSet(c, id);
                await access(c, set.application_id, email, 'AUTHOR', 'make a verification plan');
                fields(input ?? {}, ['requestKey', 'coverageCheckId']);
                const requestKey = requestKeyOf(input);
                await lock(c, id);
                const again = await replayed(c, id, requestKey, email);
                if (again) return { planId: again, replayed: true };
                const body = frozenBody(set);
                const round = await latestRound(c, id), check = await usableCheck(c, id, round?.id);
                if (!check) throw conflict('NO_COVERAGE_CHECK', 'Check test coverage with AI first.');
                if (input.coverageCheckId !== check.id) throw conflict('COVERAGE_CHANGED', 'Coverage was checked again. Reload the page.');
                const dead = await outdated(c, set, check.id);
                if (dead) throw stalePlan(dead);
                const last = await latestPlan(c, id);
                if (last?.coverage_check_id === check.id && !(await staleReason(c, set, last, bodyOf(last))))
                    throw conflict('PLAN_EXISTS', 'A plan from this coverage check already exists. Change that one.');
                const obligations = (Array.isArray(body.obligations) ? body.obligations : []).filter(o => o?.decision === 'ACCEPTED')
                    .map(o => ({ id: o.id, version: o.version, title: o.title ?? '', statement: o.statement,
                        apis: (Array.isArray(o.affectedApis) ? o.affectedApis : []).filter(v => typeof v === 'string') }));
                const items = coverageItems((await c.query('SELECT * FROM coverage_items WHERE check_id = $1', [check.id])).rows);
                const conflicts = await conflictsOf(c, id), tests = parsed(check.test_list);
                const plan = withConflicts(buildPlan({ pins: { frozenSetId: id, frozenSetDigest: set.digest, mappingRoundId: round.id, coverageCheckId: check.id,
                    headSha: set.head_sha, automationCommit: check.automation_commit, policiesCommit: round.policies_commit },
                    trial: check.trial, obligations, items, testList: tests, policies: await confirmedPolicies(c, round.id), caseNote: check.case_note }), conflicts, { testList: tests });
                const planId = await insert(c, { set, version: Number(last?.version ?? 0) + 1, checkId: check.id, roundId: round.id, body: plan, requestKey, email });
                const count = action => plan.lines.filter(l => l.action === action).length;
                await notify(c, set.application_id, { role: 'AUTHOR' }, 'PLAN_READY', id, planReadyMessage({ pull: Number(set.pull_number), trial: plan.trial,
                    run: count('RUN'), update: count('UPDATE'), write: count('WRITE'), gap: count('GAP'), undecided: count('UNDECIDED'),
                    questions: plan.lines.flatMap(l => l.conflicts).filter(q => !q.answer).length }), email);
                return { planId, replayed: false };
            });
            return { replayed: made.replayed, plan: await viewById(made.planId) };
        },

        async change(planId, input, session) {
            const email = actorEmail(session), id = identifier(planId, 'Verification plan');
            const made = await db.transaction(async c => {
                const plan = await planRow(c, id), set = await frozenSet(c, plan.frozen_set_id);
                await access(c, set.application_id, email, 'AUTHOR', 'change a verification plan');
                fields(input ?? {}, ['requestKey', 'digest', 'changes']);
                const requestKey = requestKeyOf(input), digest = digestIn(input);
                await lock(c, set.id);
                const again = await replayed(c, set.id, requestKey, email);
                if (again) return { planId: again, replayed: true };
                const last = await latestPlan(c, set.id);
                if (last.id !== plan.id || plan.digest !== digest) throw conflict('PLAN_CHANGED', 'The plan has a newer version than the page showed. Reload the page.');
                const body = bodyOf(plan), reason = await staleReason(c, set, plan, body);
                if (reason) throw stalePlan(reason);
                if (!Array.isArray(input.changes) || input.changes.length > MAX_CHANGES) throw new InputError('INVALID_FIELD', `changes: 1–${MAX_CHANGES} changes.`);
                const next = applyChanges(await current(c, plan, body), input.changes, { email, testList: await testList(c, plan) });
                return { planId: await insert(c, { set, version: Number(plan.version) + 1, checkId: plan.coverage_check_id, roundId: plan.mapping_round_id,
                    body: next, requestKey, email }), replayed: false };
            });
            return { replayed: made.replayed, plan: await viewById(made.planId) };
        },

        async approve(planId, input, session) {
            const email = actorEmail(session), id = identifier(planId, 'Verification plan');
            /** Everything that must hold to approve, from the database; run again after GitHub was read. */
            async function approvable(c) {
                const plan = await planRow(c, id), set = await frozenSet(c, plan.frozen_set_id);
                await access(c, set.application_id, email, 'AUTHOR', 'approve a verification plan');
                fields(input ?? {}, ['digest']);
                const digest = digestIn(input);
                await lock(c, set.id);
                const last = await latestPlan(c, set.id);
                if (last.id !== plan.id || plan.digest !== digest) throw conflict('PLAN_CHANGED', 'The plan has a newer version than the page showed. Reload the page.');
                const body = bodyOf(plan);
                if (await approvalOf(c, id)) return { done: true };
                const reason = await staleReason(c, set, plan, body);
                if (reason) throw stalePlan(reason);
                const now = await current(c, plan, body), blocked = blockers(now);
                if (blocked.length) throw conflict('PLAN_BLOCKED', blocked.map(b => b.message).join(' '));
                if (digestOf(now) !== plan.digest) throw conflict('PLAN_CHANGED', 'A question about one of its tests was answered since. Change the plan, then approve the new version.');
                frozenBody(set);
                return { plan, set, body };
            }
            const before = await db.transaction(async c => {
                const ready = await approvable(c);
                return ready.done ? ready : { ...ready, repositories: await repositories(c, ready.set.application_id) };
            });
            if (before.done) return { replayed: true, plan: await viewById(id) };
            // Outside any transaction: GitHub may be slow, and a failure here must approve nothing.
            const now = await heads(before.set.application_id, before.set.pull_number, before.repositories);
            const outcome = await db.transaction(async c => {
                const ready = await approvable(c);
                if (ready.done) return { replayed: true };
                const moved = await recordMoved(c, { ...ready, now, email });
                if (moved) return { moved };       // committed first, so the finding is kept
                await c.query(`INSERT INTO verification_plan_approvals (plan_id, digest, head_sha, automation_commit, approved_by, approved_at)
                    VALUES ($1, $2, $3, $4, $5, $6)`, [id, ready.plan.digest, now.head, now.commit, email, iso()]);
                return { replayed: false };
            });
            if (outcome.moved) throw stalePlan(outcome.moved);
            return { replayed: outcome.replayed, plan: await viewById(id) };
        },
    };
}
