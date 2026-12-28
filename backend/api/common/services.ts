/**
 * What an endpoint can use. The server builds one `Services` object at start-up and every endpoint
 * receives it in its context, so endpoints never create repositories or read configuration themselves.
 *
 * The repositories are the existing JavaScript modules in backend/server. Their methods validate input
 * and throw InputError with the exact messages clients see, so the types here describe only the calls
 * endpoints make. Results are sent to the client unchanged, so most are `unknown`.
 */
import type { SupportReader } from '../../../backend/server/support-info.mjs';
import type { WorkspaceAuth, WorkspaceSession } from '../../../backend/server/workspace-auth.mjs';
import type { AssetMap } from './assets.js';

export type Session = WorkspaceSession;

/** A record a write may return again (same request key): `replayed` turns 201 Created into 200 OK. */
export interface MaybeReplayed {
  readonly replayed?: boolean;
}

/** A change as stored (only the fields the API layer reads). */
export interface ChangeRecord {
  readonly id: string;
  readonly applicationId: string;
  /** Deleted with "Delete change": kept, but out of lists and counts, and read-only. */
  readonly archived?: boolean;
  readonly revision: { readonly id: string };
  readonly obligations?: readonly { readonly id: string }[];
}

/** An assessment run (only the fields the change summary reads). */
export interface AssessmentRun {
  readonly id: string;
  readonly status: string;
  readonly applicability: string;
  readonly evidenceIntegrity?: string;
  readonly disposition?: unknown;
  readonly case?: { readonly findings: readonly { readonly obligationId: string; readonly state: string; readonly evidenceIds: readonly unknown[] }[] } | null;
}

export interface PageOptions {
  readonly offset: number;
  readonly limit: number;
}

/** backend/server/workflow-repository.mjs: applications, changes, obligations, revisions. */
export interface WorkflowRepository {
  readonly workflow: true;
  /** Always 'postgres': PostgreSQL is the only database. */
  readonly driver: 'postgres';
  readonly reviewMode?: string;
  readonly impact?: ImpactReader;
  readonly drafting?: DraftingService;
  healthy(): Promise<boolean>;
  listApplications(): Promise<unknown>;
  listChanges(): Promise<readonly ChangeRecord[]>;
  listActivity(): Promise<unknown>;
  exportWorkspace(): Promise<unknown>;
  /** `within` runs on the same transaction after the application row is written (used to save its GitHub connection). */
  createApplication(input: unknown, actor: Session, options?: { within?: (client: unknown, application: { id: string }) => Promise<void> }): Promise<unknown>;
  /** `within` runs on the same transaction after the change and its first revision are written (change capture). */
  createChange(input: unknown, actor: Session, options?: { within?: (client: unknown, change: { id: string; revisionId: string }) => Promise<void> }): Promise<unknown>;
  getApplication(id: string): Promise<unknown>;
  /** Hide or show an application; history is never removed. */
  archiveApplication(id: string, input: unknown, actor: Session): Promise<unknown>;
  restoreApplication(id: string, input: unknown, actor: Session): Promise<unknown>;
  /** "Delete change" and its undo; history is never removed. */
  archiveChange(id: string, input: unknown, actor: Session): Promise<unknown>;
  restoreChange(id: string, input: unknown, actor: Session): Promise<unknown>;
  getChange(id: string, revisionId?: string): Promise<ChangeRecord | null>;
  addObligation(changeId: string, input: unknown, actor: Session): Promise<unknown>;
  addGeneratedObligations(changeId: string, revisionId: string, items: readonly unknown[], proposer: string,
    options?: { within?: (client: unknown, created: readonly { id: string }[]) => Promise<void> }): Promise<unknown>;
  editObligation(id: string, input: unknown, actor: Session): Promise<unknown>;
  transitionObligation(id: string, input: unknown, actor: Session): Promise<unknown>;
  /** The same review transition on a transaction the caller already holds (an agent-speculated obligation is created and submitted in one). */
  transitionObligationIn(client: unknown, id: string, input: unknown, actor: Session, options?: { within?: (client: unknown, done: unknown) => Promise<void> }): Promise<unknown>;
  getObligationHistory(id: string): Promise<unknown>;
  /** `within` runs on the same transaction after the revision is written (PR evaluation). */
  createRevision(changeId: string, input: unknown, actor: Session, options?: { within?: (client: unknown, revision: { id: string }) => Promise<void> }): Promise<unknown>;
}

