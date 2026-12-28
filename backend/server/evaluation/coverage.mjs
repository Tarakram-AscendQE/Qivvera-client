/**
 * Verification of a frozen set, step 2: test coverage (spec/verification-workflow/SPEC-test-coverage.md).
 *
 * - Start (an Author on the application), after the latest policy-mapping round was submitted: PASSED for a normal check;
 *   STOPPED only as a trial the Author asks for (D8, D23). One running check per set; the same request key is the same check.
 * - The agents service is asked once, with the accepted obligations, the automation repository to read, and the Xray tests
 *   from the index (or why they were not read). With aiConfirmed the Author's confirmation is recorded and only then is the
 *   model's key sent; it covers the obligations with the words of their linked policies, the automation repository's test code
 *   and the Xray test cases.
 * - Save and fail are what the agents service posts back (P-32). Node checks every rule it can again: one item for each
 *   accepted obligation, statuses that agree with their matches, Xray quotes copied exactly from the stored test, and
 *   nothing called missing from a source that was not read. One wrong item refuses the whole save.
 * - A test script that contradicts its obligation (CONFLICT) is kept as a question to the Author (conflict-store.mjs), with the text it
 *   contradicts, which must be copied exactly from the obligation or a policy linked to it.
 * - A check RUNNING for more than 60 minutes has timed out. Reading never writes.
 * - Model text is data. It never supplies a role, a decision, evidence or a disposition; the Author confirms coverage later,
 *   by approving the plan.
 */
import { randomUUID } from 'node:crypto';
import { fields, identifier, actorEmail, InputError } from '../workflow-input.mjs';
import { digestOf } from './freeze.mjs';
import { tenantSlug } from './indexing.mjs';
import { string, list, matching, oneOf, ids } from './agents-store.mjs';
import { keepConflicts, linkedPolicies } from './conflict-store.mjs';
import { coverageReadyMessage, coverageFailedMessage, conflictFoundMessage } from './notification-text.mjs';

const REQUEST_KEY = /^[A-Za-z0-9_-]{8,80}$/;
const SHA = /^[0-9a-f]{40}$/;
const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,9}$/;
const MODIFIERS = ['', 'skip', 'fixme', 'fail'];
const MAX_LISTED_TESTS = 5000;
const STATUSES = ['COVERED', 'NEEDS_UPDATE', 'MISSING', 'NOT_CONFIRMED', 'NOT_CHECKED'];
const MAX_CASES = 2000, MAX_MATCHES = 80;
/** Codes the server writes itself; the agents service may not claim them. */
const SERVER_CODES = ['AGENTS_UNAVAILABLE', 'CHECK_TIMED_OUT'];
export const COVERAGE_TIMEOUT_MS = 60 * 60 * 1000;
export const checkTimedOut = (check, now = Date.now()) => check.status === 'RUNNING' && Date.parse(check.started_at) + COVERAGE_TIMEOUT_MS < now;
const TIMED_OUT_MESSAGE = 'The agents service gave no answer for 60 minutes, so the coverage check ended. Start it again.';

const invalid = (code, message) => new InputError(code, message, 400);
const parsed = value => { try { return JSON.parse(value); } catch { return null; } };
const strings = value => (Array.isArray(value) ? value.filter(v => typeof v === 'string') : []);

/** The content of a frozen set's row, which must still match its digest. */
export function intactBody(row) {
    const body = parsed(row.body);
    if (!body || digestOf(body) !== row.digest)
        throw new InputError('SET_INTEGRITY_FAILED', 'The stored frozen set no longer matches its digest, so it cannot be verified.', 409);
    return body;
}

/** The model the evaluation of this frozen set used, or null. */
export const modelOf = body => (typeof body?.model === 'string' && MODEL_NAME.test(body.model) ? body.model : null);

