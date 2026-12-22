/**
 * The frozen obligation set (spec module frozen-set): what a Policy Authority approved for one pull request's exact
 * head commit, kept as written forever.
 *
 * - Only when every obligation of the evaluation is ACCEPTED or REJECTED (Q6: yes), and only for the set the page
 *   showed: the request lists each obligation and version it saw; anything else is 409 SET_CHANGED.
 * - The body is canonical JSON (keys sorted at every level): the obligations with their versions, decisions, the
 *   facts and the digests of the evidence they quote, the head and base SHA, the model, and the index versions the
 *   agents read. Its SHA-256 is stored and checked again on every read and export.
 * - Body v2 (sets frozen from this build on) adds what an obligation made from a speculated idea rests on: the Critic's reason,
 *   concern and checked text, the Speculator's reasoning, what would confirm it and the Author's note (all read from the idea's
 *   immutable row), and how many kept ideas no Author submitted or dismissed. Sets frozen earlier stay v1: they are read and
 *   their digest checked from the stored body exactly as before, so nothing about them changes.
 * - One transaction: the set, its items, the evaluation FROZEN (final), an event, and Authors notified. The database
 *   refuses any later change or deletion of a set (trigger), and the web login can only insert and read.
 */
import { createHash, randomUUID } from 'node:crypto';
import { fields, identifier, actorEmail, text, InputError } from '../workflow-input.mjs';
import { refuseArchivedChange } from '../change-archive.mjs';
import { requireActive } from './generations.mjs';

const REVIEWING = ['AWAITING_REVIEW', 'IN_REVIEW'];

/** JSON with object keys sorted at every level, so the same content always has the same digest. */
export function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
    return JSON.stringify(value ?? null);
}
export const digestOf = body => `sha256:${createHash('sha256').update(canonical(body)).digest('hex')}`;

/** What a speculated obligation rests on, as frozen: the idea, the Critic's words and the Author's note. Text only; none of it is a fact or a source. */
import { loadQuality, speculationState } from './quality-load.mjs';

const speculationOf = r => ({ ideaId: r.id, criticReason: r.critic_reason, criticConcern: r.critic_concern, criticChecked: r.critic_checked, reasoning: r.proposer_reasoning,
    toConfirm: r.to_confirm, note: r.note, submittedBy: r.decided_by, submittedAt: r.decided_at });

