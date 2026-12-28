/** A test that disagrees with its obligation, as the server stores it (spec/verification-workflow/SPEC-disposition.md). */
export type Answer = 'TEST_WRONG' | 'OBLIGATION_WRONG' | 'NO_CONFLICT';
export interface Answered {
  readonly number: number; readonly answer: Answer; readonly checks: 'ALL' | 'PART' | null; readonly reason: string; readonly by: string; readonly at: string;
}
export interface Conflict {
  readonly id: string; readonly obligationId: string; readonly automationCommit: string; readonly path: string; readonly startLine: number; readonly title: string;
  /** Both copied exactly. `policy` names the policy the second one is from; null when it is the obligation's own text. */
  readonly testQuote: string; readonly obligationQuote: string; readonly policy: string | null;
  readonly reason: string; readonly afterFailure: boolean; readonly answers: readonly Answered[];
}
/** What an Author sends. `after` is how many answers the page showed, so nobody overwrites an answer they did not see. */
export interface NewAnswer { readonly answer: Answer; readonly checks: 'ALL' | 'PART' | null; readonly reason: string; readonly after: number }

export const ANSWER: Record<Answer, string> = { TEST_WRONG: 'The test is wrong', OBLIGATION_WRONG: 'The test is right, the obligation is wrong', NO_CONFLICT: 'They do not disagree' };
export const isOpen = (q: Conflict) => q.answers.length === 0;
export const answerPath = (q: Conflict) => `/api/test-conflicts/${q.id}/answer`;
