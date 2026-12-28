/** What GET /api/frozen-sets/:setId/coverage answers (spec/verification-workflow/SPEC-test-coverage.md). */
export type CoverageStatus = 'COVERED' | 'NEEDS_UPDATE' | 'MISSING' | 'NOT_CONFIRMED' | 'NOT_CHECKED';
export interface CoverageMatch {
  readonly source: 'SCRIPT' | 'CASE'; readonly verdict: 'COVERS' | 'PARTIAL' | 'CONFLICT' | null; readonly quote: string | null; readonly reason: string | null;
  readonly candidate: readonly string[];
  /** Only for CONFLICT: the words of the obligation, or of a policy linked to it, that the test contradicts. */
  readonly obligationQuote?: string;
  readonly path?: string; readonly title?: string; readonly startLine?: number; readonly endLine?: number; readonly modifier?: string;
  readonly key?: string; readonly summary?: string;
}
export interface CoverageItem {
  readonly obligationId: string; readonly scriptStatus: CoverageStatus; readonly scriptReason: string;
  readonly caseStatus: CoverageStatus; readonly caseReason: string; readonly matches: readonly CoverageMatch[];
}
export interface CoverageCheck {
  readonly id: string; readonly number: number; readonly outOfDate: boolean; readonly trial: boolean;
  readonly status: 'RUNNING' | 'DONE' | 'FAILED'; readonly timedOut: boolean; readonly automationRepository: string; readonly automationCommit: string | null;
  readonly automationTests: number | null; readonly caseNote: string | null; readonly caseTotal: number; readonly aiConfirmed: boolean;
  readonly note: string | null; readonly failureMessage: string | null; readonly startedBy: string; readonly startedAt: string;
  readonly items: readonly CoverageItem[];
}
export interface CoverageData {
  readonly automationConfigured: boolean; readonly agentsConfigured: boolean;
  readonly ai: { readonly available: boolean; readonly model: string | null };
  readonly roundId: string | null; readonly trialRequired: boolean; readonly canStart: boolean; readonly checks: readonly CoverageCheck[];
}