/** backend/server/impact: read-only comparison of a revision with its parent. */
export interface ImpactReader {
  get(changeId: string, revisionId: string): Promise<unknown>;
}

/** backend/server/drafting: source-grounded drafts and their human decisions. */
export interface DraftingService {
  getContext(changeId: string, revisionId: string | undefined, page: PageOptions): Promise<unknown>;
  generate(changeId: string, input: unknown, session: Session): Promise<MaybeReplayed>;
  act(runId: string, suggestionId: string, input: unknown, session: Session): Promise<unknown>;
  get(runId: string): Promise<unknown>;
}

/** backend/server/assurance/repository.mjs: plans, assessment runs and their evidence. */
export interface AssuranceRepository {
  readonly enabled?: boolean;
  readonly templates?: TemplateRepository;
  listRuns(changeId: string, revisionId: string | null): Promise<readonly AssessmentRun[]>;
  getContext(changeId: string, revisionId: string | null): Promise<unknown>;
  approvePlan(changeId: string, input: unknown, session: Session): Promise<MaybeReplayed>;
  requestRun(changeId: string, input: unknown, session: Session): Promise<unknown>;
  cancel(runId: string, session: Session): Promise<unknown>;
  getRun(runId: string): Promise<unknown>;
}

/** backend/server/templates: versioned verification templates. */
export interface TemplateRepository {
  list(options: { readonly offset: number; readonly limit: number; readonly includeArchived: boolean }): Promise<unknown>;
  get(templateId: string, options: { readonly versionId: string | null }): Promise<unknown>;
  create(input: unknown, session: Session): Promise<MaybeReplayed>;
  revise(templateId: string, input: unknown, session: Session): Promise<MaybeReplayed>;
  archive(templateId: string, input: unknown, session: Session): Promise<unknown>;
}

/** backend/server/resolution/repository.mjs: tracking findings to a verified correction. */
export interface ResolutionRepository {
  listAssignees(): Promise<unknown>;
  list(options: PageOptions & { readonly changeId?: string }): Promise<unknown>;
  create(runId: string, input: unknown, session: Session): Promise<MaybeReplayed>;
  act(resolutionId: string, input: unknown, session: Session): Promise<unknown>;
  get(resolutionId: string): Promise<unknown>;
  export(resolutionId: string): Promise<unknown>;
}

/** backend/server/intake/repository.mjs: GitHub pull-request source context. */
export interface IntakeRepository {
  listRepositories(): Promise<unknown>;
  preview(input: unknown, session: Session): Promise<unknown>;
  importPreview(input: unknown, session: Session): Promise<MaybeReplayed>;
  list(changeId: string): Promise<unknown>;
  /** Open pull requests of the application's connected repositories, with their import state. */
  listPulls(applicationId: string, session: Session): Promise<unknown>;
  /** True when a webhook secret is configured (schema 9). */
  readonly webhookEnabled: boolean;
  /** Constant-time HMAC SHA-256 check of the exact body against X-Hub-Signature-256. */
  verifyWebhook(raw: Buffer, signature: string | string[] | undefined): boolean;
  /** Stores one verified delivery (idempotent by delivery ID) and the events it records. */
  receiveWebhook(delivery: { readonly deliveryId: string; readonly event: string; readonly payload: unknown }): Promise<{ readonly outcome: string; readonly reason?: string; readonly duplicate?: boolean }>;
  /** The latest webhook event per pull request for one application. */
  listSourceEvents(applicationId: string, session: Session): Promise<unknown>;
}

