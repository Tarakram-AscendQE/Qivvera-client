/** What GET /api/frozen-sets/:setId/verification answers (spec/verification-workflow/SPEC-policy-mapping.md). */
export interface PinnedPolicy { readonly label: string; readonly policyId: string; readonly policyTitle: string; readonly policyObligationId: string; readonly statement: string }
export interface Proposal {
  readonly id: string; readonly obligationId: string; readonly policy: PinnedPolicy; readonly quote: string | null; readonly reason: string | null;
  readonly proposedBy: string; readonly unchangedSinceRound: number | null;
}
export interface Suggestion {
  readonly id: string; readonly obligationId: string; readonly title: string; readonly rule: string; readonly shownSeverity: string;
  readonly reasons: readonly { readonly text: string }[]; readonly yamlText: string;
}
export interface VerificationRound {
  readonly id: string; readonly round: number; readonly status: 'RUNNING' | 'AWAITING_AUTHOR' | 'PASSED' | 'STOPPED' | 'FAILED';
  readonly aiConfirmed: boolean; readonly timedOut: boolean; readonly note: string | null; readonly failureMessage: string | null;
  readonly startedBy: string; readonly startedAt: string; readonly proposalsDigest: string | null;
  readonly policies: readonly PinnedPolicy[]; readonly proposals: readonly Proposal[]; readonly suggestions: readonly Suggestion[];
  readonly decisions: readonly { readonly proposalId: string; readonly action: 'CONFIRM' | 'REMOVE'; readonly decidedBy: string }[];
  readonly items: readonly { readonly obligationId: string; readonly state: 'LINKED' | 'NO_POLICY' }[];
}
export interface VerificationData {
  readonly myRoles: readonly string[]; readonly agentsConfigured: boolean; readonly policiesConfigured: boolean;
  readonly ai: { readonly available: boolean; readonly model: string | null };
  readonly canStart: boolean; readonly canSubmit: boolean; readonly canCheckAgain: boolean; readonly rounds: readonly VerificationRound[];
}
/** An accepted obligation of the frozen set, as the page shows it. */
export interface FrozenObligation { readonly id: string; readonly title: string; readonly statement: string }
export interface Decision { readonly proposalId: string; readonly action: 'CONFIRM' | 'REMOVE' }
export interface AddedLink { readonly obligationId: string; readonly policyLabel: string }
