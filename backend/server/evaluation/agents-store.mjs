/**
 * The agents service's PostgreSQL reads and writes (P-32, spec/obligation-workflow/P-32-database-through-backend.md).
 * The agents service has no database login: it calls the internal routes (backend/api/endpoints/internal/), which
 * check its token and then call these functions.
 *
 * Rules kept here, in this order, before any other work:
 * - The body names the tenant, and it must be the served tenant (from the server side); otherwise 409 TENANT_MISMATCH.
 * - Only known fields, each checked (type, length, allowed values); otherwise 400.
 * - The record must exist in this tenant (404). An evaluation that is final (FROZEN, CANCELLED, SUPERSEDED) takes no
 *   more status changes, attempts or heartbeats (409 EVALUATION_FINAL); its timeline may still record why work stopped.
 * - One transaction per call. Event and attempt numbers are taken under the evaluation's row lock, so the six lenses
 *   writing at once and the backend's own writes (cancel, supersede) never collide or leave a gap.
 */
import { createHash, randomUUID } from 'node:crypto';
import { fields, InputError } from '../workflow-input.mjs';
import { tenantSlug } from './indexing.mjs';

const FINAL = ['FROZEN', 'CANCELLED', 'SUPERSEDED'];
const RUN_STATUSES = ['INDEXING', 'ANALYSING', 'AWAITING_REVIEW', 'FAILED', 'INTERRUPTED'];
const STEP_KEY = /^[a-z]+(\.[a-z_]+)*$/;
const CODE = /^[A-Z][A-Z0-9_]{1,60}$/;
const KIND = /^[A-Z_]{2,40}$/;
const MAX_ATTEMPTS = 3;
const EVIDENCE_KINDS = ['PR_DIFF', 'CODE_FILE', 'CODE_SEARCH', 'GRAPH_RESULT', 'RAG_RESULT', 'JIRA_ISSUE', 'JIRA_SEARCH', 'XRAY_TEST'];
const LABEL = /^E[1-9][0-9]{0,5}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOOL = /^[a-z][a-z0-9_.]{1,60}$/;
const TOOL_ERROR = /^[A-Z][A-Z0-9_]{1,79}$/;
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const FACT_KINDS = ['REQUIREMENT', 'CONSTRAINT', 'RISK', 'BEHAVIOUR', 'COVERAGE_GAP', 'CONFLICT'];
const SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const VALIDATION_KINDS = ['DUPLICATE', 'VAGUE', 'NOT_ATOMIC', 'UNCOVERED_FACT', 'CONFLICT', 'QUESTION'];
const invalid = message => new InputError('INVALID_FIELD', message);