/** A GitHub connection as pages see it: repositories, their ids and the rules source. Never the token. */
export interface PrAssuranceConnection {
  readonly applicationId: string;
  readonly app: { readonly repository: string; readonly repositoryId: number };
  readonly tests: { readonly repository: string; readonly repositoryId: number; readonly ref: string };
  readonly profiles: { readonly repository: string; readonly repositoryId: number; readonly commit: string };
  readonly rules: unknown;
  readonly configuredBy: string;
  readonly configuredAt: string;
}

/** Checked with GitHub; `save` encrypts the token for the new application id and writes on the caller's transaction. */
export interface PreparedConnection {
  readonly summary: unknown;
  save(client: unknown, applicationId: string): Promise<void>;
}

/** backend/server/pr-assurance/service.mjs: PR assurance per application (each with its own GitHub token). */
export interface PrAssuranceService {
  readonly credentialsReady: boolean;
  prepareConnection(input: unknown, session: Session, role?: string): Promise<PreparedConnection>;
  connect(applicationId: string, input: unknown, session: Session): Promise<unknown>;
  connections(): Promise<Map<string, PrAssuranceConnection>>;
  overview(applications: readonly { readonly id: string; readonly name?: unknown; readonly description?: unknown; readonly archived?: boolean }[], session: Session): Promise<unknown>;
  scenario(application: { readonly id: string; readonly name?: unknown }, session: Session): Promise<unknown>;
  githubPulls(applicationId: string, session: Session): Promise<unknown>;
  importPull(applicationId: string, pullNumber: number, session: Session): Promise<unknown>;
  startRun(applicationId: string, pullNumber: number, input: unknown, session: Session): Promise<unknown>;
  getRun(runId: string, session: Session): Promise<unknown>;
  syncRun(runId: string, session: Session): Promise<unknown>;
  listRuns(applicationId: string, pullNumber: number, session: Session): Promise<unknown>;
}

/** The integration result shown to people: names the integration and what to fix; never a secret. */
export interface IntegrationResult {
  readonly kind: string;
  readonly label: string;
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly note: string | null;
  readonly details: unknown;
}

/**
 * backend/server/evaluation/agents-store.mjs: the agents service's PostgreSQL reads and writes (P-32). Each takes the
 * record's id and the request body (which names the tenant) and answers JSON, or throws an InputError.
 */
export interface AgentsStore {
  progress(evaluationId: string, input: unknown): Promise<unknown>;
  setStatus(evaluationId: string, input: unknown): Promise<unknown>;
  addEvent(evaluationId: string, input: unknown): Promise<unknown>;
  startStep(evaluationId: string, input: unknown): Promise<unknown>;
  finishStep(evaluationId: string, input: unknown): Promise<unknown>;
  heartbeat(evaluationId: string, input: unknown): Promise<unknown>;
  addEvidence(evaluationId: string, input: unknown): Promise<unknown>;
  evidence(evaluationId: string, input: unknown): Promise<unknown>;
  recordToolCall(evaluationId: string, input: unknown): Promise<unknown>;
  saveFacts(evaluationId: string, input: unknown): Promise<unknown>;
  facts(evaluationId: string, input: unknown): Promise<unknown>;
  saveCandidates(evaluationId: string, input: unknown): Promise<unknown>;
  saveSpeculations(evaluationId: string, input: unknown): Promise<unknown>;
  leads(evaluationId: string, input: unknown): Promise<unknown>;
  candidates(evaluationId: string, input: unknown): Promise<unknown>;
  saveValidation(evaluationId: string, input: unknown): Promise<unknown>;
  startIndexRun(applicationId: string, input: unknown): Promise<unknown>;
  finishIndexRun(applicationId: string, runId: string, input: unknown): Promise<unknown>;
  indexCursor(applicationId: string, input: unknown): Promise<unknown>;
  saveIndexCursor(applicationId: string, input: unknown): Promise<unknown>;
  ragDigests(applicationId: string, input: unknown): Promise<unknown>;
  saveRagRows(applicationId: string, input: unknown): Promise<unknown>;
  removeRagRows(applicationId: string, input: unknown): Promise<unknown>;
  query(evaluationId: string, input: unknown): Promise<unknown>;
  close(): Promise<void>;
}

