/**
 * The Workspace page's four application counts, worked out on the server from the records it lists in the same
 * response, so each count matches the cards its filter shows. Every count is over all registered applications,
 * archived ones included. Policy Authorities are held per application only with the obligation workflow
 * (application_roles, P-13): without it the count is unknown (null), never 0.
 */

/** An application as the workspace lists it: its archive state, and its active Policy Authorities when known. */
export interface ListedApplication {
  readonly id: string;
  readonly archived: boolean;
  readonly policyAuthorities: number | null;
}

export interface ApplicationSummary {
  readonly total: number;
  readonly withChanges: number;
  readonly archived: number;
  readonly withoutPolicyAuthority: number | null;
}

export function applicationSummary(applications: readonly ListedApplication[], changes: readonly { readonly applicationId: string }[]): ApplicationSummary {
  const changed = new Set(changes.map(change => change.applicationId));
  const rolesKnown = applications.every(app => app.policyAuthorities !== null);
  return {
    total: applications.length,
    withChanges: applications.filter(app => changed.has(app.id)).length,
    archived: applications.filter(app => app.archived).length,
    withoutPolicyAuthority: rolesKnown ? applications.filter(app => app.policyAuthorities === 0).length : null,
  };
}