export async function integrationOf(c, applicationId, kind) {
    const row = (await c.query('SELECT config, secret_ciphertext, key_id FROM application_integrations WHERE application_id = $1 AND kind = $2',
        [applicationId, kind])).rows[0];
    return row ? { config: JSON.parse(row.config), sealed: { ciphertext: row.secret_ciphertext, keyId: row.key_id } } : null;
}

/**
 * The accepted obligations as the analyst reads them: as frozen, with the Jira keys their facts cite and the words of the policies the
 * Author linked to them (`linked`: linkedPolicies in conflict-store.mjs).
 */
export function obligationsToCheck(body, linked) {
    const found = (Array.isArray(body?.obligations) ? body.obligations : []).filter(o => o?.decision === 'ACCEPTED');
    if (!found.length) throw new InputError('NOTHING_TO_VERIFY', 'No obligation of this frozen set was accepted, so there is nothing to verify.', 409);
    return found.map(o => ({ id: o.id, version: o.version, title: o.title ?? '', statement: o.statement,
        acceptanceCriteria: strings(o.acceptanceCriteria), apis: strings(o.affectedApis),
        jiraKeys: [...new Set((o.facts ?? []).flatMap(f => f?.citations ?? [])
            .filter(x => x?.evidenceKind === 'JIRA_ISSUE' && ISSUE_KEY.test(x.externalRef ?? '')).map(x => x.externalRef))].sort(),
        policies: (linked.get(o.id) ?? []).map(p => p.statement) }));
}

