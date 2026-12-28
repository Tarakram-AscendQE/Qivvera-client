import type { Answered, Conflict } from './conflict-model';

/** What GET /api/frozen-sets/:setId/plans answers (spec/verification-workflow/SPEC-verification-plan.md). */
export type LineAction = 'RUN' | 'UPDATE' | 'WRITE' | 'GAP' | 'UNDECIDED';
export interface PlaceOfTest { readonly path: string; readonly startLine: number }
export interface NamedTest extends PlaceOfTest { readonly title: string; readonly fullTitle: string; readonly modifier: string }
export interface PlannedTest extends NamedTest { readonly ambiguous: boolean; readonly checks: 'ALL' | 'PART'; readonly by: string }
export interface PlanLine {
  readonly obligationId: string; readonly title: string; readonly statement: string; readonly action: LineAction; readonly mode: 'EXTEND' | 'REPLACE' | null;
  readonly reason: string; readonly tests: readonly PlannedTest[]; readonly together: { readonly by: string } | null;
  readonly case: { readonly action: 'NONE' | 'UPDATE' | 'WRITE' | 'NOT_PLANNED'; readonly keys: readonly string[]; readonly reason: string };
  /** `check` is null when the policy check was made before it was recorded, and '' when the policy names none. */
  readonly policies: readonly { readonly policyId: string; readonly check: string | null }[];
  readonly named: readonly { readonly check: string; readonly test: NamedTest | null }[];
  /** The questions about its tests as this version holds them; a plan from before there were any has none. */
  readonly conflicts?: readonly (PlaceOfTest & { readonly id: string; readonly answer: Answered | null })[];
  readonly changes: readonly { readonly by: string; readonly what: string; readonly reason: string }[];
}
export interface Suite extends NamedTest { readonly included: boolean }
export interface PlanBody {
  readonly trial: boolean; readonly pins: { readonly headSha: string; readonly automationCommit: string };
  readonly xray: { readonly read: boolean; readonly note: string | null }; readonly environment: NamedTest | null;
  readonly lines: readonly PlanLine[]; readonly suites: readonly Suite[];
}
export interface Plan {
  readonly id: string; readonly version: number; readonly digest: string; readonly automationRepository: string; readonly body: PlanBody;
  readonly createdBy: string; readonly createdAt: string; readonly approval: { readonly approvedBy: string; readonly approvedAt: string } | null;
  readonly staleReason: string | null; readonly blockers: readonly { readonly code: string; readonly message: string }[];
  /** Why this plan could not be run. It does not stop approval: a plan may only ask for tests to be written. */
  readonly runProblem?: { readonly code: string; readonly message: string } | null;
}
export interface PlanVersion {
  readonly id: string; readonly version: number; readonly createdBy: string; readonly createdAt: string; readonly approvedBy: string | null; readonly approvedAt: string | null;
}
export interface PlanData {
  readonly coverageCheckId: string | null; readonly makeBlocked: { readonly code: string; readonly message: string } | null;
  readonly canMake: boolean; readonly canChange: boolean; readonly canApprove: boolean; readonly canAnswer: boolean;
  /** Every question about a test at this plan's automation commit, with all its answers: also what came after the plan was approved. */
  readonly conflicts: readonly Conflict[];
  readonly plan: Plan | null; readonly history: readonly PlanVersion[]; readonly tests: readonly NamedTest[] | null;
}
/** One change the Author asks for; the server checks it and writes the next version. */
export type Operation = Readonly<Record<string, string | number | boolean>>;

export const placeOf = (t: PlaceOfTest) => `${t.startLine} ${t.path}`;
/** A question must be answered, or the obligation was found to be wrong: nothing else can be decided for the line first. */
export const waits = (line: PlanLine) => (line.conflicts ?? []).some(q => !q.answer || q.answer.answer === 'OBLIGATION_WRONG');
export const ENVIRONMENT_CHECK = 'V1/qe-runs-head-commit';

/** Tests that can be added: they run as written, and a run's result can be matched to them by a title that is fixed and unique. */
export function addable(tests: readonly NamedTest[], line: PlanLine): NamedTest[] {
  const seen = new Map<string, number>(), planned = new Set(line.tests.map(placeOf));
  const disputed = new Set((line.conflicts ?? []).filter(q => q.answer?.answer !== 'NO_CONFLICT').map(placeOf));
  for (const t of tests) seen.set(t.title, (seen.get(t.title) ?? 0) + 1);
  return tests.filter(t => !t.modifier && t.title !== ENVIRONMENT_CHECK && seen.get(t.title) === 1 && !t.title.includes('${') && !planned.has(placeOf(t)) && !disputed.has(placeOf(t)));
}

/** What the plan holds, without the kinds there are none of. */
export function planCounts(body: PlanBody): string {
  const words: [LineAction, string][] = [['UNDECIDED', 'undecided'], ['WRITE', 'to write'], ['UPDATE', 'to update'], ['GAP', 'with a gap'], ['RUN', 'to run']];
  return words.map(([action, word]) => [body.lines.filter(l => l.action === action).length, word] as const).filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`).join(', ');
}
