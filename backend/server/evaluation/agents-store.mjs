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
 * - One transaction per call. Event and attempt numbers are taken under the evaluation's row lock, so the four lenses
 *   writing at once and the backend's own writes (cancel, supersede) never collide or leave a gap.
 */
import { createHash, randomUUID } from 'node:crypto';
import { fields, InputError } from '../workflow-input.mjs';
import { postgresOptions } from '../workflow-store.mjs';
import { storeSecretScope, tenantSlug } from './indexing.mjs';
import { changedItems } from './quality.mjs';

const FINAL = ['FROZEN', 'CANCELLED', 'SUPERSEDED'];
const RUN_STATUSES = ['INDEXING', 'ANALYSING', 'AWAITING_REVIEW', 'FAILED', 'INTERRUPTED'];
const STEP_KEY = /^[a-z]+(\.[a-z_]+)*$/;
const CODE = /^[A-Z][A-Z0-9_]{1,60}$/;
const KIND = /^[A-Z_]{2,40}$/;
const MAX_ATTEMPTS = 3;
/**
 * The agent that checks speculated ideas reads with the lenses' tools, so what it fetches is saved in the evidence ledger like everything
 * an agent sees (the ledger is where its calls are traceable). But no fact may rest on it: an item that tool calls show only this step
 * produced is not found by label and cannot be cited. (`e` is the evidence_items alias.) What a lens also read stays citable.
 */
const CRITIC_STEP = 'agent.speculation_critic';
const CRITIC_ONLY = `(EXISTS (SELECT 1 FROM tool_calls k WHERE k.evaluation_id = e.evaluation_id AND k.step_key = '${CRITIC_STEP}' AND e.id = ANY(k.evidence_ids))
    AND NOT EXISTS (SELECT 1 FROM tool_calls k WHERE k.evaluation_id = e.evaluation_id AND k.step_key <> '${CRITIC_STEP}' AND e.id = ANY(k.evidence_ids)))`;
const EVIDENCE_KINDS = ['PR_DIFF', 'CODE_FILE', 'CODE_SEARCH', 'GRAPH_RESULT', 'RAG_RESULT', 'JIRA_ISSUE', 'JIRA_SEARCH', 'XRAY_TEST'];
const LABEL = /^E[1-9][0-9]{0,5}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOOL = /^[a-z][a-z0-9_.]{1,60}$/;
const TOOL_ERROR = /^[A-Z][A-Z0-9_]{1,79}$/;
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const FACT_KINDS = ['REQUIREMENT', 'CONSTRAINT', 'RISK', 'BEHAVIOUR', 'COVERAGE_GAP', 'CONFLICT'];
const SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const VALIDATION_KINDS = ['DUPLICATE', 'VAGUE', 'NOT_ATOMIC', 'UNCOVERED_FACT', 'CONFLICT', 'QUESTION'];
const INDEX_TARGETS = ['CODE_GRAPH', 'POLICY_GRAPH', 'API_DOCS', 'JIRA', 'XRAY', 'AUTOMATION_GRAPH'];
const INDEX_TRIGGERS = ['REGISTRATION', 'EVALUATE', 'MANUAL'];
const STALE_INDEX_MS = 60 * 60 * 1000;   // longer than any pass should take: an older RUNNING run is a crashed one
const EMBEDDING_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const DIMENSIONS = 1536;
/** The RAG collections: their key columns and the columns the agents service writes. Identifiers come from here only. */
const COLLECTIONS = {
    rag_jira_stories: { keys: ['issue_key'], columns: ['issue_key', 'issue_type', 'issue_updated', 'summary', 'status', 'components', 'acceptance_criteria', 'linked_keys', 'content'] },
    rag_jira_bugs: { keys: ['issue_key'], columns: ['issue_key', 'issue_type', 'issue_updated', 'summary', 'status', 'components', 'linked_keys', 'severity', 'root_cause',
        'resolution', 'resolved_at', 'content'] },
    rag_jira_incidents: { keys: ['issue_key'], columns: ['issue_key', 'issue_type', 'issue_updated', 'summary', 'status', 'components', 'linked_keys', 'impact', 'rca',
        'preventive_actions', 'occurred_at', 'content'] },
    rag_xray_tests: { keys: ['test_key'], columns: ['test_key', 'test_type', 'summary', 'steps', 'linked_issue_keys', 'last_run_status', 'last_run_at', 'test_updated', 'content'] },
    rag_api_endpoints: { keys: ['method', 'path'], columns: ['spec_path', 'spec_blob_sha', 'commit_sha', 'method', 'path', 'operation_id', 'summary', 'content'] },
};
const LIST_COLUMNS = new Set(['components', 'linked_keys', 'linked_issue_keys']);
/** The collections change-capture search reads: the application's indexed Jira stories, bugs and incidents. */
const ISSUE_COLLECTIONS = ['rag_jira_stories', 'rag_jira_bugs', 'rag_jira_incidents'];
/**
 * How alike (cosine, 0 to 1) a typed query and an indexed issue must be to be listed on meaning alone. A vector search
 * always has a nearest neighbour, so without a floor it would list something for any text. Set by judgement, not yet
 * measured against real queries (the live agents service is needed for that): a word match never depends on it.
 */
