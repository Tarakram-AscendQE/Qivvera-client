import type { Answered, Conflict } from './conflict-model';
import type { LineAction } from './plan-model';
import type { Outcome } from './run-model';

/** What GET /api/frozen-sets/:setId/results answers (spec/verification-workflow/SPEC-disposition.md). */
export type Disposition = 'READY' | 'NOT_READY' | 'INDETERMINATE';
export type State = 'SUPPORTED' | 'VIOLATED' | 'INSUFFICIENT' | 'NOT_ASSESSED';
export type Why = 'PASSED' | 'FAILED' | 'COULD_NOT_RUN' | 'RUN_DOES_NOT_COUNT' | 'NO_TEST' | 'NO_TEST_RAN' | 'PART_ONLY' | 'TEST_OUTDATED' | 'TEST_WRONG' | 'OBLIGATION_WRONG';
export interface ResultTest {
  readonly path: string; readonly line: number; readonly title: string; readonly checks: 'ALL' | 'PART';
  /** Null when the plan did not have it run for this obligation. */
  readonly outcome: Outcome | null; readonly reason: string;
  /** The answered question that says this test is wrong for this obligation, so that it does not count. */
  readonly conflictId?: string | null;
}
/** One time a test found the obligation broken, in any run of this commit. */
export interface Failure {
  readonly runId: string; readonly runNumber: number; readonly automationCommit: string; readonly path: string; readonly line: number; readonly title: string;
  readonly message: string; readonly cut: boolean; readonly at: { readonly path: string | null; readonly line: number | null } | null;
  readonly conflictId?: string | null;
}
export interface ResultItem {
  readonly obligationId: string; readonly title: string; readonly statement: string; readonly state: State; readonly why: Why;
  readonly severity: string; readonly severityStated: boolean; readonly policies: readonly { readonly policyId: string; readonly policyObligationId: string }[];
  readonly plan: { readonly action: LineAction; readonly mode: string | null; readonly reason: string };
  readonly tests: readonly ResultTest[]; readonly failures: readonly Failure[];
}
export interface ResultBody {
  readonly disposition: Disposition; readonly code: string; readonly headline: string; readonly pins: { readonly headSha: string; readonly automationCommit: string };
  readonly plan: { readonly id: string; readonly version: number; readonly approvedBy: string; readonly approvedAt: string };
  readonly run: { readonly id: string; readonly number: number; readonly githubUrl: string | null; readonly automationRepository: string };
  readonly items: readonly ResultItem[]; readonly damagedRuns: readonly number[];
  /** The answered questions this result counted, as they were then. */
  readonly conflicts: readonly (Omit<Conflict, 'answers'> & { readonly answer: Answered })[];
  readonly warnings: readonly { readonly path: string; readonly line: number; readonly title: string; readonly outcome: Outcome }[];
}
/** `body` is null when the stored record no longer matches its digest. */
export interface ResultDetail {
  readonly id: string; readonly number: number; readonly digest: string; readonly createdAt: string; readonly damaged: boolean; readonly staleReason: string | null; readonly body: ResultBody | null;
}
export interface ResultSummary {
  readonly id: string; readonly number: number; readonly createdAt: string; readonly damaged: boolean; readonly disposition: Disposition | null; readonly headline: string | null; readonly runNumber: number | null;
}
/** One time an Author had a failed test compared with its obligation. `found`: whether they disagree; null until it is done. */
export interface Comparison {
  readonly id: string; readonly obligationId: string; readonly automationCommit: string; readonly path: string; readonly line: number;
  readonly status: 'RUNNING' | 'DONE' | 'FAILED'; readonly timedOut: boolean; readonly found: boolean | null; readonly failureMessage: string | null; readonly askedBy: string;
}
export interface ResultsData {
  readonly frozenSetId: string; readonly latest: ResultDetail | null; readonly none: { readonly code: 'NO_RUN' | 'TRIAL' | 'NOT_MADE'; readonly message: string } | null; readonly history: readonly ResultSummary[];
  /** Every question about a test of this frozen set as it is now, and every comparison asked for. */
  readonly conflicts: readonly Conflict[]; readonly checks: readonly Comparison[]; readonly canAnswer: boolean;
  /** For an Author: the model a comparison would use, or why none can be asked for. */
  readonly ask: { readonly model: string | null; readonly blocked: string | null } | null;
}

export const DISPOSITION: Record<Disposition, string> = { READY: 'READY', NOT_READY: 'NOT READY', INDETERMINATE: 'INDETERMINATE' };

/** What stands in the way of READY first: what could not be checked when that decided the result, else what is broken. */
export function byUrgency(body: ResultBody): ResultItem[] {
  const order: State[] = body.disposition === 'INDETERMINATE' ? ['NOT_ASSESSED', 'VIOLATED', 'INSUFFICIENT', 'SUPPORTED'] : ['VIOLATED', 'INSUFFICIENT', 'NOT_ASSESSED', 'SUPPORTED'];
  return [...body.items].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));
}

/** The same test, as it is at one commit, can have failed in several runs: said once, with its newest message and every run. */
export interface FailedTest { readonly key: string; readonly newest: Failure; readonly runs: readonly number[] }
export function failuresByTest(failures: readonly Failure[]): FailedTest[] {
  const tests = new Map<string, { key: string; newest: Failure; runs: number[] }>();
  for (const f of failures) {
    const key = `${f.automationCommit} ${f.line} ${f.path} ${f.title}`, found = tests.get(key);
    if (found) found.runs.unshift(f.runNumber); else tests.set(key, { key, newest: f, runs: [f.runNumber] });
  }
  return [...tests.values()];
}
export const runWords = (numbers: readonly number[]) =>
  numbers.length === 1 ? `run ${numbers[0]}` : `runs ${numbers.slice(0, -1).join(', ')} and ${numbers[numbers.length - 1]}`;
/** Whether a question or a comparison is about this failed test, at the commit it ran at. */
export const isAbout = (f: Failure, obligationId: string, x: { readonly obligationId: string; readonly automationCommit: string; readonly path: string }, line: number) =>
  x.obligationId === obligationId && x.automationCommit === f.automationCommit && x.path === f.path && line === f.line;
export const itemHeading = (obligationId: string) => `result-item-${obligationId}`;