/** backend/server/evaluation/service.mjs: application registration for the obligation workflow. */
export interface EvaluationService {
  readonly credentialsReady: boolean;
  check(input: unknown, session: Session): Promise<{ readonly ok: boolean; readonly results: readonly IntegrationResult[] }>;
  register(input: unknown, session: Session, createApplication: WorkflowRepository['createApplication']):
    Promise<{ readonly saved: boolean; readonly application?: unknown; readonly results: readonly IntegrationResult[] }>;
  get(applicationId: string, session: Session): Promise<unknown>;
  update(applicationId: string, input: unknown, session: Session): Promise<{ readonly saved: boolean; readonly results: readonly IntegrationResult[] }>;
  updateApplication(applicationId: string, input: unknown, session: Session): Promise<{ readonly application: unknown }>;
  giveEmbeddingConsent(applicationId: string, input: unknown, session: Session): Promise<{ readonly created: boolean; readonly embeddingConsent: unknown }>;
  searchJira(applicationId: string, query: string, session: Session, options?: { readonly source?: 'JIRA' | undefined }): Promise<unknown>;
  previewJira(applicationId: string, input: unknown, session: Session): Promise<unknown>;
  captureChange(applicationId: string, input: unknown, session: Session, createChange: WorkflowRepository['createChange']):
    Promise<{ readonly change: unknown; readonly details: unknown } | { readonly changeId: string; readonly replayed: true }>;
  listPulls(applicationId: string, session: Session): Promise<unknown>;
  evaluate(changeId: string, input: unknown, session: Session, createRevision: WorkflowRepository['createRevision']): Promise<{ readonly evaluationId: string; readonly replayed?: true }>;
  getEvaluation(evaluationId: string, session: Session): Promise<unknown>;
  evaluationEvents(evaluationId: string, after: number, session: Session): Promise<unknown>;
  cancelEvaluation(evaluationId: string, session: Session): Promise<unknown>;
  listVersions(changeId: string, session: Session): Promise<unknown>;
  activateVersion(evaluationId: string, input: unknown, session: Session): Promise<unknown>;
  readonly agentsConfigured: boolean;
  requestIndex(applicationId: string, input: unknown, session: Session, trigger: 'REGISTRATION' | 'MANUAL'): Promise<unknown>;
  indexStatus(applicationId: string, session: Session): Promise<unknown>;
  requestRun(evaluationId: string, session: Session): Promise<unknown>;
  verifyServiceToken(header: string | undefined): boolean;
  publish(evaluationId: string, input: unknown, addGeneratedObligations: WorkflowRepository['addGeneratedObligations']): Promise<unknown>;
  readonly agentsStore: AgentsStore;
  /** backend/server/evaluation/policy-mapping-results.mjs: the agents service's results for a verification round (P-32). */
  readonly policyMappingResults: {
    save(roundId: string, input: unknown): Promise<unknown>;
    fail(roundId: string, input: unknown): Promise<unknown>;
  };
  /** backend/server/evaluation/coverage.mjs: the agents service's results for a coverage check (P-32). */
  readonly coverageResults: {
    save(checkId: string, input: unknown): Promise<unknown>;
    fail(checkId: string, input: unknown): Promise<unknown>;
  };
  /** backend/server/evaluation/test-conflicts.mjs: the agents service's answer about one failed test (P-32). */
  readonly conflictCheckResults: {
    save(checkId: string, input: unknown): Promise<unknown>;
    fail(checkId: string, input: unknown): Promise<unknown>;
  };
  /** backend/server/evaluation/start-steps-proposals.mjs: what the Execution Agent proposes as start steps (P-32). */
  readonly startStepsProposalResults: {
    save(proposalId: string, input: unknown): Promise<unknown>;
    fail(proposalId: string, input: unknown): Promise<unknown>;
  };
  reviewView(evaluationId: string, session: Session): Promise<unknown>;
  reviewAct(evaluationId: string, obligationId: string, input: unknown, session: Session, transition: WorkflowRepository['transitionObligation']): Promise<unknown>;
  reviewSubmitAll(evaluationId: string, input: unknown, session: Session, transitionIn: WorkflowRepository['transitionObligationIn']): Promise<unknown>;
  addManualObligation(evaluationId: string, input: unknown, session: Session, addGeneratedObligations: WorkflowRepository['addGeneratedObligations']): Promise<unknown>;
  dismissSpeculation(evaluationId: string, speculationId: string, input: unknown, session: Session): Promise<unknown>;
  submitSpeculation(evaluationId: string, speculationId: string, input: unknown, session: Session,
    repository: { addGeneratedObligations: WorkflowRepository['addGeneratedObligations']; transitionObligationIn: WorkflowRepository['transitionObligationIn'] }): Promise<unknown>;
  notifications(session: Session): Promise<unknown>;
  owningEvaluation(obligationId: string): Promise<string | null>;
  markNotificationRead(notificationId: string, session: Session): Promise<unknown>;
  freeze(evaluationId: string, input: unknown, session: Session): Promise<unknown>;
  /** How many active accounts hold POLICY_AUTHORITY on each application that has any (counts only, no names). */
  policyAuthorityCounts(): Promise<ReadonlyMap<string, number>>;
  /** The ids of applications whose development repository was saved at registration and is still usable. */
  githubSourceApplications(): Promise<ReadonlySet<string>>;
  frozenSet(setId: string, session: Session): Promise<{ readonly body: unknown; readonly digest: string; readonly digestVerified: boolean; readonly evaluationId: string }>;
  /** Starts round 1 of a frozen set's verification; `replayed` when the same request key was used before. */
  startVerification(setId: string, input: unknown, session: Session): Promise<{ readonly replayed: boolean; readonly round: unknown }>;
  /** The next round, after the latest one ended STOPPED or FAILED; `replayed` when the same request key was used before. */
  checkVerificationAgain(setId: string, input: unknown, session: Session): Promise<{ readonly replayed: boolean; readonly round: unknown }>;
  /** The Author's decisions on a round's links; `replayed` when the same person sent the same request key before. */
  submitVerificationRound(roundId: string, input: unknown, session: Session): Promise<{ readonly replayed: boolean; readonly round: unknown }>;
  /** Every verification round of a frozen set, with what each holds. */
  verification(setId: string, session: Session): Promise<unknown>;
  /** Starts a test coverage check of a frozen set; `replayed` when the same request key was used before. */
  startCoverage(setId: string, input: unknown, session: Session): Promise<{ readonly replayed: boolean; readonly check: unknown }>;
  /** Every coverage check of a frozen set, with its items. */
  coverage(setId: string, session: Session): Promise<unknown>;
  /** A frozen set's verification plan: the latest version, the earlier ones, and what this person may do. */
  verificationPlans(setId: string, session: Session): Promise<unknown>;
  /** Each writes one new record; `replayed` when the same request was already recorded. */
  makeVerificationPlan(setId: string, input: unknown, session: Session): Promise<{ readonly replayed: boolean; readonly plan: unknown }>;
  changeVerificationPlan(planId: string, input: unknown, session: Session): Promise<{ readonly replayed: boolean; readonly plan: unknown }>;
  approveVerificationPlan(planId: string, input: unknown, session: Session): Promise<{ readonly replayed: boolean; readonly plan: unknown }>;
  /** Has one failed test of a result compared with its obligation; `replayed` when the same request key was used before. */
  askAboutTest(resultId: string, input: unknown, session: Session): Promise<{ readonly replayed: boolean; readonly check: unknown }>;
  /**
   * An Author's answer to the question about a test that disagrees with its obligation; `replayed` when it was already recorded. `notice`:
   * what GitHub said when the pull request could not be told of the new result.
   */
  answerTestConflict(conflictId: string, input: unknown, session: Session): Promise<{ readonly replayed: boolean; readonly conflict: unknown; readonly notice: string | null }>;
  /** How one application is installed and started for a test run: the newest approved steps, or why they cannot be used. Writes nothing. */
  startSteps(applicationId: string, session: Session): Promise<unknown>;
  /** Approves start steps as the next version; `replayed` when the same request was already stored. */
  approveStartSteps(applicationId: string, input: unknown, session: Session): Promise<{ readonly replayed: boolean; readonly version: number }>;
  /** What the Execution Agent may be asked from a frozen set, and its newest proposal for the application. Writes nothing. */
  startStepsProposals(setId: string, session: Session): Promise<unknown>;
  /** Asks it for start steps, or why a run could not start; `replayed` when the same request key was used before. */
  askForStartSteps(setId: string, input: unknown, session: Session): Promise<{ readonly replayed: boolean; readonly proposal: unknown }>;
  /** A frozen set's test runs: the latest with its results, the others in short, and what this person may do. Writes nothing. */
  verificationRuns(setId: string, session: Session): Promise<unknown>;
  /** One run with its results. */
  verificationRun(runId: string, session: Session): Promise<unknown>;
  /** Has the execution worker run the tests of an approved plan, once; `replayed` when the same request key was used before. */
  startVerificationRun(planId: string, input: unknown, session: Session): Promise<{ readonly replayed: boolean; readonly run: unknown }>;
  /** How a run is now; one that no worker holds any more is ended first. The caller sends nothing: no status and no evidence. */
  syncVerificationRun(runId: string, input: unknown, session: Session): Promise<{ readonly run: unknown }>;
  cancelVerificationRun(runId: string, input: unknown, session: Session): Promise<{ readonly run: unknown }>;
  verificationResults(setId: string, session: Session): Promise<unknown>;
  verificationResult(resultId: string, session: Session): Promise<unknown>;
  verificationResultRecord(resultId: string, session: Session): Promise<{ id: string; digest: string; body: unknown }>;
}