export const MIN_SIMILARITY = 0.3;
const SEARCH_WORDS = 6, SEARCH_RESULTS = 20;
/** `%`, `_` and `\` in typed text are plain characters in a LIKE pattern. */
const likePattern = word => `%${word.replace(/[\\%_]/g, '\\$&')}%`;
const quoted = name => `"${name}"`;   // names come from COLLECTIONS (or the served tenant's schema) only
const MAX_SQL = 8000, MAX_ROWS = 200, MAX_VALUE = 4000;
/** Every value as PostgreSQL's own text, as the agents read it (never converted to numbers, dates or objects). */
const RAW_TEXT = { getTypeParser: () => value => value };
/** pgvector's text form of an embedding: 1536 finite numbers. */
export function embedding(value, name) {
    if (!Array.isArray(value) || value.length !== DIMENSIONS || value.some(v => typeof v !== 'number' || !Number.isFinite(v)))
        throw invalid(`${name}: ${DIMENSIONS} finite numbers.`);
    return `[${value.join(',')}]`;
}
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
 * @param deps { db, database, iso, event, sealer, keyMissing }  event is runs.event: it numbers events under the
 *   evaluation's row lock. sealer opens the tenant's read-only login (store binding VECTOR) for agent queries.
 */
export function createAgentsStore({ db, database, iso, event, sealer, keyMissing }) {
    /** One small pool per read-only login (role and password); a changed password replaces its role's pool. */
    const readers = new Map();
    async function readerPool(role, password) {
        const key = `${role}:${sha256(password)}`;
        if (readers.has(key)) return readers.get(key);
        for (const [other, pool] of readers) if (other.startsWith(`${role}:`)) { readers.delete(other); pool.end().catch(() => {}); }
        const { default: pg } = await import('pg');
        const url = new URL(database.connectionString);
        url.username = role; url.password = password;
        const pool = new pg.Pool(postgresOptions(url.toString(), { sslMode: database.sslMode ?? 'verify-full', ca: database.ca, max: 2 }));
        pool.on('error', () => console.error('READER_POOL_ERROR'));
        readers.set(key, pool);
        return pool;
    }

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
    /** 404 unless the application is in this tenant. */
    async function application(c, applicationId) {
        if (!(await c.query('SELECT 1 FROM applications WHERE id = $1', [applicationId])).rows.length)
            throw new InputError('APPLICATION_NOT_FOUND', 'Application not found.', 404);
    }
    /**
     * Runs `fn` with this transaction's own connection scoped to one application (P-29: rag_scopes, by process id), so
     * row-level security confines the RAG reads and writes to it when the runtime login is not the tables' owner. The
     * scope goes when the transaction ends; every statement also filters by the application itself.
     */
    async function scoped(c, applicationId, fn) {
        await c.query(`INSERT INTO rag_scopes (pid, application_id, evaluation_id, set_at) VALUES (pg_backend_pid(), $1, NULL, $2)
            ON CONFLICT (pid) DO UPDATE SET application_id = EXCLUDED.application_id, evaluation_id = NULL, set_at = EXCLUDED.set_at`, [applicationId, iso()]);
        const result = await fn();
        await c.query('DELETE FROM rag_scopes WHERE pid = pg_backend_pid()');
        return result;
    }
    function collection(value) {
        if (typeof value !== 'string' || !Object.hasOwn(COLLECTIONS, value)) throw invalid(`collection: one of ${Object.keys(COLLECTIONS).join(', ')}.`);
        return COLLECTIONS[value];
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
                const rows = (await c.query(`SELECT e.id, e.label, e.kind, e.content FROM evidence_items e WHERE e.evaluation_id = $1 AND e.label = ANY($2)
                    AND NOT ${CRITIC_ONLY} ORDER BY e.label`, [evaluationId, labels])).rows;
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
         * One step's facts, already checked by the agents service, and the ones it dropped (as DROPPED_CITATION flags).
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
                const evidence = new Map((await c.query(`SELECT e.id, e.content FROM evidence_items e WHERE e.evaluation_id = $1 AND e.id = ANY($2) AND NOT ${CRITIC_ONLY}`,
                    [evaluationId, wanted])).rows.map(r => [r.id, r.content]));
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
         * The claims the lenses made but could not quote (the DROPPED_CITATION flags), as saved and in the order saved: the Speculator's leads.
         * They are not facts and carry no evidence; the agents service has no database login, so this is how it reads them (P-32).
         */
        async leads(evaluationId, input) {
            checked(input, []);
            return db.transaction(async c => {
                if (!(await c.query('SELECT 1 FROM evaluations WHERE id = $1', [evaluationId])).rows.length)
                    throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
                const rows = (await c.query("SELECT detail FROM validation_flags WHERE evaluation_id = $1 AND kind = 'DROPPED_CITATION' ORDER BY created_at, id LIMIT 200",
                    [evaluationId])).rows;
                return { leads: rows.map(r => r.detail) };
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
                    'affectedApis', 'factIds', 'confidence', 'covers']);
                return { title: string(candidate.title, `${name}.title`, 300), statement: string(candidate.statement, `${name}.statement`, 4000),
                    category: string(candidate.category, `${name}.category`, 100), severity: oneOf(candidate.suggestedSeverity, `${name}.suggestedSeverity`, SEVERITIES),
                    intent: string(candidate.verificationIntent, `${name}.verificationIntent`, 2000),
                    criteria: list(candidate.acceptanceCriteria, `${name}.acceptanceCriteria`, 20, (item, n) => string(item, n, 4000, { min: 0 }), { min: 1 }),
                    components: texts(30, 1000)(candidate.affectedComponents, `${name}.affectedComponents`), apis: texts(30, 1000)(candidate.affectedApis, `${name}.affectedApis`),
                    factIds: ids(candidate.factIds, `${name}.factIds`, 50), confidence: confidence(candidate.confidence, `${name}.confidence`),
                    // Names of changed items, optional; each is checked against the Change Analyst's saved answer below.
                    covers: [...new Set(list(candidate.covers ?? [], `${name}.covers`, 30, (item, n) => string(item, n, 300)))] };
            });
            if (candidates.some(c => !c.factIds.length)) throw invalid('Each candidate cites at least one fact.');
            const notKept = list(input.notKept ?? [], 'notKept', 60, (detail, name) => string(detail, name, 2000));
            return db.transaction(async c => {
                await lockedStatus(c, evaluationId);
                const wanted = [...new Set(candidates.flatMap(x => x.factIds))];
                const known = Number((await c.query('SELECT count(*) AS n FROM facts WHERE evaluation_id = $1 AND id = ANY($2)', [evaluationId, wanted])).rows[0].n);
                if (known !== wanted.length) throw new InputError('FACT_UNKNOWN', 'A candidate may only cite this evaluation\'s facts.', 400);
                const at = iso(), stamp = i => new Date(Date.parse(at) + i).toISOString();   // a millisecond apart: C1, C2 … keep the writer's order
                // A name is kept only if the Change Analyst's latest finished answer for this evaluation lists it; anything else is dropped and counted.
                const analyst = (await c.query(`SELECT status, output FROM evaluation_steps WHERE evaluation_id = $1 AND step_key = 'agent.change_analyst'
                    ORDER BY attempt DESC LIMIT 1`, [evaluationId])).rows[0];
                const listed = new Set(analyst?.status === 'DONE' && analyst.output ? changedItems(JSON.parse(analyst.output)).map(item => item.name) : []);
                let coversDropped = 0;
                for (const [i, x] of candidates.entries()) {
                    const covers = x.covers.filter(name => listed.has(name));
                    coversDropped += x.covers.length - covers.length;
                    await c.query(`INSERT INTO obligation_candidates (id, evaluation_id, title, statement, category, suggested_severity, verification_intent,
                        acceptance_criteria, affected_components, affected_apis, fact_ids, confidence, covers, status, created_at)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'PROPOSED', $14)`,
                    [randomUUID(), evaluationId, x.title, x.statement, x.category, x.severity, x.intent, x.criteria, x.components, x.apis, x.factIds, x.confidence, covers, stamp(i)]);
                }
                for (const detail of notKept)
                    await c.query("INSERT INTO validation_flags (id, evaluation_id, kind, detail, raised_by, created_at) VALUES ($1, $2, 'UNKNOWN_FACT', $3, 'CODE', $4)",
                        [randomUUID(), evaluationId, detail, at]);
                return { saved: candidates.length, notKept: notKept.length, ...(coversDropped ? { coversDropped } : {}) };
            });
        },

        /**
         * The agents' speculated ideas (obligations with no evidence behind them) with the Critic's verdict on each, once per
         * evaluation (spec/obligation-workflow/SPEC-speculated-obligations.md). A KEEP is stored PROPOSED with the Critic's reason,
         * concern and what it checked; a DROP is stored DROPPED with who dropped it (code or the Critic) and why, so nothing is
         * silently lost. The status comes from the verdict here, never from the body: a model cannot set a status, a criticality, a
         * role, a confidence or an obligation. The basis facts are this evaluation's (context only, never citations).
         * Saving sends no notification and creates no obligation: publish writes the notice, the Author's submit the obligation.
         * A repeat (a resumed run) saves nothing and answers what was saved: the SPECULATION_SAVED event is the record of "saved once".
         */
        async saveSpeculations(evaluationId, input) {
            checked(input, ['speculations', 'notKept']);
            const texts = (max, each) => (value, name) => list(value ?? [], name, max, (item, n) => string(item, n, each, { min: 0 }));
            const absent = value => value === undefined || value === null;
            const speculations = list(input.speculations, 'speculations', 20, (item, name) => {
                fields(item, ['title', 'statement', 'category', 'suggestedSeverity', 'verificationIntent', 'acceptanceCriteria', 'affectedComponents', 'affectedApis',
                    'reasoning', 'toConfirm', 'basisFactIds', 'verdict', 'criticReason', 'criticConcern', 'criticChecked', 'droppedBy', 'dropReason']);
                const verdict = oneOf(item.verdict, `${name}.verdict`, ['KEEP', 'DROP']);
                const idea = { title: string(item.title, `${name}.title`, 300), statement: string(item.statement, `${name}.statement`, 4000),
                    category: string(item.category, `${name}.category`, 100), severity: oneOf(item.suggestedSeverity, `${name}.suggestedSeverity`, SEVERITIES),
                    intent: string(item.verificationIntent, `${name}.verificationIntent`, 2000),
                    criteria: list(item.acceptanceCriteria, `${name}.acceptanceCriteria`, 20, (criterion, n) => string(criterion, n, 4000, { min: 0 }), { min: 1 }),
                    components: texts(30, 1000)(item.affectedComponents, `${name}.affectedComponents`), apis: texts(30, 1000)(item.affectedApis, `${name}.affectedApis`),
                    reasoning: string(item.reasoning, `${name}.reasoning`, 1000), toConfirm: string(item.toConfirm, `${name}.toConfirm`, 1000),
                    basis: ids(item.basisFactIds, `${name}.basisFactIds`, 50), verdict,
                    criticReason: string(item.criticReason, `${name}.criticReason`, 1500, { optional: true }),
                    criticConcern: string(item.criticConcern, `${name}.criticConcern`, 800, { optional: true, min: 0 }) ?? '',
                    criticChecked: string(item.criticChecked, `${name}.criticChecked`, 800, { optional: true }),
                    droppedBy: null, dropReason: null };
                // The Critic's words come as a pair: what it said and what it checked.
                if ((idea.criticReason === null) !== (idea.criticChecked === null)) throw invalid(`${name}: the Critic's reason and what it checked come together.`);
                if (verdict === 'KEEP') {
                    if (!absent(item.droppedBy) || !absent(item.dropReason)) throw invalid(`${name}: a kept idea has no drop fields.`);
                    if (idea.criticReason === null) throw invalid(`${name}: a kept idea carries the Critic's reason and what it checked.`);
                } else {
                    idea.droppedBy = oneOf(item.droppedBy, `${name}.droppedBy`, ['CODE', 'CRITIC']);
                    idea.dropReason = string(item.dropReason, `${name}.dropReason`, 1500);
                    if (idea.droppedBy === 'CRITIC' && idea.criticReason === null) throw invalid(`${name}: an idea the Critic dropped keeps the Critic's reason and what it checked.`);
                }
                return idea;
            });
            if (speculations.filter(x => x.verdict === 'KEEP').length > 10) throw invalid('speculations: at most 10 kept ideas.');
            const notKept = list(input.notKept ?? [], 'notKept', 60, (detail, name) => string(detail, name, 2000));
            return db.transaction(async c => {
                const status = await lockedStatus(c, evaluationId);
                if (FINAL.includes(status)) throw new InputError('EVALUATION_FINAL', `This evaluation is ${status.toLowerCase()}.`, 409);
                if (status !== 'ANALYSING') throw new InputError('EVALUATION_NOT_ANALYSING', 'Speculated ideas are saved while the agents are still working.', 409);
                const earlier = (await c.query("SELECT data FROM evaluation_events WHERE evaluation_id = $1 AND kind = 'SPECULATION_SAVED' ORDER BY seq LIMIT 1", [evaluationId])).rows[0];
                if (earlier) { const was = JSON.parse(earlier.data); return { saved: was.kept, dropped: was.dropped, notKept: was.notKept, alreadySaved: true }; }
                const wanted = [...new Set(speculations.flatMap(x => x.basis))];
                const known = Number((await c.query('SELECT count(*) AS n FROM facts WHERE evaluation_id = $1 AND id = ANY($2)', [evaluationId, wanted])).rows[0].n);
                if (known !== wanted.length) throw new InputError('FACT_UNKNOWN', 'An idea may only name this evaluation\'s facts as its basis.', 400);
                const at = iso(), stamp = i => new Date(Date.parse(at) + i).toISOString();   // a millisecond apart: the order is kept
                for (const [i, x] of speculations.entries())
                    await c.query(`INSERT INTO speculated_obligations (id, evaluation_id, title, statement, category, suggested_severity, verification_intent, acceptance_criteria,
                        affected_components, affected_apis, proposer_reasoning, to_confirm, basis_fact_ids, critic_reason, critic_concern, critic_checked, status, dropped_by, drop_reason, created_at)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
                    [randomUUID(), evaluationId, x.title, x.statement, x.category, x.severity, x.intent, x.criteria, x.components, x.apis, x.reasoning, x.toConfirm, x.basis,
                        x.criticReason, x.criticConcern, x.criticChecked, x.verdict === 'KEEP' ? 'PROPOSED' : 'DROPPED', x.droppedBy, x.dropReason, stamp(i)]);
                const counts = { kept: speculations.filter(x => x.verdict === 'KEEP').length, dropped: speculations.filter(x => x.verdict === 'DROP').length, notKept: notKept.length };
                await event(c, evaluationId, 'SPECULATION_SAVED', `Speculated ideas saved: ${counts.kept} kept, ${counts.dropped} dropped, ${counts.notKept} not kept.`, { data: counts });
                return { saved: counts.kept, dropped: counts.dropped, notKept: counts.notKept };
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

        // --- index records and RAG rows (P-32 slice 5); per application -------------------------------------------
        /**
         * Starts one source's index run (RUNNING). A run left RUNNING for over an hour is a crashed pass: it is closed as
         * FAILED INDEX_INTERRUPTED first. Another pass already indexing this source: 409 INDEX_BUSY.
         */
        async startIndexRun(applicationId, input) {
            checked(input, ['target', 'trigger', 'evaluationId', 'fromVersion']);
            const target = oneOf(input.target, 'target', INDEX_TARGETS), trigger = oneOf(input.trigger, 'trigger', INDEX_TRIGGERS);
            const evaluationId = input.evaluationId === undefined || input.evaluationId === null ? null : ids([input.evaluationId], 'evaluationId', 1)[0];
            const fromVersion = string(input.fromVersion, 'fromVersion', 200, { optional: true });
            if ((trigger === 'EVALUATE') !== (evaluationId !== null)) throw invalid('An evaluation id is given exactly when the trigger is EVALUATE.');
            return db.transaction(async c => {
                await application(c, applicationId);
                if (evaluationId && !(await c.query('SELECT 1 FROM evaluations WHERE id = $1 AND application_id = $2', [evaluationId, applicationId])).rows.length)
                    throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found for this application.', 404);
                const at = iso(), cutoff = new Date(Date.parse(at) - STALE_INDEX_MS).toISOString();
                await c.query(`UPDATE index_runs SET status = 'FAILED', failure_code = 'INDEX_INTERRUPTED',
                    note = 'The pass stopped without finishing (the agents service restarted or crashed).', finished_at = $1
                    WHERE application_id = $2 AND target = $3 AND status = 'RUNNING' AND started_at < $4`, [at, applicationId, target, cutoff]);
                const runId = randomUUID();
                try {
                    await c.query(`INSERT INTO index_runs (id, application_id, evaluation_id, trigger, target, status, from_version, started_at)
                        VALUES ($1, $2, $3, $4, $5, 'RUNNING', $6, $7)`, [runId, applicationId, evaluationId, trigger, target, fromVersion, at]);
                } catch (error) {
                    if (error?.code === '23505') throw new InputError('INDEX_BUSY', 'Another pass is indexing this source.', 409);
                    throw error;
                }
                return { runId };
            });
        },

        /** Ends a RUNNING index run with its outcome; a run already ended is left as it is ({ finished: false }). */
        async finishIndexRun(applicationId, runId, input) {
            checked(input, ['status', 'toVersion', 'added', 'updated', 'removed', 'failureCode', 'note']);
            const status = oneOf(input.status, 'status', ['DONE', 'FAILED', 'SKIPPED']), toVersion = string(input.toVersion, 'toVersion', 200, { optional: true });
            const added = count(input.added ?? 0, 'added'), updated = count(input.updated ?? 0, 'updated'), removed = count(input.removed ?? 0, 'removed');
            const failureCode = matching(input.failureCode, 'failureCode', TOOL_ERROR, { optional: true }), note = string(input.note, 'note', 2000, { optional: true });
            if ((status !== 'DONE') !== (failureCode !== null)) throw invalid('A FAILED or SKIPPED run has a failure code; a DONE run has none.');
            return db.transaction(async c => {
                await application(c, applicationId);
                const ended = await c.query(`UPDATE index_runs SET status = $1, to_version = $2, items_added = $3, items_updated = $4, items_removed = $5, failure_code = $6,
                    note = $7, finished_at = $8 WHERE id = $9 AND application_id = $10 AND status = 'RUNNING'`,
                [status, toVersion, added, updated, removed, failureCode, note, iso(), runId, applicationId]);
                return { finished: ended.rowCount === 1 };
            });
        },

        /** Where a source was last read ({} before its first pass). */
        async indexCursor(applicationId, input) {
            checked(input, ['target']);
            const target = oneOf(input.target, 'target', INDEX_TARGETS);
            return db.transaction(async c => {
                await application(c, applicationId);
                const row = (await c.query('SELECT cursor FROM index_cursors WHERE application_id = $1 AND target = $2', [applicationId, target])).rows[0];
                return { cursor: row ? JSON.parse(row.cursor) : {} };
            }, true);
        },

        async saveIndexCursor(applicationId, input) {
            checked(input, ['target', 'cursor']);
            const target = oneOf(input.target, 'target', INDEX_TARGETS), cursor = object(input.cursor, 'cursor', 4000);
            return db.transaction(async c => {
                await application(c, applicationId);
                await c.query(`INSERT INTO index_cursors (application_id, target, cursor, updated_at) VALUES ($1, $2, $3, $4)
                    ON CONFLICT (application_id, target) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = EXCLUDED.updated_at`, [applicationId, target, cursor, iso()]);
                return { saved: true };
            });
        },

        /** Each row's key and content digest in one collection of this application: what a pass need not embed again. */
        async ragDigests(applicationId, input) {
            checked(input, ['collection']);
            const { keys } = collection(input.collection), table = input.collection;
            return db.transaction(async c => {
                await application(c, applicationId);
                const rows = await scoped(c, applicationId, async () => (await c.query(
                    `SELECT ${keys.map(quoted).join(', ')}, content_digest FROM ${quoted(table)} WHERE application_id = $1`, [applicationId])).rows);
                return { rows: rows.map(r => ({ key: keys.map(k => r[k]), digest: r.content_digest })) };
            });
        },

        /**
         * The application's own indexed Jira issues (stories, bugs, incidents) for typed text, to choose one to import.
         * Called by the backend itself, never from a request body, and scoped to the application (P-29).
         * - Words: every typed word (at most 6) is a substring of the summary (better) or of the indexed text, or the
         *   text is the issue's own key (best). Case is ignored; `%`, `_` and `\` are plain characters.
         * - Meaning: when `vector` is given, rows embedded by that same `model` whose cosine similarity reaches
         *   MIN_SIMILARITY are listed too. Vectors of another model are never compared.
         * Ranked: key, summary, text, then similarity, then newest; at most 20, one row per issue key.
         * Returns { indexed: issues held for the application, indexedAt: the newest pass (null when none), issues }.
         */
        async searchIssues(applicationId, { text, vector = null, model = null }) {
            const typed = string(text, 'text', 100);
            const words = [...new Set(typed.split(/\s+/).filter(Boolean))].slice(0, SEARCH_WORDS);
            if (!words.length) throw invalid('text: at least one word.');
            const literal = vector === null ? null : embedding(vector, 'vector');
            if (literal) matching(model, 'model', EMBEDDING_MODEL);
            const params = [applicationId, typed.trim().toUpperCase()];
            const like = words.map(word => { params.push(likePattern(word)); return `$${params.length}`; });
            const allWords = column => `(${like.map(p => `${column} ILIKE ${p} ESCAPE '\\'`).join(' AND ')})`;
            let similarity = 'NULL::float8';
            if (literal) {
                params.push(literal, model);
                similarity = `CASE WHEN embedding_model = $${params.length} THEN 1 - (embedding OPERATOR(extensions.<=>) $${params.length - 1}::extensions.vector) END`;
            }
            const union = ISSUE_COLLECTIONS.map(table => `SELECT issue_key, issue_type, status, issue_updated, summary, content, embedding, embedding_model, indexed_at
                FROM ${quoted(table)} WHERE application_id = $1`).join(' UNION ALL ');
            const matches = `WITH hits AS (${union}), scored AS (
                SELECT issue_key, issue_type, status, issue_updated, summary,
                  CASE WHEN upper(issue_key) = $2 THEN 3 WHEN ${allWords('summary')} THEN 2 WHEN ${allWords('content')} THEN 1 ELSE 0 END AS lexical,
                  ${similarity} AS similarity FROM hits)
                SELECT issue_key, issue_type, status, issue_updated, summary FROM scored WHERE lexical > 0 OR similarity >= ${MIN_SIMILARITY}
                ORDER BY lexical DESC, similarity DESC NULLS LAST, issue_updated DESC, issue_key LIMIT ${SEARCH_RESULTS * 3}`;
            return db.transaction(async c => {
                await application(c, applicationId);
                return scoped(c, applicationId, async () => {
                    const held = (await c.query(`WITH hits AS (${union}) SELECT count(*)::int AS n, max(indexed_at) AS at FROM hits`, [applicationId])).rows[0];
                    if (!held.n) return { indexed: 0, indexedAt: null, issues: [] };
                    const seen = new Set(), issues = [];
                    for (const r of (await c.query(matches, params)).rows) {
                        if (seen.has(r.issue_key) || issues.length >= SEARCH_RESULTS) continue;
                        seen.add(r.issue_key);
                        issues.push({ key: r.issue_key, summary: r.summary, type: r.issue_type, status: r.status, updated: r.issue_updated });
                    }
                    return { indexed: held.n, indexedAt: held.at, issues };
                });
            });
        },

        /**
         * Saves up to 20 rows of one collection with their embeddings (1536 finite numbers each), inserted or replaced by
         * key. The digest is computed here, from the embedding model and the row's text. A value the column refuses: 400.
         */
        async saveRagRows(applicationId, input) {
            checked(input, ['collection', 'embeddingModel', 'rows']);
            const { keys, columns } = collection(input.collection), table = input.collection;
            const model = matching(input.embeddingModel, 'embeddingModel', EMBEDDING_MODEL);
            const rows = list(input.rows, 'rows', 20, (row, name) => {
                fields(row, [...columns, 'embedding']);
                const values = columns.map(column => {
                    const value = row[column] ?? null;
                    if (LIST_COLUMNS.has(column))
                        return list(value ?? [], `${name}.${column}`, 500, (item, n) => string(item, n, 1000, { min: 0 }));
                    return keys.includes(column) || column === 'content' ? string(value, `${name}.${column}`, 20000, { min: column === 'content' ? 0 : 1 })
                        : string(value, `${name}.${column}`, 20000, { optional: true, min: 0 });
                });
                return { values, content: row.content, vector: embedding(row.embedding, `${name}.embedding`) };
            }, { min: 1 });
            const updates = [...columns.filter(c => !keys.includes(c)), 'content_digest', 'embedding', 'embedding_model', 'indexed_at']
                .map(c => `${quoted(c)} = EXCLUDED.${quoted(c)}`).join(', ');
            const n = columns.length;
            const sql = `INSERT INTO ${quoted(table)} (id, application_id, ${columns.map(quoted).join(', ')}, content_digest, embedding, embedding_model, indexed_at)
                VALUES ($1, $2, ${columns.map((_, i) => `$${i + 3}`).join(', ')}, $${n + 3}, $${n + 4}::extensions.vector, $${n + 5}, $${n + 6})
                ON CONFLICT (application_id, ${keys.map(quoted).join(', ')}) DO UPDATE SET ${updates}`;
            return db.transaction(async c => {
                await application(c, applicationId);
                const at = iso();
                try {
                    await scoped(c, applicationId, async () => {
                        for (const row of rows)
                            await c.query(sql, [randomUUID(), applicationId, ...row.values, sha256(`${model}\n${row.content}`), row.vector, model, at]);
                    });
                } catch (error) {
                    // A value the column's own rule refuses (CHECK, NOT NULL, a malformed array or date): the batch is not saved.
                    if (['23514', '23502', '22P02', '22001'].includes(error?.code)) throw new InputError('RAG_ROW_INVALID', 'A row does not fit its collection; nothing was saved.', 400);
                    throw error;
                }
                return { saved: rows.length };
            });
        },

        /** Removes rows of one collection of this application by key (rows no longer in their source). */
        async removeRagRows(applicationId, input) {
            checked(input, ['collection', 'keys']);
            const { keys } = collection(input.collection), table = input.collection;
            const gone = list(input.keys, 'keys', 1000, (key, name) => list(key, name, keys.length, (part, n) => string(part, n, 2000), { min: keys.length }));
            const sql = `DELETE FROM ${quoted(table)} WHERE application_id = $1 AND ${keys.map((k, i) => `${quoted(k)} = $${i + 2}`).join(' AND ')}`;
            return db.transaction(async c => {
                await application(c, applicationId);
                const removed = await scoped(c, applicationId, async () => {
                    let n = 0;
                    for (const key of gone) n += (await c.query(sql, [applicationId, ...key])).rowCount;
                    return n;
                });
                return { removed };
            });
        },

        // --- the agents' own SQL (P-32 slice 6; P-23, P-29) --------------------------------------------------------
        /**
         * Runs one query an agent wrote, over the tenant's RAG collections. The agents service has already checked it
         * (layer 1: PostgreSQL's parser, one plain SELECT on the collections). Here the database layers, which are the
         * boundary: the tenant's read-only login (SELECT on the collections only), its connection scoped to this
         * evaluation's application by its own process id (written by this backend, confirmed by the reader, removed
         * afterwards), a READ ONLY transaction, a 10 s timeout, and the extended protocol, which refuses a second
         * statement; afterwards DISCARD ALL, so no session state reaches the next query on that pooled connection.
         * At most 200 rows; the embedding column is never returned; every value is PostgreSQL's text.
         * Only while the evaluation's agents are working (INDEXING or ANALYSING).
         */
        async query(evaluationId, input) {
            checked(input, ['sql', 'vector']);
            const sql = string(input.sql, 'sql', MAX_SQL);
            const vector = input.vector === undefined || input.vector === null ? null : embedding(input.vector, 'vector');
            const slug = tenantSlug(database), schema = `tenant_${slug}`;
            const { app, binding } = await db.transaction(async c => {
                const row = (await c.query('SELECT application_id, status FROM evaluations WHERE id = $1', [evaluationId])).rows[0];
                if (!row) throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
                if (!['INDEXING', 'ANALYSING'].includes(row.status))
                    throw new InputError('EVALUATION_NOT_RUNNING', 'Agent queries run only while the evaluation\'s agents are working.', 409);
                const binding = (await c.query("SELECT config, secret_ciphertext, key_id FROM store_bindings WHERE scope = 'TENANT' AND kind = 'VECTOR'")).rows[0];
                return { app: row.application_id, binding };
            }, true);
            if (!binding?.secret_ciphertext) throw new InputError('VECTOR_STORE_NOT_CONFIGURED', 'This tenant has no read-only login for agent queries.', 409);
            if (!sealer) throw keyMissing();
            const password = sealer.open({ ciphertext: binding.secret_ciphertext, keyId: binding.key_id }, ...storeSecretScope(slug, 'VECTOR'));
            const client = await (await readerPool(JSON.parse(binding.config).role, password)).connect();
            let healthy = true;
            try {
                const pid = client.processID;
                await db.transaction(c => c.query(`INSERT INTO rag_scopes (pid, application_id, evaluation_id, set_at) VALUES ($1, $2, $3, $4)
                    ON CONFLICT (pid) DO UPDATE SET application_id = EXCLUDED.application_id, evaluation_id = EXCLUDED.evaluation_id, set_at = EXCLUDED.set_at`,
                [pid, app, evaluationId, iso()]));
                try {
                    const seen = (await client.query(`SELECT application_id FROM ${quoted(schema)}.rag_scopes WHERE pid = pg_backend_pid()`)).rows;
                    if (seen.length !== 1 || seen[0].application_id !== app) throw new InputError('SCOPE_NOT_SET', 'The read scope could not be confirmed.', 503);
                    await client.query('BEGIN READ ONLY');
                    let result;
                    try {
                        await client.query(`SET LOCAL search_path TO ${quoted(schema)}, extensions`);
                        await client.query("SET LOCAL statement_timeout = '10s'");
                        result = await client.query({ text: sql, values: vector ? [vector] : [], queryMode: 'extended', rowMode: 'array', types: RAW_TEXT });
                        await client.query('COMMIT');
                    } catch (error) {
                        await client.query('ROLLBACK').catch(() => { healthy = false; });
                        const first = String(error?.message ?? 'unknown error').split('\n')[0].slice(0, 300);
                        throw new InputError('SQL_FAILED', `The database refused the query: ${first}`, 422);
                    } finally {
                        // Nothing the query set (a session SET survives COMMIT), prepared or held stays for the next one.
                        await client.query('DISCARD ALL').catch(() => { healthy = false; });
                    }
                    const names = result.fields.map(f => f.name);
                    const rows = result.rows.slice(0, MAX_ROWS).map(values => Object.fromEntries(names.flatMap((name, i) =>
                        name === 'embedding' ? [] : [[name, values[i] === null ? null : String(values[i]).slice(0, MAX_VALUE)]])));
                    return { rows, truncated: result.rows.length > MAX_ROWS };
                } finally {
                    await db.transaction(c => c.query('DELETE FROM rag_scopes WHERE pid = $1', [pid])).catch(() => { healthy = false; });
                }
            } catch (error) {
                if (!(error instanceof InputError)) healthy = false;
                throw error;
            } finally {
                client.release(!healthy);   // a connection in doubt is closed, never reused
            }
        },

        /** Closes the read-only pools (the service's own pool is closed by the service). */
        async close() {
            const pools = [...readers.values()];
            readers.clear();
            await Promise.allSettled(pools.map(pool => pool.end()));
        },
    };
}