export function createCoverage({ db, database, sealer, agents, access, canRead, iso, notify, keyMissing }) {
    async function frozenSet(c, id) {
        const row = (await c.query(`SELECT s.*, e.application_id, e.pull_number FROM frozen_obligation_sets s
            JOIN evaluations e ON e.id = s.evaluation_id WHERE s.id = $1`, [id])).rows[0];
        if (!row) throw new InputError('FROZEN_SET_NOT_FOUND', 'Frozen set not found.', 404);
        return row;
    }

    const latestRound = async (c, setId) => (await c.query('SELECT id, round, status FROM policy_mapping_rounds WHERE frozen_set_id = $1 ORDER BY round DESC LIMIT 1', [setId])).rows[0];

    /**
     * The application's Xray tests as last indexed, or why they cannot be read. `note` is null only after a finished index:
     * without it, no obligation can be called missing its test case.
     */
    async function xrayCases(c, applicationId) {
        const none = note => ({ note, cases: [] });
        if (!await integrationOf(c, applicationId, 'XRAY')) return none('The application has no Xray connection.');
        const last = (await c.query(`SELECT status, failure_code FROM index_runs WHERE application_id = $1 AND target = 'XRAY'
            ORDER BY started_at DESC LIMIT 1`, [applicationId])).rows[0];
        if (!last) return none('The Xray tests have not been indexed yet. Use Index now.');
        await c.query(`INSERT INTO rag_scopes (pid, application_id, evaluation_id, set_at) VALUES (pg_backend_pid(), $1, NULL, $2)
            ON CONFLICT (pid) DO UPDATE SET application_id = EXCLUDED.application_id, evaluation_id = NULL, set_at = EXCLUDED.set_at`, [applicationId, iso()]);
        const rows = (await c.query(`SELECT test_key, summary, steps, linked_issue_keys, test_updated FROM rag_xray_tests
            WHERE application_id = $1 ORDER BY test_key LIMIT ${MAX_CASES + 1}`, [applicationId])).rows;
        await c.query('DELETE FROM rag_scopes WHERE pid = pg_backend_pid()');
        if (rows.length > MAX_CASES) return none(`There are more than ${MAX_CASES} Xray tests, more than one check reads.`);
        const cases = rows.map(r => ({ key: r.test_key, summary: r.summary, steps: r.steps, linkedIssueKeys: r.linked_issue_keys, updated: r.test_updated }));
        return { note: last.status === 'DONE' ? null : 'The last Xray index did not finish, so some tests may be missing. Use Index now.', cases };
    }

    function itemView(row) {
        return { obligationId: row.obligation_id, obligationVersion: Number(row.obligation_version), scriptStatus: row.script_status,
            scriptReason: row.script_reason, caseStatus: row.case_status, caseReason: row.case_reason, matches: parsed(row.matches) ?? [] };
    }

    function checkView(r, items, latestRoundId) {
        return { id: r.id, frozenSetId: r.frozen_set_id, number: Number(r.number), roundId: r.mapping_round_id, outOfDate: r.mapping_round_id !== latestRoundId,
            trial: r.trial, status: r.status, timedOut: checkTimedOut(r), automationRepository: r.automation_repository,
            automationCommit: r.automation_commit, automationTests: r.automation_tests === null ? null : Number(r.automation_tests),
            caseNote: r.case_note, caseTotal: Number(r.case_total), aiConfirmed: r.ai_consent_id !== null, model: r.model, note: r.note,
            failureCode: r.failure_code, failureMessage: r.failure_message, startedBy: r.started_by, startedAt: r.started_at, finishedAt: r.finished_at,
            items: items.filter(i => i.check_id === r.id).map(itemView) };
    }

    async function checkById(id) {
        return db.transaction(async c => {
            const row = (await c.query('SELECT * FROM coverage_checks WHERE id = $1', [id])).rows[0];
            const items = (await c.query('SELECT * FROM coverage_items WHERE check_id = $1 ORDER BY obligation_id', [id])).rows;
            return checkView(row, items, (await latestRound(c, row.frozen_set_id))?.id);
        }, true);
    }

    function startInput(input) {
        fields(input ?? {}, ['requestKey', 'roundId', 'aiConfirmed', 'trial']);
        if (typeof input.requestKey !== 'string' || !REQUEST_KEY.test(input.requestKey))
            throw new InputError('INVALID_FIELD', 'requestKey: 8–80 letters, digits, - or _.');
        if (typeof input.aiConfirmed !== 'boolean') throw new InputError('INVALID_FIELD', 'aiConfirmed: true to send the obligations and tests to the model, false to list candidates only.');
        if (typeof input.trial !== 'boolean') throw new InputError('INVALID_FIELD', 'trial: true only to check coverage while an obligation has no policy.');
        if (typeof input.roundId !== 'string' || input.roundId.length > 64) throw new InputError('INVALID_FIELD', 'roundId: the verification round the page showed.');
        return { requestKey: input.requestKey, aiConfirmed: input.aiConfirmed, trial: input.trial, roundId: input.roundId };
    }

    async function end(c, check, code, message, at) {
        await c.query("UPDATE coverage_checks SET status = 'FAILED', failure_code = $2, failure_message = $3, finished_at = $4 WHERE id = $1",
            [check.id, code, message, at]);
        await tell(c, check, 'COVERAGE_FAILED', coverageFailedMessage({ pull: Number(check.pull_number), reason: message }), at);
    }

    /** A notice to the Author who started the check, while they still hold a role on the application. */
    async function tell(c, check, kind, message, at) {
        const starter = (await c.query(`SELECT DISTINCT u.id FROM workspace_users u JOIN application_roles r ON r.user_id = u.id
            WHERE u.email = $1 AND u.status = 'ACTIVE' AND r.application_id = $2`, [check.started_by, check.application_id])).rows[0];
        if (starter)
            await c.query('INSERT INTO notifications (id, user_id, application_id, kind, ref, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
                [randomUUID(), starter.id, check.application_id, kind, check.frozen_set_id, message, at]);
    }

    function served(input, allowed) {
        fields(input ?? {}, ['tenant', ...allowed]);
        if (input.tenant !== tenantSlug(database)) throw new InputError('TENANT_MISMATCH', 'This server does not serve that tenant.', 409);
        return input;
    }

    /** Runs `work` on a RUNNING check under its row lock. A timed-out one is ended first, and the late result refused. */
    async function onRunningCheck(checkId, work) {
        const outcome = await db.transaction(async c => {
            const check = (await c.query(`SELECT k.*, e.application_id, e.pull_number, a.model AS consent_model FROM coverage_checks k
                JOIN frozen_obligation_sets s ON s.id = k.frozen_set_id JOIN evaluations e ON e.id = s.evaluation_id
                LEFT JOIN ai_processing_consents a ON a.id = k.ai_consent_id WHERE k.id = $1 FOR UPDATE OF k`, [checkId])).rows[0];
            if (!check) throw new InputError('CHECK_NOT_FOUND', 'Coverage check not found.', 404);
            if (check.status !== 'RUNNING') throw new InputError('CHECK_NOT_RUNNING', 'This coverage check has ended; its results were already recorded.', 409);
            if (checkTimedOut(check)) { await end(c, check, 'CHECK_TIMED_OUT', TIMED_OUT_MESSAGE, iso()); return { timedOut: true }; }
            return { result: await work(c, check) };
        });
        if (outcome.timedOut) throw new InputError('CHECK_TIMED_OUT', 'This check had no answer for 60 minutes and has ended; its result is refused.', 409);
        return outcome.result;
    }

    function matchInput(m, name) {
        const source = oneOf(m?.source, `${name}.source`, ['SCRIPT', 'CASE']);
        const own = source === 'SCRIPT' ? ['path', 'title', 'startLine', 'endLine', 'modifier'] : ['key', 'summary', 'updated'];
        const conflict = m.verdict === 'CONFLICT';
        fields(m, ['source', 'candidate', 'verdict', 'quote', 'reason', ...own, ...(conflict ? ['obligationQuote'] : [])]);
        const candidate = list(m.candidate, `${name}.candidate`, 10, (v, n) => string(v, n, 500));
        const verdict = m.verdict === null ? null : oneOf(m.verdict, `${name}.verdict`, ['COVERS', 'PARTIAL', 'CONFLICT']);
        if (verdict === null && (m.quote !== null || m.reason !== null)) throw invalid('INVALID_FIELD', `${name}: a candidate with no verdict has no quote or reason.`);
        const quote = verdict === null ? null : string(m.quote, `${name}.quote`, 500);
        const reason = verdict === null ? null : string(m.reason, `${name}.reason`, 500);
        const against = conflict ? { obligationQuote: string(m.obligationQuote, `${name}.obligationQuote`, 500) } : {};
        if (source === 'CASE')
            return { source, key: matching(m.key, `${name}.key`, ISSUE_KEY), summary: typeof m.summary === 'string' ? m.summary.slice(0, 500) : '',
                updated: m.updated === null ? null : string(m.updated, `${name}.updated`, 60), candidate, verdict, quote, reason, ...against };
        const line = (v, n) => { if (!Number.isSafeInteger(v) || v < 1) throw invalid('INVALID_FIELD', `${n}: a line number.`); return v; };
        if (!MODIFIERS.includes(m.modifier)) throw invalid('INVALID_FIELD', `${name}.modifier is not valid.`);
        return { source, path: string(m.path, `${name}.path`, 500), title: string(m.title, `${name}.title`, 500), startLine: line(m.startLine, `${name}.startLine`),
            endLine: line(m.endLine, `${name}.endLine`), modifier: m.modifier, candidate, verdict, quote, reason, ...against };
    }

    function listedTest(t, name) {
        fields(t, ['path', 'title', 'fullTitle', 'startLine', 'endLine', 'modifier']);
        const line = (v, n) => { if (!Number.isSafeInteger(v) || v < 1) throw invalid('INVALID_FIELD', `${n}: a line number.`); return v; };
        if (!MODIFIERS.includes(t.modifier)) throw invalid('INVALID_FIELD', `${name}.modifier is not valid.`);
        return { path: string(t.path, `${name}.path`, 500), title: string(t.title, `${name}.title`, 500), fullTitle: string(t.fullTitle, `${name}.fullTitle`, 500),
            startLine: line(t.startLine, `${name}.startLine`), endLine: line(t.endLine, `${name}.endLine`), modifier: t.modifier };
    }

    /** Every test the check read, or null (too many to list). A list must be whole and hold every test a match names. */
    function testList(input, items) {
        if (input.testList === undefined || input.testList === null) return null;
        const found = list(input.testList, 'testList', MAX_LISTED_TESTS, listedTest);
        const places = new Set(found.map(t => `${t.startLine} ${t.path}`));
        if (found.length !== input.tests || items.some(i => i.matches.some(m => m.source === 'SCRIPT' && !places.has(`${m.startLine} ${m.path}`))))
            throw invalid('TEST_LIST_MISMATCH', 'testList: every test that was read, including each one a match names.');
        return found;
    }

    function saveInput(input) {
        served(input, ['commit', 'model', 'note', 'tests', 'testList', 'items']);
        const tests = input.tests;
        if (!Number.isSafeInteger(tests) || tests < 0 || tests > 1000000) throw invalid('INVALID_FIELD', 'tests: how many tests were read.');
        const items = list(input.items, 'items', 5000, (item, name) => {
            fields(item, ['obligationId', 'obligationVersion', 'scriptStatus', 'scriptReason', 'caseStatus', 'caseReason', 'matches']);
            if (!Number.isSafeInteger(item.obligationVersion) || item.obligationVersion < 1) throw invalid('INVALID_FIELD', `${name}.obligationVersion: a whole number from 1.`);
            const reason = (v, n) => (v === '' ? '' : string(v, n, 500));
            return { obligationId: ids([item.obligationId], `${name}.obligationId`, 1)[0], obligationVersion: item.obligationVersion,
                scriptStatus: oneOf(item.scriptStatus, `${name}.scriptStatus`, STATUSES), scriptReason: reason(item.scriptReason, `${name}.scriptReason`),
                caseStatus: oneOf(item.caseStatus, `${name}.caseStatus`, STATUSES), caseReason: reason(item.caseReason, `${name}.caseReason`),
                matches: list(item.matches, `${name}.matches`, MAX_MATCHES, matchInput) };
        });
        return { commit: matching(input.commit, 'commit', SHA), model: matching(input.model, 'model', MODEL_NAME, { optional: true }),
            note: string(input.note, 'note', 500, { optional: true }), tests, testList: testList(input, items), items };
    }

    /** A status must agree with the matches behind it, and nothing is missing from a source that was not read. */
    function checkStatus(item, source, status, { model, caseNote }) {
        const judged = item.matches.filter(m => m.source === source && m.verdict !== null);
        const covers = judged.some(m => m.verdict === 'COVERS' && !m.modifier);
        const ok = status === 'COVERED' ? covers
            : status === 'NEEDS_UPDATE' ? judged.length > 0 && !covers
            : judged.length === 0 && (status === 'NOT_CHECKED' || (status === 'MISSING' ? model !== null && !(source === 'CASE' && caseNote !== null) : model === null));
        if (!ok) throw invalid('STATUS_MISMATCH', `A ${source.toLowerCase()} status of ${status} does not agree with what was found.`);
    }

    return {
        async start(setId, input, session) {
            const email = actorEmail(session), id = identifier(setId, 'Frozen set');
            let prepared;
            try {
                prepared = await db.transaction(async c => {
                    const row = await frozenSet(c, id);
                    await access(c, row.application_id, email, 'AUTHOR', 'check test coverage');
                    const wanted = startInput(input);
                    const checks = (await c.query('SELECT * FROM coverage_checks WHERE frozen_set_id = $1 ORDER BY number FOR UPDATE', [id])).rows;
                    const again = checks.find(k => k.request_key === wanted.requestKey);
                    if (again) {
                        if (again.started_by !== email) throw new InputError('REQUEST_KEY_REUSED', 'This request key was already used by someone else. Reload the page.', 409);
                        return { replay: again.id };
                    }
                    const body = intactBody(row);
                    const round = await latestRound(c, id);
                    if (!round || !['PASSED', 'STOPPED'].includes(round.status))
                        throw new InputError('POLICY_CHECK_NOT_FINISHED', 'Submit the policy check first.', 409);
                    if (round.id !== wanted.roundId) throw new InputError('ROUND_CHANGED', 'The policy check has moved on. Reload the page.', 409);
                    if (round.status === 'STOPPED' && !wanted.trial)
                        throw new InputError('TRIAL_REQUIRED', 'Some obligations have no policy, so coverage can be checked only as a trial.', 409);
                    if (round.status === 'PASSED' && wanted.trial)
                        throw new InputError('NOT_A_TRIAL', 'The policy check passed, so this is not a trial. Reload the page.', 409);
                    const running = checks.find(k => k.status === 'RUNNING');
                    if (running && !checkTimedOut(running)) throw new InputError('CHECK_RUNNING', 'A coverage check of this set is still running.', 409);
                    const obligations = obligationsToCheck(body, await linkedPolicies(c, round.id));
                    const automation = await integrationOf(c, row.application_id, 'GITHUB_AUTOMATION');
                    if (!automation) throw new InputError('AUTOMATION_NOT_CONFIGURED', 'This application has no automation repository, so there are no test scripts to check.', 409);
                    const openrouter = wanted.aiConfirmed ? await integrationOf(c, row.application_id, 'OPENROUTER') : null;
                    const model = modelOf(body);
                    if (wanted.aiConfirmed && (!openrouter || !model))
                        throw new InputError('OPENROUTER_NOT_CONFIGURED', 'This application has no model to send the tests to. Check without AI to list the candidates.', 409);
                    if (!agents) throw new InputError('AGENTS_NOT_CONFIGURED', 'Verification is not available: this deployment has no agents service.', 503);
                    if (!sealer) throw keyMissing();
                    const xray = await xrayCases(c, row.application_id);
                    if (running) await end(c, { ...running, application_id: row.application_id, pull_number: row.pull_number }, 'CHECK_TIMED_OUT', TIMED_OUT_MESSAGE, iso());
                    const at = iso(), checkId = randomUUID();
                    let consentId = null;
                    if (openrouter) {
                        consentId = randomUUID();
                        await c.query(`INSERT INTO ai_processing_consents (id, application_id, purpose, provider, model, confirmed_by, confirmed_at)
                            VALUES ($1, $2, 'AGENTS', 'openrouter', $3, $4, $5)`, [consentId, row.application_id, model, email, at]);
                    }
                    await c.query(`INSERT INTO coverage_checks (id, frozen_set_id, mapping_round_id, number, trial, status, automation_repository,
                        case_note, case_total, request_key, ai_consent_id, started_by, started_at)
                        VALUES ($1, $2, $3, $4, $5, 'RUNNING', $6, $7, $8, $9, $10, $11, $12)`,
                    [checkId, id, round.id, Number(checks.at(-1)?.number ?? 0) + 1, wanted.trial, automation.config.repository, xray.note, xray.cases.length,
                        wanted.requestKey, consentId, email, at]);
                    const secrets = { githubAutomation: sealer.open(automation.sealed, row.application_id, 'GITHUB_AUTOMATION') };
                    if (openrouter) secrets.openrouterApiKey = sealer.open(openrouter.sealed, row.application_id, 'OPENROUTER');
                    return { checkId, request: { tenant: tenantSlug(database), applicationId: row.application_id, checkId,
                        automation: { repository: automation.config.repository, defaultBranch: automation.config.defaultBranch },
                        model: openrouter ? model : null, obligations, caseNote: xray.note, cases: xray.cases, secrets } };
                });
            } catch (error) {
                if (error?.code !== '23505') throw error;
                throw new InputError('CHECK_RUNNING', 'A coverage check of this set was just started. Reload the page.', 409);
            }
            if (prepared.replay) return { replayed: true, check: await checkById(prepared.replay) };
            try { await agents.requestCoverage(prepared.checkId, prepared.request); }
            catch (error) {
                await db.transaction(c => c.query(`UPDATE coverage_checks SET status = 'FAILED', failure_code = 'AGENTS_UNAVAILABLE', failure_message = $2, finished_at = $3
                    WHERE id = $1 AND status = 'RUNNING'`, [prepared.checkId, (error instanceof InputError ? error.message : 'The agents service could not be reached.').slice(0, 500), iso()]));
            }
            return { replayed: false, check: await checkById(prepared.checkId) };
        },

        async view(setId, session) {
            const email = actorEmail(session), id = identifier(setId, 'Frozen set');
            return db.transaction(async c => {
                const row = await frozenSet(c, id);
                const app = await canRead(c, row.application_id, email);
                const round = await latestRound(c, id);
                const checks = (await c.query('SELECT * FROM coverage_checks WHERE frozen_set_id = $1 ORDER BY number', [id])).rows;
                const items = checks.length ? (await c.query('SELECT * FROM coverage_items WHERE check_id = ANY($1) ORDER BY check_id, obligation_id',
                    [checks.map(k => k.id)])).rows : [];
                const kinds = new Set((await c.query("SELECT kind FROM application_integrations WHERE application_id = $1 AND kind IN ('GITHUB_AUTOMATION', 'OPENROUTER')",
                    [row.application_id])).rows.map(r => r.kind));
                const name = modelOf(parsed(row.body));
                const last = checks.at(-1), ready = !!round && ['PASSED', 'STOPPED'].includes(round.status);
                return { frozenSetId: id, automationConfigured: kinds.has('GITHUB_AUTOMATION'), agentsConfigured: !!agents,
                    ai: { available: kinds.has('OPENROUTER') && !!name, model: name },
                    roundId: ready ? round.id : null, trialRequired: ready && round.status === 'STOPPED',
                    canStart: app.roles.includes('AUTHOR') && !app.archived && ready && kinds.has('GITHUB_AUTOMATION')
                        && !(last?.status === 'RUNNING' && !checkTimedOut(last)),
                    checks: checks.map(k => checkView(k, items, round?.id)) };
            }, true);
        },

        async save(checkId, input) {
            const id = identifier(checkId, 'Coverage check');
            const wanted = saveInput(input);
            return onRunningCheck(id, async (c, check) => {
                if (wanted.model !== null && (check.ai_consent_id === null || wanted.model !== check.consent_model))
                    throw new InputError('MODEL_NOT_CONFIRMED', 'The Author did not confirm sending this check to that model.', 409);
                const accepted = new Map((await c.query("SELECT obligation_id, obligation_version FROM frozen_set_items WHERE set_id = $1 AND decision = 'ACCEPTED'",
                    [check.frozen_set_id])).rows.map(r => [r.obligation_id, Number(r.obligation_version)]));
                const seen = new Set(wanted.items.map(i => i.obligationId));
                if (seen.size !== wanted.items.length || wanted.items.length !== accepted.size || wanted.items.some(i => accepted.get(i.obligationId) !== i.obligationVersion))
                    throw invalid('ITEMS_MISMATCH', 'items: exactly one for each accepted obligation of this frozen set, at its frozen version.');
                const at = iso(), titles = new Map((wanted.testList ?? []).map(x => [`${x.startLine} ${x.path}`, x.title]));
                const found = wanted.items.flatMap(i => i.matches.filter(m => m.verdict === 'CONFLICT').map(m => ({ ...m, obligationId: i.obligationId,
                    title: titles.get(`${m.startLine} ${m.path}`) ?? m.title })));
                const conflicts = found.length ? await keepConflicts(c, found, { set: check.frozen_set_id, body: intactBody(await frozenSet(c, check.frozen_set_id)), roundId: check.mapping_round_id,
                    coverageCheckId: id, automationCommit: wanted.commit, model: wanted.model, at }) : 0;
                const quoted = [...new Set(wanted.items.flatMap(i => i.matches).filter(m => m.source === 'CASE' && m.verdict !== null).map(m => m.key))];
                let texts = new Map();
                if (quoted.length) {
                    await c.query(`INSERT INTO rag_scopes (pid, application_id, evaluation_id, set_at) VALUES (pg_backend_pid(), $1, NULL, $2)
                        ON CONFLICT (pid) DO UPDATE SET application_id = EXCLUDED.application_id, evaluation_id = NULL, set_at = EXCLUDED.set_at`, [check.application_id, iso()]);
                    texts = new Map((await c.query('SELECT test_key, summary, steps FROM rag_xray_tests WHERE application_id = $1 AND test_key = ANY($2)',
                        [check.application_id, quoted])).rows.map(r => [r.test_key, `${r.summary}\n${r.steps}`]));
                    await c.query('DELETE FROM rag_scopes WHERE pid = pg_backend_pid()');
                }
                for (const item of wanted.items) {
                    for (const m of item.matches) {
                        if (wanted.model === null && m.verdict !== null) throw invalid('INVALID_FIELD', 'Verdicts come from a model; with none, there are none.');
                        if (m.source === 'CASE' && m.verdict !== null && !texts.get(m.key)?.includes(m.quote))
                            throw invalid('QUOTE_NOT_EXACT', `The quote for ${m.key} is not copied exactly from that Xray test.`);
                    }
                    checkStatus(item, 'SCRIPT', item.scriptStatus, { model: wanted.model, caseNote: check.case_note });
                    checkStatus(item, 'CASE', item.caseStatus, { model: wanted.model, caseNote: check.case_note });
                    await c.query(`INSERT INTO coverage_items (check_id, obligation_id, obligation_version, script_status, script_reason, case_status, case_reason, matches)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [id, item.obligationId, item.obligationVersion, item.scriptStatus, item.scriptReason,
                        item.caseStatus, item.caseReason, JSON.stringify(item.matches)]);
                }
                await c.query(`UPDATE coverage_checks SET status = 'DONE', automation_commit = $2, automation_tests = $3, model = $4, note = $5, finished_at = $6,
                    test_list = $7 WHERE id = $1`, [id, wanted.commit, wanted.tests, wanted.model, wanted.note, at,
                    wanted.testList === null ? null : JSON.stringify(wanted.testList)]);
                const count = status => wanted.items.filter(i => i.scriptStatus === status).length;
                await tell(c, check, 'COVERAGE_READY', coverageReadyMessage({ pull: Number(check.pull_number), trial: check.trial, total: wanted.items.length,
                    covered: count('COVERED'), update: count('NEEDS_UPDATE'), missing: count('MISSING'), conflicts }), at);
                if (conflicts) await notify(c, check.application_id, { role: 'AUTHOR' }, 'CONFLICT_FOUND', check.frozen_set_id,
                    conflictFoundMessage({ pull: Number(check.pull_number), conflicts }), check.started_by);
                return { status: 'DONE', items: wanted.items.length };
            });
        },

        async fail(checkId, input) {
            const id = identifier(checkId, 'Coverage check');
            served(input, ['code', 'message']);
            const code = matching(input.code, 'code', CODE);
            if (SERVER_CODES.includes(code)) throw invalid('INVALID_FIELD', `code: ${code} is written by the server only.`);
            const message = string(input.message, 'message', 500);
            return onRunningCheck(id, async (c, check) => {
                await end(c, check, code, message, iso());
                return { status: 'FAILED', failureCode: code };
            });
        },
    };
}
