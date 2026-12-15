/**
 * Publishing an evaluation's candidates (spec §3, D6): the agents service's last step calls the backend's internal
 * route; the backend turns each PROPOSED candidate into a DRAFT obligation through today's obligation code, so the
 * review rules stay in one place.
 *
 * - Only for the served tenant: the request names its tenant and must match this server's (from the server side).
 * - One transaction: the obligations (proposer = the person who asked for the evaluation, criticality MEDIUM — model
 *   output never sets it), their details and facts, each candidate PUBLISHED, the evaluation AWAITING_REVIEW, an
 *   event. Repeating it publishes nothing twice: an evaluation already awaiting review answers what was published.
 */
import { fields, identifier, InputError } from '../workflow-input.mjs';
import { tenantSlug } from './indexing.mjs';
import { speculationReadyMessage } from './notification-text.mjs';

const FINAL = ['FROZEN', 'CANCELLED', 'SUPERSEDED'];
class AlreadyPublished extends Error {}

export function createPublishing({ db, database, iso, event, notify }) {
    async function done(eid) {
        const rows = (await db.transaction(c => c.query("SELECT count(*) FILTER (WHERE status = 'PUBLISHED') AS published FROM obligation_candidates WHERE evaluation_id = $1",
            [eid]), true)).rows[0];
        return { published: 0, skipped: Number(rows.published), status: 'AWAITING_REVIEW' };
    }

    return {
        async publish(evaluationId, input, addGeneratedObligations) {
            fields(input ?? {}, ['tenant']);
            if (input?.tenant !== tenantSlug(database)) throw new InputError('TENANT_MISMATCH', 'This server does not serve that tenant.', 409);
            const eid = identifier(evaluationId, 'Evaluation');
            const { evaluation, candidates } = await db.transaction(async c => {
                const evaluation = (await c.query('SELECT * FROM evaluations WHERE id = $1', [eid])).rows[0];
                const candidates = evaluation ? (await c.query("SELECT * FROM obligation_candidates WHERE evaluation_id = $1 AND status = 'PROPOSED' ORDER BY created_at, id",
                    [eid])).rows : [];
                return { evaluation, candidates };
            }, true);
            if (!evaluation) throw new InputError('EVALUATION_NOT_FOUND', 'Evaluation not found.', 404);
            if (FINAL.includes(evaluation.status)) throw new InputError('EVALUATION_FINAL', `This evaluation is ${evaluation.status.toLowerCase()}.`, 409);
            if (['AWAITING_REVIEW', 'IN_REVIEW'].includes(evaluation.status)) return done(eid);
            if (evaluation.status !== 'ANALYSING') throw new InputError('EVALUATION_NOT_ANALYSING', 'Only an evaluation whose agents have finished can be published.', 409);
            const items = candidates.map(candidate => ({ statement: candidate.statement, sourceReference: `qivvera-evaluation:${eid}`,
                sourceVersion: evaluation.head_sha, generator: `evaluation ${eid}` }));
            try {
                await addGeneratedObligations(evaluation.change_id, evaluation.revision_id, items, evaluation.requested_by, { within: async (c, created) => {
                    const status = (await c.query('SELECT status FROM evaluations WHERE id = $1 FOR UPDATE', [eid])).rows[0].status;
                    if (status !== 'ANALYSING') throw new AlreadyPublished();   // a second publish got here first: roll this one back
                    const at = iso();
                    for (const [i, candidate] of candidates.entries()) {
                        const obligation = created[i];
                        const still = (await c.query('SELECT status FROM obligation_candidates WHERE id = $1 FOR UPDATE', [candidate.id])).rows[0].status;
                        if (still !== 'PROPOSED') throw new AlreadyPublished();
                        await c.query(`INSERT INTO obligation_details (obligation_id, evaluation_id, title, category, suggested_severity, verification_intent, acceptance_criteria,
                            affected_components, affected_apis, origin, candidate_id, covers, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'GENERATED', $10, $11, $12)`,
                        [obligation.id, eid, candidate.title, candidate.category, candidate.suggested_severity, candidate.verification_intent, candidate.acceptance_criteria,
                            candidate.affected_components, candidate.affected_apis, candidate.id, candidate.covers, at]);
                        for (const factId of candidate.fact_ids)
                            await c.query('INSERT INTO obligation_facts (obligation_id, obligation_version, fact_id) VALUES ($1, 1, $2)', [obligation.id, factId]);
                        await c.query("UPDATE obligation_candidates SET status = 'PUBLISHED', obligation_id = $1 WHERE id = $2", [obligation.id, candidate.id]);
                    }
                    await c.query("UPDATE evaluations SET status = 'AWAITING_REVIEW', updated_at = $1 WHERE id = $2", [at, eid]);
                    // The person who asked for the evaluation checks the drafts and submits them for an authority's review.
                    await notify(c, evaluation.application_id, { email: evaluation.requested_by }, 'REVIEW_WAITING', eid,
                        `${created.length} draft obligation${created.length === 1 ? '' : 's'} from the agents for pull request #${evaluation.pull_number} ${created.length === 1 ? 'is' : 'are'} ready for you to check and submit.`, null);
                    // The ideas the Critic kept (saved while the agents worked) wait for the same person's decision; with none kept, or when the
                    // step failed or is off, nothing is said. Written here, in this transaction, so a publish that fails leaves no notice.
                    const kept = Number((await c.query("SELECT count(*) AS n FROM speculated_obligations WHERE evaluation_id = $1 AND status = 'PROPOSED'", [eid])).rows[0].n);
                    if (kept) await notify(c, evaluation.application_id, { email: evaluation.requested_by }, 'SPECULATION_READY', eid,
                        speculationReadyMessage({ count: kept, pull: evaluation.pull_number }), null);
                    await event(c, eid, 'PUBLISHED', created.length
                        ? `${created.length} obligation${created.length === 1 ? '' : 's'} ready for a Policy Authority's review.`
                        : 'The agents proposed no obligations. A Policy Authority can still add them by hand.');
                } });
            } catch (error) {
                if (error instanceof AlreadyPublished) return done(eid);
                throw error;
            }
            return { published: candidates.length, skipped: 0, status: 'AWAITING_REVIEW' };
        },
    };
}
