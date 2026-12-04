import type { PrAssuranceService } from './services.js';

const ACTIVE = ['QUEUED', 'RUNNING'];

/**
 * Adds a change's result from PR assurance: the PR whose head commit is the commit the change's current
 * revision declares. Used after withAssessmentSummary, for the workspace list and the change page, so the
 * Changes tab shows the same result as Change Assurance.
 *
 * - Only the exact declared commit counts. A later PR (another commit) never gives this revision a result;
 *   a new revision that declares that commit does.
 * - The change's own completed assessment, or one in progress, is left as it is.
 * - A run in progress shows as such until a completed result exists; a run that ended without a result,
 *   or a result whose stored evidence fails its check, gives no disposition (prAssurance says why).
 */
export async function withPrAssuranceSummary<C extends object | null>(change: C, prAssurance: PrAssuranceService | null): Promise<C | object> {
  if (!change || !prAssurance) return change;
  const record = change as Record<string, unknown> & { revision?: { sourceRevision?: unknown } };
  if (record['disposition'] || ACTIVE.includes(String(record['assessmentStatus'])) || record['assuranceError']) return change;
  const commit = record.revision?.sourceRevision ?? record['sourceRevision'];
  if (typeof record['applicationId'] !== 'string' || typeof commit !== 'string' || !commit) return change;
  const result = await prAssurance.commitResult(record['applicationId'], commit);
  if (!result) return change;
  const assessmentStatus = result.disposition ? 'COMPLETED' : ACTIVE.includes(result.latestStatus) ? result.latestStatus : record['assessmentStatus'];
  return { ...change, disposition: result.disposition, assessmentStatus, prAssurance: result };
}