/** The tenant a server serves, from its configuration (QIVVERA_TENANT), never from a request. */
export interface ServedTenant {
  readonly id: string;
  readonly slug: string;
  readonly schemaName: string;
}

/** backend/server/tenancy/gate.mjs: fails with TENANT_SCHEMA_OUT_OF_DATE while the tenant's schema is behind or ahead. */
export interface TenantGate {
  check(tenant: ServedTenant): Promise<void>;
}

export interface Services {
  readonly repository: WorkflowRepository;
  /** Optional features: null when not configured, and then their routes do not exist (404). */
  readonly assurance: AssuranceRepository | null;
  readonly resolution: ResolutionRepository | null;
  readonly intake: IntakeRepository | null;
  readonly prAssurance: PrAssuranceService | null;
  /** Obligation workflow (QIVVERA_OBLIGATION_WORKFLOW_ENABLED): registration with integrations. */
  readonly evaluation: EvaluationService | null;
  readonly auth: WorkspaceAuth;
  readonly readSupport: SupportReader;
  readonly assets: AssetMap;
  /** The only origin allowed to send writes (exact, from configuration). With a separate frontend, the frontend's. */
  readonly publicOrigin: string;
  /**
   * A separate frontend (QIVVERA_SEPARATE_FRONTEND, P-33): the app is served from publicOrigin by another server, so
   * this one serves the API only and allows exactly that origin by CORS. False (the default): it serves both.
   */
  readonly separateFrontend: boolean;
  /** True when hosted over HTTPS: adds Strict-Transport-Security and secure cookies. */
  readonly secureCookies: boolean;
  /** The deployed Git commit, or 'unrecorded'. */
  readonly releaseRevision: string;
  /**
   * The served tenant and its schema gate (start.mjs, api/index.mjs). Absent when the caller opened every
   * repository on one fixed schema itself, as the test fixtures do.
   */
  readonly tenant: ServedTenant | null;
  readonly tenantGate: TenantGate | null;
  /** The tenant GitHub webhook deliveries are stored in (QIVVERA_WEBHOOK_TENANT); null when webhooks are off. */
  readonly webhookTenant: ServedTenant | null;
}