export function createFreezing({ db, access, canRead, iso, event, notify }) {
    async function setView(c, row) {
        const items = (await c.query('SELECT obligation_id, obligation_version, decision, decided_by, decided_at FROM frozen_set_items WHERE set_id = $1 ORDER BY obligation_id',
            [row.id])).rows;
        const body = JSON.parse(row.body);
        return { id: row.id, evaluationId: row.evaluation_id, version: Number(row.version), changeId: row.change_id, revisionId: row.revision_id, headSha: row.head_sha,
            indexVersions: JSON.parse(row.index_versions), digest: row.digest, digestVerified: digestOf(body) === row.digest, approvedBy: row.approved_by,
            rationale: row.rationale, approvedAt: row.approved_at, body,
            items: items.map(i => ({ obligationId: i.obligation_id, obligationVersion: Number(i.obligation_version), decision: i.decision, decidedBy: i.decided_by, decidedAt: i.decided_at })) };
    }

    return {
        async freeze(evaluationId, input, session) {
            const email = actorEmail(session).trim().toLowerCase(), eid = identifier(evaluationId, 'Evaluation');
            const created = await db.transaction(async c => {
                await c.query('SELECT c.id FROM changes c JOIN evaluations e ON e.change_id = c.id WHERE e.id = $1 FOR UPDATE OF c', [eid]);
                const evaluation = (await c.query('SELECT * FROM evaluations WHERE id = $1 FOR UPDATE', [eid])).rows[0];
                if (!evaluation) throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
                await access(c, evaluation.application_id, email, 'POLICY_AUTHORITY', 'freeze obligation sets');
                await refuseArchivedChange(c, evaluation.change_id);
                if (!session.roles?.includes('POLICY_AUTHORITY')) throw new InputError('FORBIDDEN', 'Only a workspace Policy Authority can freeze a set.', 403);
                fields(input ?? {}, ['rationale', 'expected']);
                const rationale = text(input?.rationale, 'Reason', 2000);
                if (rationale.length < 10) throw new InputError('INVALID_FIELD', 'Reason: at least 10 characters.');
                const expected = Array.isArray(input?.expected) ? input.expected : null;
                if (!expected || expected.some(e => !e || typeof e !== 'object' || typeof e.id !== 'string' || !Number.isSafeInteger(e.version)))
                    throw new InputError('INVALID_FIELD', 'expected: the obligations and versions the page showed.');
                if (!REVIEWING.includes(evaluation.status)) throw new InputError('EVALUATION_NOT_IN_REVIEW', `This evaluation is ${evaluation.status.toLowerCase().replace('_', ' ')}; only one in review can be frozen.`, 409);
                requireActive(evaluation);
                const obligations = (await c.query(`SELECT o.id, o.version, o.statement, o.criticality, w.review_state, d.title, d.category, d.verification_intent,
                    d.acceptance_criteria, d.affected_components, d.affected_apis, d.origin FROM obligation_details d JOIN obligations o ON o.id = d.obligation_id
                    JOIN obligation_workflow w ON w.obligation_id = o.id WHERE d.evaluation_id = $1 ORDER BY o.id FOR UPDATE OF o`, [eid])).rows;
                if (!obligations.length) throw new InputError('SET_EMPTY', 'There are no obligations to freeze.', 409);
                const open = obligations.filter(o => !['ACCEPTED', 'REJECTED'].includes(o.review_state));
                if (open.length) throw new InputError('SET_NOT_DECIDED', `${open.length} obligation${open.length === 1 ? ' is' : 's are'} not yet accepted or rejected.`, 409);
                const shown = new Map(expected.map(e => [e.id, e.version]));
                if (shown.size !== obligations.length || obligations.some(o => shown.get(o.id) !== Number(o.version)))
                    throw new InputError('SET_CHANGED', 'The obligations changed since this page loaded. Reload and check them again.', 409);
                const ids = obligations.map(o => o.id);
                const decisions = (await c.query(`SELECT DISTINCT ON (obligation_id) obligation_id, action, actor, created_at FROM obligation_history
                    WHERE obligation_id = ANY($1) AND action IN ('ACCEPT', 'REJECT') ORDER BY obligation_id, version DESC`, [ids])).rows;
                const evidence = (await c.query(`SELECT of.obligation_id, f.id AS fact_id, f.statement, f.kind, f.step_key, ci.quote, e.label, e.kind AS evidence_kind, e.external_ref,
                    e.source_version, e.content_digest FROM obligation_facts of JOIN facts f ON f.id = of.fact_id LEFT JOIN fact_citations ci ON ci.fact_id = f.id
                    LEFT JOIN evidence_items e ON e.id = ci.evidence_item_id WHERE of.obligation_id = ANY($1) ORDER BY of.obligation_id, f.id, e.label, ci.quote`, [ids])).rows;
                // What each speculated obligation rests on, from the idea it was made from (immutable once submitted), and how many kept ideas nobody triaged.
                const ideas = new Map((await c.query('SELECT * FROM speculated_obligations WHERE evaluation_id = $1 AND obligation_id = ANY($2)', [eid, ids])).rows.map(r => [r.obligation_id, r]));
                const missing = obligations.filter(o => o.origin === 'SPECULATED' && !ideas.has(o.id));
                if (missing.length) throw new InputError('SET_INCONSISTENT', `${missing.length} obligation${missing.length === 1 ? ' is' : 's are'} marked speculated but no recorded idea is behind ${missing.length === 1 ? 'it' : 'them'}, so the set cannot be frozen.`, 409);
                const untriaged = Number((await c.query("SELECT count(*) AS n FROM speculated_obligations WHERE evaluation_id = $1 AND status = 'PROPOSED'", [eid])).rows[0].n);
                const runs = (await c.query(`SELECT DISTINCT ON (target) target, status, to_version, failure_code FROM index_runs WHERE evaluation_id = $1
                    ORDER BY target, started_at DESC, id DESC`, [eid])).rows;
                const indexVersions = Object.fromEntries(runs.map(r => [r.target, { status: r.status, version: r.to_version, failureCode: r.failure_code }]));
                const app = (await c.query('SELECT name FROM applications WHERE id = $1', [evaluation.application_id])).rows[0];
                const version = Number((await c.query('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM frozen_obligation_sets WHERE evaluation_id = $1', [eid])).rows[0].v);
                const at = iso();
                // The card as the Authority could see it now, recorded in the set (inside the digest) so a later read shows this and never a recomputation.
                const spec = await speculationState(c, eid);
                const ideaRows = spec.state === 'DONE' ? (await c.query('SELECT status, dropped_by, obligation_id FROM speculated_obligations WHERE evaluation_id = $1', [eid])).rows
                    .map(r => ({ status: r.status, droppedBy: r.dropped_by, obligationId: r.obligation_id })) : [];
                const forCard = obligations.map(o => ({ id: o.id, origin: o.origin, reviewState: o.review_state,
                    facts: [...new Set(evidence.filter(e => e.obligation_id === o.id).map(e => e.fact_id))].map(fid => {
                        const rows = evidence.filter(e => e.obligation_id === o.id && e.fact_id === fid);
                        return { id: fid, kind: rows[0].kind, step: rows[0].step_key, statement: rows[0].statement, citations: rows.filter(r => r.label).map(r => ({ evidenceKind: r.evidence_kind })) };
                    }) }));
                const { quality, strengths } = await loadQuality(c, eid, forCard, spec, ideaRows, at);
                const body = {
                    kind: 'qivvera.frozen-obligation-set/v2', evaluationId: eid, version, application: { id: evaluation.application_id, name: app?.name ?? '' },
                    changeId: evaluation.change_id, revisionId: evaluation.revision_id,
                    pullRequest: { repository: evaluation.repository, number: Number(evaluation.pull_number), url: evaluation.pr_url, headSha: evaluation.head_sha, baseSha: evaluation.base_sha },
                    model: evaluation.llm_model, indexVersions, approvedBy: email, approvedAt: at, rationale, speculation: { untriaged }, quality,
                    obligations: obligations.map(o => {
                        const decision = decisions.find(d => d.obligation_id === o.id);
                        const mine = evidence.filter(e => e.obligation_id === o.id);
                        return { id: o.id, version: Number(o.version), title: o.title, statement: o.statement, criticality: o.criticality, category: o.category,
                            acceptanceCriteria: o.acceptance_criteria, verificationIntent: o.verification_intent, affectedComponents: o.affected_components,
                            affectedApis: o.affected_apis, origin: o.origin, decision: o.review_state, decidedBy: decision?.actor ?? null, decidedAt: decision?.created_at ?? null,
                            speculation: ideas.has(o.id) ? speculationOf(ideas.get(o.id)) : null, strength: strengths[o.id],
                            facts: [...new Set(mine.map(m => m.fact_id))].map(id => {
                                const rows = mine.filter(m => m.fact_id === id);
                                return { statement: rows[0].statement, kind: rows[0].kind, citations: rows.filter(r => r.label).map(r => ({ label: r.label, quote: r.quote,
                                    evidenceKind: r.evidence_kind, externalRef: r.external_ref, sourceVersion: r.source_version, contentDigest: r.content_digest })) };
                            }) };
                    }),
                };
                const id = randomUUID();
                await c.query(`INSERT INTO frozen_obligation_sets (id, evaluation_id, version, change_id, revision_id, head_sha, index_versions, body, digest, approved_by,
                    rationale, approved_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`, [id, eid, version, evaluation.change_id, evaluation.revision_id,
                    evaluation.head_sha, JSON.stringify(indexVersions), JSON.stringify(body), digestOf(body), email, rationale, at]);
                for (const o of body.obligations)
                    await c.query('INSERT INTO frozen_set_items (set_id, obligation_id, obligation_version, decision, decided_by, decided_at) VALUES ($1, $2, $3, $4, $5, $6)',
                        [id, o.id, o.version, o.decision, o.decidedBy ?? email, o.decidedAt ?? at]);
                await c.query("UPDATE evaluations SET status = 'FROZEN', finished_at = $1, updated_at = $1 WHERE id = $2", [at, eid]);
                const accepted = body.obligations.filter(o => o.decision === 'ACCEPTED').length;
                await event(c, eid, 'FROZEN', `${email} froze the set: ${accepted} accepted, ${body.obligations.length - accepted} rejected, for ${evaluation.head_sha.slice(0, 7)}.`);
                await notify(c, evaluation.application_id, { role: 'AUTHOR' }, 'SET_FROZEN', eid, `The obligation set for pull request #${evaluation.pull_number} was frozen.`, email);
                return id;
            });
            return this.get(created, session);
        },

        async get(setId, session) {
            const email = actorEmail(session).trim().toLowerCase(), id = identifier(setId, 'Frozen set');
            return db.transaction(async c => {
                const row = (await c.query('SELECT s.*, e.application_id FROM frozen_obligation_sets s JOIN evaluations e ON e.id = s.evaluation_id WHERE s.id = $1', [id])).rows[0];
                if (!row) throw new InputError('FROZEN_SET_NOT_FOUND', 'Frozen set not found.', 404);
                await canRead(c, row.application_id, email);
                return setView(c, row);
            }, true);
        },

        /** The latest frozen set of an evaluation, if any (for links). */
        async latestFor(c, evaluationId) {
            return (await c.query('SELECT id FROM frozen_obligation_sets WHERE evaluation_id = $1 ORDER BY version DESC LIMIT 1', [evaluationId])).rows[0]?.id ?? null;
        },
    };
}