// --- input checks (values are never trimmed or changed: what the agents saw is what is saved) -------------------
export function string(value, name, max, { optional = false, min = 1 } = {}) {
    if (optional && (value === undefined || value === null)) return null;
    // Characters as PostgreSQL and Python count them (code points), not UTF-16 units.
    const length = typeof value === 'string' ? (value.length <= max ? value.length : [...value].length) : -1;
    if (length < min || length > max || value.includes('\u0000')) throw invalid(`${name}: ${min}–${max} characters.`);
    return value;
}
/** A list of at most `max` items, each checked by `each(item, name)`. */
export function list(value, name, max, each, { min = 0 } = {}) {
    if (!Array.isArray(value) || value.length < min || value.length > max) throw invalid(`${name}: ${min}–${max} items.`);
    return value.map((item, i) => each(item, `${name}[${i}]`));
}
/** A suggestion's confidence: 0 to 1, kept to two decimals (as the column holds it). */
export function confidence(value, name) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw invalid(`${name}: a number from 0 to 1.`);
    return Math.round(value * 100) / 100;
}
/** Distinct record ids (UUIDs), at most `max`. */
export function ids(value, name, max) {
    if (!Array.isArray(value) || value.length > max || value.some(v => typeof v !== 'string' || !UUID.test(v)) || new Set(value).size !== value.length)
        throw invalid(`${name}: at most ${max} distinct record ids.`);
    return value;
}
export function matching(value, name, pattern, { optional = false } = {}) {
    if (optional && (value === undefined || value === null)) return null;
    if (typeof value !== 'string' || !pattern.test(value)) throw invalid(`${name} is not valid.`);
    return value;
}
export function oneOf(value, name, allowed) {
    if (!allowed.includes(value)) throw invalid(`${name}: one of ${allowed.join(', ')}.`);
    return value;
}
export function count(value, name, max = 1_000_000_000) {
    if (!Number.isSafeInteger(value) || value < 0 || value > max) throw invalid(`${name}: a whole number from 0 to ${max}.`);
    return value;
}
/** A plain JSON object, saved as text; null when absent and allowed. */
export function object(value, name, maxChars, { optional = false } = {}) {
    if (optional && (value === undefined || value === null)) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${name} must be an object.`);
    const text = JSON.stringify(value);
    if (text.length > maxChars) throw invalid(`${name} is larger than ${maxChars} characters.`);
    return text;
}

/**
 * @param deps { db, database, iso, event }  event is runs.event: it numbers events under the evaluation's row lock.
 */
export function createAgentsStore({ db, database, iso, event }) {
    /** The body's fields (tenant always allowed) and its tenant, which must be the served one. */
    function checked(input, allowed) {
        fields(input ?? {}, ['tenant', ...allowed]);
        if (input.tenant !== tenantSlug(database)) throw new InputError('TENANT_MISMATCH', 'This server does not serve that tenant.', 409);
        return input;
    }
    /** The evaluation's status, read under its row lock; 404 when it is not in this tenant. */
    async function lockedStatus(c, evaluationId) {
        const row = (await c.query('SELECT status FROM evaluations WHERE id = $1 FOR UPDATE', [evaluationId])).rows[0];
        if (!row) throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
        return row.status;
    }
    async function lockedOpen(c, evaluationId) {
        const status = await lockedStatus(c, evaluationId);
        if (FINAL.includes(status)) throw new InputError('EVALUATION_FINAL', `This evaluation is ${status.toLowerCase()}.`, 409);
        return status;
    }

    return {
        // --- evaluation progress (P-32 slice 2) ------------------------------------------------------------------
        /** { status, doneOutputs }: the outputs of every step whose latest attempt is DONE (what a resume reuses). */
        async progress(evaluationId, input) {
            checked(input, []);
            return db.transaction(async c => {
                const row = (await c.query('SELECT status FROM evaluations WHERE id = $1', [evaluationId])).rows[0];
                if (!row) throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
                const steps = (await c.query(`SELECT DISTINCT ON (step_key) step_key, status, output FROM evaluation_steps WHERE evaluation_id = $1
                    ORDER BY step_key, attempt DESC`, [evaluationId])).rows;
                const doneOutputs = Object.fromEntries(steps.filter(s => s.status === 'DONE').map(s => [s.step_key, s.output ? JSON.parse(s.output) : {}]));
                return { status: row.status, doneOutputs };
            }, true);
        },

        /** Moves a non-final evaluation to a run status, with an event. */
        async setStatus(evaluationId, input) {
            checked(input, ['status', 'message', 'failureCode']);
            const status = oneOf(input.status, 'status', RUN_STATUSES), message = string(input.message, 'message', 2000);
            const failureCode = matching(input.failureCode, 'failureCode', CODE, { optional: true });
            return db.transaction(async c => {
                await lockedOpen(c, evaluationId);
                const at = iso();
                await c.query('UPDATE evaluations SET status = $1, failure_code = $2, updated_at = $3, heartbeat_at = $3 WHERE id = $4',
                    [status, ['FAILED', 'INTERRUPTED'].includes(status) ? failureCode : null, at, evaluationId]);
                await event(c, evaluationId, status, message, { data: failureCode ? { failureCode } : null });
                return { status };
            });
        },

        /** Appends one event, even to a final evaluation (the timeline may record why work stopped). */
        async addEvent(evaluationId, input) {
            checked(input, ['kind', 'message', 'step', 'data']);
            const kind = matching(input.kind, 'kind', KIND), message = string(input.message, 'message', 2000);
            const step = matching(input.step, 'step', STEP_KEY, { optional: true }), data = object(input.data, 'data', 4000, { optional: true });
            return db.transaction(async c => {
                await lockedStatus(c, evaluationId);
                return { seq: await event(c, evaluationId, kind, message, { step, data: data && JSON.parse(data) }) };
            });
        },

        /** Records the next attempt (1-3) of a step as RUNNING and returns its number. */
        async startStep(evaluationId, input) {
            checked(input, ['step']);
            const step = matching(input.step, 'step', STEP_KEY);
            return db.transaction(async c => {
                await lockedOpen(c, evaluationId);
                const attempt = Number((await c.query('SELECT COALESCE(MAX(attempt), 0) + 1 AS n FROM evaluation_steps WHERE evaluation_id = $1 AND step_key = $2',
                    [evaluationId, step])).rows[0].n);
                if (attempt > MAX_ATTEMPTS) throw new InputError('STEP_ATTEMPTS_USED', 'A step has at most 3 attempts (the first try and 2 retries).', 409);
                await c.query("INSERT INTO evaluation_steps (evaluation_id, step_key, attempt, status, started_at) VALUES ($1, $2, $3, 'RUNNING', $4)",
                    [evaluationId, step, attempt, iso()]);
                await event(c, evaluationId, 'STEP_STARTED', `${step} started${attempt > 1 ? ` (attempt ${attempt})` : ''}.`, { step, data: { attempt } });
                return { attempt };
            });
        },

        /** Ends a RUNNING attempt as DONE, FAILED or SKIPPED, with an event (also on a final evaluation). */
        async finishStep(evaluationId, input) {
            checked(input, ['step', 'attempt', 'status', 'output', 'tokensIn', 'tokensOut', 'toolCalls', 'failureCode', 'message']);
            const step = matching(input.step, 'step', STEP_KEY), status = oneOf(input.status, 'status', ['DONE', 'FAILED', 'SKIPPED']);
            const attempt = count(input.attempt, 'attempt', MAX_ATTEMPTS), output = object(input.output, 'output', 200_000, { optional: true });
            const tokensIn = count(input.tokensIn ?? 0, 'tokensIn'), tokensOut = count(input.tokensOut ?? 0, 'tokensOut'), toolCalls = count(input.toolCalls ?? 0, 'toolCalls');
            const failureCode = matching(input.failureCode, 'failureCode', CODE, { optional: true });
            const message = string(input.message, 'message', 2000, { optional: true });
            if (attempt < 1) throw invalid('attempt: 1 to 3.');
            return db.transaction(async c => {
                await lockedStatus(c, evaluationId);
                const updated = await c.query(`UPDATE evaluation_steps SET status = $1, output = $2, tokens_in = $3, tokens_out = $4, tool_calls = $5, failure_code = $6,
                    finished_at = $7 WHERE evaluation_id = $8 AND step_key = $9 AND attempt = $10 AND status = 'RUNNING'`,
                [status, output, tokensIn, tokensOut, toolCalls, failureCode, iso(), evaluationId, step, attempt]);
                const kind = { DONE: 'STEP_DONE', FAILED: 'STEP_FAILED', SKIPPED: 'STEP_SKIPPED' }[status];
                await event(c, evaluationId, kind, message ?? `${step} ${status.toLowerCase()}.`, { step, data: { attempt, ...(failureCode ? { failureCode } : {}) } });
                return { finished: updated.rowCount === 1 };
            });
        },

        /** A sign of life: the heartbeat time and the tokens used so far (the sum over every step attempt). */
        async heartbeat(evaluationId, input) {
            checked(input, []);
            return db.transaction(async c => {
                await lockedOpen(c, evaluationId);
                const tokensUsed = Number((await c.query('SELECT COALESCE(SUM(tokens_in + tokens_out), 0) AS n FROM evaluation_steps WHERE evaluation_id = $1',
                    [evaluationId])).rows[0].n);
                await c.query('UPDATE evaluations SET heartbeat_at = $1, tokens_used = $2 WHERE id = $3', [iso(), tokensUsed, evaluationId]);
                return { tokensUsed };
            });
        },

        // --- the evidence ledger (P-32 slice 3) --------------------------------------------------------------------
        /**
         * Saves a tool result an agent saw, with its exact text, and labels it E1, E2 … per evaluation (numbered under
         * the evaluation's row lock). The same item again (kind, reference, version and text) keeps its first label.
         */
        async addEvidence(evaluationId, input) {
            checked(input, ['kind', 'externalRef', 'sourceVersion', 'title', 'content', 'url']);
            const kind = oneOf(input.kind, 'kind', EVIDENCE_KINDS), ref = string(input.externalRef, 'externalRef', 500);
            const version = string(input.sourceVersion, 'sourceVersion', 200), title = string(input.title, 'title', 500);
            const content = string(input.content, 'content', 60000, { min: 0 });
            const url = matching(input.url, 'url', /^https:\/\/\S{1,2000}$/, { optional: true }), digest = sha256(content);
            return db.transaction(async c => {
                await lockedStatus(c, evaluationId);
                const same = (await c.query(`SELECT id, label FROM evidence_items WHERE evaluation_id = $1 AND kind = $2 AND external_ref = $3
                    AND source_version = $4 AND content_digest = $5`, [evaluationId, kind, ref, version, digest])).rows[0];
                if (same) return { id: same.id, label: same.label };
                const n = Number((await c.query('SELECT count(*) AS n FROM evidence_items WHERE evaluation_id = $1', [evaluationId])).rows[0].n);
                const id = randomUUID(), label = `E${n + 1}`;
                await c.query(`INSERT INTO evidence_items (id, evaluation_id, label, kind, external_ref, source_version, url, title, content, content_digest, first_seen_at)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, [id, evaluationId, label, kind, ref, version, url, title, content, digest, iso()]);
                return { id, label };
            });
        },

        /** This evaluation's evidence with these labels (the ones a lens's facts cite), with their exact text. */
        async evidence(evaluationId, input) {
            checked(input, ['labels']);
            const labels = input.labels;
            if (!Array.isArray(labels) || !labels.length || labels.length > 500 || labels.some(l => typeof l !== 'string' || !LABEL.test(l)) || new Set(labels).size !== labels.length)
                throw invalid('labels: 1–500 distinct evidence labels such as E1.');
            return db.transaction(async c => {
                if (!(await c.query('SELECT 1 FROM evaluations WHERE id = $1', [evaluationId])).rows.length)
                    throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
                const rows = (await c.query('SELECT id, label, kind, content FROM evidence_items WHERE evaluation_id = $1 AND label = ANY($2) ORDER BY label',
                    [evaluationId, labels])).rows;
                return { items: rows.map(r => ({ id: r.id, label: r.label, kind: r.kind, content: r.content })) };
            }, true);
        },

        /**
         * Records one tool call of an agent (refused and over-limit ones too), with the evidence it produced. Every call is
         * also a heartbeat while the run is working, so a long agent step never looks like a lost run.
         */
        async recordToolCall(evaluationId, input) {
            checked(input, ['step', 'attempt', 'seq', 'tool', 'args', 'status', 'evidenceIds', 'errorCode', 'durationMs']);
            const step = matching(input.step, 'step', STEP_KEY), attempt = count(input.attempt, 'attempt', MAX_ATTEMPTS), seq = count(input.seq, 'seq', 51);
            const tool = matching(input.tool, 'tool', TOOL), args = string(input.args, 'args', 20000);
            let parsed;
            try { parsed = JSON.parse(args); } catch { parsed = null; }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('args must be a JSON object, as text.');
            const status = oneOf(input.status, 'status', ['OK', 'ERROR', 'REFUSED', 'LIMIT']), evidenceIds = ids(input.evidenceIds ?? [], 'evidenceIds', 20);
            const errorCode = matching(input.errorCode, 'errorCode', TOOL_ERROR, { optional: true }), durationMs = count(input.durationMs ?? 0, 'durationMs', 86_400_000);
            if (attempt < 1 || seq < 1) throw invalid('attempt and seq start at 1.');
            return db.transaction(async c => {
                const current = await lockedStatus(c, evaluationId);
                if (evidenceIds.length && Number((await c.query('SELECT count(*) AS n FROM evidence_items WHERE evaluation_id = $1 AND id = ANY($2)',
                    [evaluationId, evidenceIds])).rows[0].n) !== evidenceIds.length)
                    throw new InputError('EVIDENCE_UNKNOWN', 'A tool call may only name this evaluation\'s evidence.', 400);
                const at = iso();
                if (['INDEXING', 'ANALYSING'].includes(current)) await c.query('UPDATE evaluations SET heartbeat_at = $1 WHERE id = $2', [at, evaluationId]);
                try {
                    await c.query(`INSERT INTO tool_calls (id, evaluation_id, step_key, attempt, seq, tool, args, status, evidence_ids, error_code, duration_ms, at)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
                    [randomUUID(), evaluationId, step, attempt, seq, tool, args, status, evidenceIds, errorCode, durationMs, at]);
                } catch (error) {
                    if (error?.code === '23505') throw new InputError('TOOL_CALL_RECORDED', 'This tool call is already recorded.', 409);
                    throw error;
                }
                return { recorded: true };
            });
        },

        // --- facts, candidates and validation (P-32 slice 4) -------------------------------------------------------
        /**
         * One lens's facts, already checked by the agents service, and the ones it dropped (as DROPPED_CITATION flags).
         * Checked again here, because it is the rule the whole flow rests on: every citation names this evaluation's
         * evidence and its quote is in that evidence's text exactly. Otherwise nothing is saved (400 CITATION_INVALID).
         */
        async saveFacts(evaluationId, input) {
            checked(input, ['step', 'facts', 'dropped']);
            const step = matching(input.step, 'step', STEP_KEY);
            const facts = list(input.facts, 'facts', 40, (fact, name) => {
                fields(fact, ['statement', 'kind', 'confidence', 'citations']);
                return { statement: string(fact.statement, `${name}.statement`, 2000), kind: oneOf(fact.kind, `${name}.kind`, FACT_KINDS),
                    confidence: confidence(fact.confidence, `${name}.confidence`),
                    citations: list(fact.citations, `${name}.citations`, 10, (citation, cname) => {
                        fields(citation, ['evidenceId', 'quote']);
                        return { evidenceId: ids([citation.evidenceId], `${cname}.evidenceId`, 1)[0], quote: string(citation.quote, `${cname}.quote`, 2000) };
                    }, { min: 1 }) };
            });
            const dropped = list(input.dropped ?? [], 'dropped', 40, (detail, name) => string(detail, name, 2000));
            return db.transaction(async c => {
                await lockedStatus(c, evaluationId);
                const wanted = [...new Set(facts.flatMap(f => f.citations.map(x => x.evidenceId)))];
                const evidence = new Map((await c.query('SELECT id, content FROM evidence_items WHERE evaluation_id = $1 AND id = ANY($2)', [evaluationId, wanted]))
                    .rows.map(r => [r.id, r.content]));
                for (const fact of facts) for (const citation of fact.citations) {
                    if (!evidence.has(citation.evidenceId)) throw new InputError('CITATION_INVALID', 'A fact may only cite this evaluation\'s evidence.', 400);
                    if (!evidence.get(citation.evidenceId).includes(citation.quote))
                        throw new InputError('CITATION_INVALID', 'A fact\'s quote must be found exactly in the evidence it cites.', 400);
                }
                const at = iso(), stamp = i => new Date(Date.parse(at) + i).toISOString();   // a millisecond apart: the order is kept
                for (const [i, fact] of facts.entries()) {
                    const id = randomUUID();
                    await c.query('INSERT INTO facts (id, evaluation_id, step_key, statement, kind, confidence, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
                        [id, evaluationId, step, fact.statement, fact.kind, fact.confidence, stamp(i)]);
                    for (const citation of fact.citations)
                        await c.query('INSERT INTO fact_citations (fact_id, evidence_item_id, quote) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [id, citation.evidenceId, citation.quote]);
                }
                for (const detail of dropped)
                    await c.query("INSERT INTO validation_flags (id, evaluation_id, kind, detail, raised_by, created_at) VALUES ($1, $2, 'DROPPED_CITATION', $3, 'CODE', $4)",
                        [randomUUID(), evaluationId, detail, at]);
                return { kept: facts.length, dropped: dropped.length };
            });
        },

        /** The evaluation's facts, in the order they were saved (the writer sees them as F1, F2 …). */
        async facts(evaluationId, input) {
            checked(input, []);
            return db.transaction(async c => {
                if (!(await c.query('SELECT 1 FROM evaluations WHERE id = $1', [evaluationId])).rows.length)
                    throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
                const rows = (await c.query('SELECT id, step_key, kind, statement FROM facts WHERE evaluation_id = $1 ORDER BY created_at, id', [evaluationId])).rows;
                return { facts: rows.map(r => ({ id: r.id, step: r.step_key, kind: r.kind, statement: r.statement })) };
            }, true);
        },

        /**
         * The writer's candidates (PROPOSED), each citing only this evaluation's facts (otherwise 400 FACT_UNKNOWN and
         * nothing is saved), and those it could not keep (as UNKNOWN_FACT flags).
         */
        async saveCandidates(evaluationId, input) {
            checked(input, ['candidates', 'notKept']);
            // Items as the columns hold them (no per-item rule there): empty allowed, the agents service trims long ones.
            const texts = (max, each) => (value, name) => list(value ?? [], name, max, (item, n) => string(item, n, each, { min: 0 }));
            const candidates = list(input.candidates, 'candidates', 60, (candidate, name) => {
                fields(candidate, ['title', 'statement', 'category', 'suggestedSeverity', 'verificationIntent', 'acceptanceCriteria', 'affectedComponents',
                    'affectedApis', 'factIds', 'confidence']);
                return { title: string(candidate.title, `${name}.title`, 300), statement: string(candidate.statement, `${name}.statement`, 4000),
                    category: string(candidate.category, `${name}.category`, 100), severity: oneOf(candidate.suggestedSeverity, `${name}.suggestedSeverity`, SEVERITIES),
                    intent: string(candidate.verificationIntent, `${name}.verificationIntent`, 2000),
                    criteria: list(candidate.acceptanceCriteria, `${name}.acceptanceCriteria`, 20, (item, n) => string(item, n, 4000, { min: 0 }), { min: 1 }),
                    components: texts(30, 1000)(candidate.affectedComponents, `${name}.affectedComponents`), apis: texts(30, 1000)(candidate.affectedApis, `${name}.affectedApis`),
                    factIds: ids(candidate.factIds, `${name}.factIds`, 50), confidence: confidence(candidate.confidence, `${name}.confidence`) };
            });
            if (candidates.some(c => !c.factIds.length)) throw invalid('Each candidate cites at least one fact.');
            const notKept = list(input.notKept ?? [], 'notKept', 60, (detail, name) => string(detail, name, 2000));
            return db.transaction(async c => {
                await lockedStatus(c, evaluationId);
                const wanted = [...new Set(candidates.flatMap(x => x.factIds))];
                const known = Number((await c.query('SELECT count(*) AS n FROM facts WHERE evaluation_id = $1 AND id = ANY($2)', [evaluationId, wanted])).rows[0].n);
                if (known !== wanted.length) throw new InputError('FACT_UNKNOWN', 'A candidate may only cite this evaluation\'s facts.', 400);
                const at = iso(), stamp = i => new Date(Date.parse(at) + i).toISOString();   // a millisecond apart: C1, C2 … keep the writer's order
                for (const [i, x] of candidates.entries())
                    await c.query(`INSERT INTO obligation_candidates (id, evaluation_id, title, statement, category, suggested_severity, verification_intent,
                        acceptance_criteria, affected_components, affected_apis, fact_ids, confidence, status, created_at)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'PROPOSED', $13)`,
                    [randomUUID(), evaluationId, x.title, x.statement, x.category, x.severity, x.intent, x.criteria, x.components, x.apis, x.factIds, x.confidence, stamp(i)]);
                for (const detail of notKept)
                    await c.query("INSERT INTO validation_flags (id, evaluation_id, kind, detail, raised_by, created_at) VALUES ($1, $2, 'UNKNOWN_FACT', $3, 'CODE', $4)",
                        [randomUUID(), evaluationId, detail, at]);
                return { saved: candidates.length, notKept: notKept.length };
            });
        },

        /** The evaluation's PROPOSED candidates, in the order they were saved (the Critic sees them as C1, C2 …). */
        async candidates(evaluationId, input) {
            checked(input, []);
            return db.transaction(async c => {
                if (!(await c.query('SELECT 1 FROM evaluations WHERE id = $1', [evaluationId])).rows.length)
                    throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
                const rows = (await c.query(`SELECT id, title, statement, fact_ids FROM obligation_candidates WHERE evaluation_id = $1 AND status = 'PROPOSED'
                    ORDER BY created_at, id`, [evaluationId])).rows;
                return { candidates: rows.map(r => ({ id: r.id, title: r.title, statement: r.statement, factIds: r.fact_ids })) };
            }, true);
        },

        /**
         * The validate step's result in one transaction: flags (by code or the Critic; each names this evaluation's
         * candidate or fact, or neither) and drops (a PROPOSED candidate becomes DROPPED with its reason).
         */
        async saveValidation(evaluationId, input) {
            checked(input, ['flags', 'drops']);
            const optionalId = (value, name) => value === undefined || value === null ? null : ids([value], name, 1)[0];
            const flags = list(input.flags ?? [], 'flags', 1000, (flag, name) => {
                fields(flag, ['candidateId', 'factId', 'kind', 'detail', 'raisedBy']);
                return { candidateId: optionalId(flag.candidateId, `${name}.candidateId`), factId: optionalId(flag.factId, `${name}.factId`),
                    kind: oneOf(flag.kind, `${name}.kind`, VALIDATION_KINDS), detail: string(flag.detail, `${name}.detail`, 2000),
                    raisedBy: oneOf(flag.raisedBy, `${name}.raisedBy`, ['CODE', 'CRITIC']) };
            });
            const drops = list(input.drops ?? [], 'drops', 400, (drop, name) => {
                fields(drop, ['candidateId', 'reason']);
                return { candidateId: ids([drop.candidateId], `${name}.candidateId`, 1)[0], reason: string(drop.reason, `${name}.reason`, 1000) };
            });
            return db.transaction(async c => {
                await lockedStatus(c, evaluationId);
                const candidateIds = [...new Set([...flags.map(f => f.candidateId), ...drops.map(d => d.candidateId)].filter(Boolean))];
                const factIds = [...new Set(flags.map(f => f.factId).filter(Boolean))];
                const owned = async (table, wanted) => !wanted.length || Number((await c.query(`SELECT count(*) AS n FROM ${table} WHERE evaluation_id = $1 AND id = ANY($2)`,
                    [evaluationId, wanted])).rows[0].n) === wanted.length;
                if (!(await owned('obligation_candidates', candidateIds)) || !(await owned('facts', factIds)))
                    throw new InputError('RECORD_UNKNOWN', 'Validation may only name this evaluation\'s candidates and facts.', 400);
                const at = iso();
                for (const f of flags)
                    await c.query(`INSERT INTO validation_flags (id, evaluation_id, candidate_id, fact_id, kind, detail, raised_by, created_at)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [randomUUID(), evaluationId, f.candidateId, f.factId, f.kind, f.detail, f.raisedBy, at]);
                let dropped = 0;
                for (const d of drops)
                    dropped += (await c.query("UPDATE obligation_candidates SET status = 'DROPPED', drop_reason = $1 WHERE id = $2 AND evaluation_id = $3 AND status = 'PROPOSED'",
                        [d.reason, d.candidateId, evaluationId])).rowCount;
                return { flags: flags.length, dropped };
            });
        },
    };
}
