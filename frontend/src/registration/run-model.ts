import type { LineAction } from './plan-model';

/** What GET /api/frozen-sets/:setId/runs answers (spec/verification-workflow/SPEC-test-execution.md). */
export type RunStatus = 'WAITING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'TIMED_OUT' | 'CANCELLED';
export type Outcome = 'FAILED_AT_CHECK' | 'DID_NOT_REACH' | 'MISSING' | 'SKIPPED' | 'PASSED';
export interface RunCounts { readonly tests: number; readonly passed: number; readonly failed: number; readonly notReached: number; readonly skipped: number; readonly missing: number }
export interface RunSummary {
  readonly id: string; readonly number: number; readonly planId: string; readonly planVersion: number; readonly trial: boolean;
  readonly status: RunStatus; readonly step: string | null; readonly headSha: string; readonly automationCommit: string; readonly automationRepository: string;
  readonly githubUrl: string | null; readonly createdBy: string; readonly createdAt: string; readonly finishedAt: string | null; readonly cancelRequestedBy: string | null;
  readonly failure: { readonly code: string; readonly message: string } | null;
  /** The planned tests only. Null while there are no results, and when the results do not count. */
  readonly counts: RunCounts | null; readonly problem: string | null;
}
export interface RunError { readonly message: string; readonly cut: boolean; readonly path: string | null; readonly line: number | null; readonly check: boolean }
/** One time a test ran: once for each browser, and again for each retry. */
export interface TestTime {
  readonly outcome: Outcome; readonly project: string; readonly attempt: number; readonly durationMs: number; readonly reason: string;
  readonly moreErrors: number; readonly errors: readonly RunError[];
}
export interface TestResult {
  readonly path: string; readonly line: number; readonly title: string; readonly environment: boolean; readonly planned: boolean;
  readonly outcome: Outcome; readonly times: readonly TestTime[];
}
export interface RunLine {
  readonly obligationId: string; readonly title: string; readonly action: LineAction; readonly mode: 'EXTEND' | 'REPLACE' | null;
  readonly tests: readonly { readonly path: string; readonly line: number }[];
}
export interface RunDetail extends RunSummary {
  readonly results: { readonly counts: boolean; readonly problem: string | null; readonly errors: readonly string[]; readonly tests: readonly TestResult[] } | null;
  readonly lines: readonly RunLine[];
}
export interface RunsData {
  readonly planId: string | null; readonly planDigest: string | null; readonly canStart: boolean; readonly canCancel: boolean;
  readonly startBlocked: { readonly code: string; readonly message: string } | null; readonly latest: RunDetail | null; readonly history: readonly RunSummary[];
  readonly earlierFailures: readonly { readonly number: number; readonly runId: string; readonly title: string; readonly path: string }[];
}

/** Worst first, the order the page lists them in. */
export const OUTCOMES: readonly Outcome[] = ['FAILED_AT_CHECK', 'DID_NOT_REACH', 'MISSING', 'SKIPPED', 'PASSED'];
export const isActive = (run: RunSummary) => run.finishedAt === null;
export const runName = (run: RunSummary) => `${run.trial ? 'Trial run' : 'Run'} ${run.number}`;

/** What the planned tests did, without the kinds there are none of. */
export function countWords(counts: RunCounts): string {
  const words: [number, string][] = [[counts.failed, 'failed at its check'], [counts.notReached, 'did not reach its check'], [counts.missing, 'missing'], [counts.skipped, 'skipped'], [counts.passed, 'passed']];
  return `${counts.tests} planned ${counts.tests === 1 ? 'test' : 'tests'}: ${words.filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`).join(', ')}`;
}

/** The tests of a run that belong to one obligation of its plan, worst first. */
export const testsFor = (line: RunLine, tests: readonly TestResult[]) => worstFirst(tests.filter(t => line.tests.some(p => p.path === t.path && p.line === t.line)));
export const worstFirst = (tests: readonly TestResult[]) => [...tests].sort((a, b) => OUTCOMES.indexOf(a.outcome) - OUTCOMES.indexOf(b.outcome));

/** Nothing is open: counted, not a trial, and every obligation of the plan had tests that check it, all passed. */
export const allPassed = (run: RunDetail) => !run.trial && !!run.counts && run.counts.passed === run.counts.tests
  && run.lines.every(l => l.action === 'RUN' && l.tests.length > 0);
