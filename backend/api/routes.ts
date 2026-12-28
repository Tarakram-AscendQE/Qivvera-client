/**
 * EVERY endpoint of the Qivvera API, in one place.
 *
 * Routes are grouped by the step of the request pipeline they run in (see app.ts). Within a group they
 * are matched in the order listed. Each endpoint function lives in its own file under ./endpoints/.
 * To add an endpoint: create the file, then add one line here.
 *
 * Endpoints in an `onlyWhen(...)` group exist only when that feature is configured, so inside them the
 * feature's repository is always present (hence `services.assurance!`).
 */
import {
  get,
  post,
  patch,
  del,
  checkQuery,
  onlyWhen,
  type Route,
} from "./common/routing.js";
import { draftSuggestionAction } from "./endpoints/drafting/draft-suggestion-action.js";
import { draftingContext } from "./endpoints/drafting/drafting-context.js";
import { exportDraftingRun } from "./endpoints/drafting/export-drafting-run.js";
import { generateDrafts } from "./endpoints/drafting/generate-drafts.js";
import { getDraftingRun } from "./endpoints/drafting/get-drafting-run.js";
import { exportImpact } from "./endpoints/impact/export-impact.js";
import { getImpact } from "./endpoints/impact/get-impact.js";
import { importSource } from "./endpoints/intake/import-source.js";
import { listChangeSources } from "./endpoints/intake/list-change-sources.js";
import { listPullRequests } from "./endpoints/intake/list-pull-requests.js";
import { listSourceEvents } from "./endpoints/intake/list-source-events.js";
import {
  receiveWebhook,
  webhookMethodNotAllowed,
} from "./endpoints/github/receive-webhook.js";
import { publishEvaluation } from "./endpoints/internal/publish-evaluation.js";
import { evaluationProgress } from "./endpoints/internal/evaluation-progress.js";
import { evaluationStatus } from "./endpoints/internal/evaluation-status.js";
import { evaluationEvent } from "./endpoints/internal/evaluation-event.js";
import { stepStart } from "./endpoints/internal/step-start.js";
import { stepFinish } from "./endpoints/internal/step-finish.js";
import { evaluationHeartbeat } from "./endpoints/internal/evaluation-heartbeat.js";
import { evidenceAdd } from "./endpoints/internal/evidence-add.js";
import { evidenceLookup } from "./endpoints/internal/evidence-lookup.js";
import { toolCallRecord } from "./endpoints/internal/tool-call-record.js";
import { factsSave } from "./endpoints/internal/facts-save.js";
import { factsList } from "./endpoints/internal/facts-list.js";
import { leadsList } from "./endpoints/internal/leads-list.js";
import { candidatesSave } from "./endpoints/internal/candidates-save.js";
import { candidatesList } from "./endpoints/internal/candidates-list.js";
import { speculationsSave } from "./endpoints/internal/speculations-save.js";
import { validationSave } from "./endpoints/internal/validation-save.js";
import { indexRunStart } from "./endpoints/internal/index-run-start.js";
import { indexRunFinish } from "./endpoints/internal/index-run-finish.js";
import { indexCursorRead } from "./endpoints/internal/index-cursor-read.js";
import { indexCursorSave } from "./endpoints/internal/index-cursor-save.js";
import { ragDigests } from "./endpoints/internal/rag-digests.js";
import { ragRowsSave } from "./endpoints/internal/rag-rows-save.js";
import { ragRowsRemove } from "./endpoints/internal/rag-rows-remove.js";
import { agentQuery } from "./endpoints/internal/agent-query.js";
import { policyMappingSave } from "./endpoints/internal/policy-mapping-save.js";
import { policyMappingFail } from "./endpoints/internal/policy-mapping-fail.js";
import { coverageSave } from "./endpoints/internal/coverage-save.js";
import { coverageFail } from "./endpoints/internal/coverage-fail.js";
import { startStepsProposalSave } from "./endpoints/internal/start-steps-proposal-save.js";
import { startStepsProposalFail } from "./endpoints/internal/start-steps-proposal-fail.js";
import { conflictCheckSave } from "./endpoints/internal/conflict-check-save.js";
import { conflictCheckFail } from "./endpoints/internal/conflict-check-fail.js";
import { listSourceRepositories } from "./endpoints/intake/list-source-repositories.js";
import { previewSource } from "./endpoints/intake/preview-source.js";
import { cancelAssessment } from "./endpoints/assurance/cancel-assessment.js";
import { exportAssessment } from "./endpoints/assurance/export-assessment.js";
import { getAssessment } from "./endpoints/assurance/get-assessment.js";
import { listAssessments } from "./endpoints/assurance/list-assessments.js";
import { approvePlan } from "./endpoints/assurance/approve-plan.js";
import { assuranceContext } from "./endpoints/assurance/assurance-context.js";
import { requestAssessment } from "./endpoints/assurance/request-assessment.js";
import { createApplication } from "./endpoints/applications/create-application.js";
import { getApplication } from "./endpoints/applications/get-application.js";
import { archiveApplication } from "./endpoints/applications/archive-application.js";
import { archiveChange } from "./endpoints/changes/archive-change.js";
import { restoreChange } from "./endpoints/changes/restore-change.js";
import { restoreApplication } from "./endpoints/applications/restore-application.js";
import { listApplications } from "./endpoints/applications/list-applications.js";
import { createChange } from "./endpoints/changes/create-change.js";
import { createRevision } from "./endpoints/changes/create-revision.js";
import { getChange } from "./endpoints/changes/get-change.js";
import { addObligation } from "./endpoints/obligations/add-obligation.js";
import { editObligation } from "./endpoints/obligations/edit-obligation.js";
import { obligationHistory } from "./endpoints/obligations/obligation-history.js";
import { reviewObligation } from "./endpoints/obligations/review-obligation.js";
import { createResolution } from "./endpoints/resolutions/create-resolution.js";
import { exportResolution } from "./endpoints/resolutions/export-resolution.js";
import { getResolution } from "./endpoints/resolutions/get-resolution.js";
import { listAssignees } from "./endpoints/resolutions/list-assignees.js";
import { listChangeResolutions } from "./endpoints/resolutions/list-change-resolutions.js";
import { listResolutions } from "./endpoints/resolutions/list-resolutions.js";
import { resolutionAction } from "./endpoints/resolutions/resolution-action.js";
import { currentSession } from "./endpoints/session/current-session.js";
import { signIn } from "./endpoints/session/sign-in.js";
import { signOut } from "./endpoints/session/sign-out.js";
import { supportInfo } from "./endpoints/support/support-info.js";
import { archiveTemplate } from "./endpoints/templates/archive-template.js";
import { createTemplate } from "./endpoints/templates/create-template.js";
import { exportTemplate } from "./endpoints/templates/export-template.js";
import { getTemplate } from "./endpoints/templates/get-template.js";
import { listTemplates } from "./endpoints/templates/list-templates.js";
import { reviseTemplate } from "./endpoints/templates/revise-template.js";
import {
  templateListQueryCheck,
  templateQueryCheck,
} from "./endpoints/templates/template-query.js";
import { health } from "./endpoints/system/health.js";
import { exportWorkspace } from "./endpoints/workspace/export-workspace.js";
import { getWorkspace } from "./endpoints/workspace/get-workspace.js";
import { getPrAssurance } from "./endpoints/pr-assurance/get-scenario.js";
import { getPrAssuranceOverview } from "./endpoints/pr-assurance/get-overview.js";
import { listGitHubPulls } from "./endpoints/pr-assurance/list-github-pulls.js";
import { connectGitHub } from "./endpoints/applications/connect-github.js";
import { checkRegistration } from "./endpoints/registrations/check-registration.js";
import { registerApplication } from "./endpoints/registrations/register-application.js";
import { getIntegrations } from "./endpoints/applications/get-integrations.js";
import { updateIntegrations } from "./endpoints/applications/update-integrations.js";
import { updateApplication } from "./endpoints/applications/update-application.js";
import { giveEmbeddingConsent } from "./endpoints/applications/give-embedding-consent.js";
import { searchJira } from "./endpoints/applications/search-jira.js";
import { previewJiraChange } from "./endpoints/applications/preview-jira-change.js";
import { captureChange } from "./endpoints/applications/capture-change.js";
import { listPulls } from "./endpoints/applications/list-pulls.js";
import { requestIndex } from "./endpoints/applications/request-index.js";
import { getReview } from "./endpoints/evaluations/get-review.js";
import { reviewEvaluationObligation } from "./endpoints/evaluations/review-evaluation-obligation.js";
import { addEvaluationObligation } from "./endpoints/evaluations/add-evaluation-obligation.js";
import { submitEvaluationObligations } from "./endpoints/evaluations/submit-evaluation-obligations.js";
import { dismissSpeculation } from "./endpoints/evaluations/dismiss-speculation.js";
import { submitSpeculation } from "./endpoints/evaluations/submit-speculation.js";
import { listNotifications } from "./endpoints/notifications/list-notifications.js";
import { freezeEvaluation } from "./endpoints/evaluations/freeze-evaluation.js";
import { getFrozenSet } from "./endpoints/frozen-sets/get-frozen-set.js";
import { exportFrozenSet } from "./endpoints/frozen-sets/export-frozen-set.js";
import { startVerification } from "./endpoints/verification/start-verification.js";
import { getVerification } from "./endpoints/verification/get-verification.js";
import { submitVerificationRound } from "./endpoints/verification/submit-verification-round.js";
import { checkAgainVerification } from "./endpoints/verification/check-again-verification.js";
import { startCoverage } from "./endpoints/verification/start-coverage.js";
import { getCoverage } from "./endpoints/verification/get-coverage.js";
import { getPlans } from "./endpoints/verification/get-plans.js";
import { makePlan } from "./endpoints/verification/make-plan.js";
import { changePlan } from "./endpoints/verification/change-plan.js";
import { cancelRun as cancelVerificationRun } from "./endpoints/verification/cancel-run.js";
import { exportResult as exportVerificationResult } from "./endpoints/verification/export-result.js";
import { getResult as getVerificationResult } from "./endpoints/verification/get-result.js";
import { getResults as getVerificationResults } from "./endpoints/verification/get-results.js";
import { getRun as getVerificationRun } from "./endpoints/verification/get-run.js";
import { getRuns as getVerificationRuns } from "./endpoints/verification/get-runs.js";
import { startRun as startVerificationRun } from "./endpoints/verification/start-run.js";
import { syncRun as syncVerificationRun } from "./endpoints/verification/sync-run.js";
import { approveVerificationPlan } from "./endpoints/verification/approve-plan.js";
import { getStartSteps } from "./endpoints/applications/get-start-steps.js";
import { approveStartSteps } from "./endpoints/applications/approve-start-steps.js";
import { getStartStepsProposals } from "./endpoints/verification/get-start-steps-proposals.js";
import { askForStartSteps } from "./endpoints/verification/ask-for-start-steps.js";
import { answerConflict } from "./endpoints/verification/answer-conflict.js";
import { askAboutTest } from "./endpoints/verification/ask-about-test.js";
import { readNotification } from "./endpoints/notifications/read-notification.js";
import { getIndexStatus } from "./endpoints/applications/get-index-status.js";
import { startEvaluation } from "./endpoints/evaluations/start-evaluation.js";
import { getEvaluation } from "./endpoints/evaluations/get-evaluation.js";
import { evaluationEvents } from "./endpoints/evaluations/evaluation-events.js";
import { cancelEvaluation } from "./endpoints/evaluations/cancel-evaluation.js";
import { listVersions } from "./endpoints/evaluations/list-versions.js";
import { activateVersion } from "./endpoints/evaluations/activate-version.js";
import { importPull } from "./endpoints/pr-assurance/import-pull.js";
import { startRun } from "./endpoints/pr-assurance/start-run.js";
import { getRun } from "./endpoints/pr-assurance/get-run.js";
import { syncRun } from "./endpoints/pr-assurance/sync-run.js";
import { listRuns } from "./endpoints/pr-assurance/list-runs.js";

/** No sign-in, any origin (GET only). */
export const publicRoutes: readonly Route[] = [
  get("/healthz", health),
  get("/readyz", health),
];

/**
 * GitHub deliveries: no session, no Origin. Authenticated only by the HMAC signature over the exact
 * body, so they run before the origin and session steps. 404 when webhooks are not enabled.
 */
export const webhookRoutes: readonly Route[] = [
  post("/api/github/webhook", receiveWebhook),
  get("/api/github/webhook", webhookMethodNotAllowed),
  patch("/api/github/webhook", webhookMethodNotAllowed),
  del("/api/github/webhook", webhookMethodNotAllowed),
];

/**
 * The agents service calling back: no session or Origin, the service token only. Inside the served tenant (mounted
 * after the tenant scope). Only when the deployment has an agents service; otherwise the path does not exist.
 */
export const internalRoutes: readonly Route[] = [
  ...onlyWhen(
    ({ evaluation }) => !!evaluation?.agentsConfigured,
    [
      post("/internal/evaluations/:evaluationId/publish", publishEvaluation),
      // P-32: the agents service's PostgreSQL reads and writes (backend/server/evaluation/agents-store.mjs).
      post("/internal/evaluations/:evaluationId/progress", evaluationProgress),
      post("/internal/evaluations/:evaluationId/status", evaluationStatus),
      post("/internal/evaluations/:evaluationId/events", evaluationEvent),
      post("/internal/evaluations/:evaluationId/steps", stepStart),
      post("/internal/evaluations/:evaluationId/steps/finish", stepFinish),
      post(
        "/internal/evaluations/:evaluationId/heartbeat",
        evaluationHeartbeat,
      ),
      post("/internal/evaluations/:evaluationId/evidence", evidenceAdd),
      post(
        "/internal/evaluations/:evaluationId/evidence/lookup",
        evidenceLookup,
      ),
      post("/internal/evaluations/:evaluationId/tool-calls", toolCallRecord),
      post("/internal/evaluations/:evaluationId/facts", factsSave),
      post("/internal/evaluations/:evaluationId/facts/list", factsList),
      post("/internal/evaluations/:evaluationId/leads/list", leadsList),
      post("/internal/evaluations/:evaluationId/candidates", candidatesSave),
      post(
        "/internal/evaluations/:evaluationId/candidates/list",
        candidatesList,
      ),
      post("/internal/evaluations/:evaluationId/validation", validationSave),
      post(
        "/internal/evaluations/:evaluationId/speculations",
        speculationsSave,
      ),
      post("/internal/applications/:applicationId/index-runs", indexRunStart),
      post(
        "/internal/applications/:applicationId/index-runs/:runId/finish",
        indexRunFinish,
      ),
      post(
        "/internal/applications/:applicationId/index-cursors/read",
        indexCursorRead,
      ),
      post(
        "/internal/applications/:applicationId/index-cursors",
        indexCursorSave,
      ),
      post("/internal/applications/:applicationId/rag/digests", ragDigests),
      post("/internal/applications/:applicationId/rag/rows", ragRowsSave),
      post("/internal/applications/:applicationId/rag/remove", ragRowsRemove),
      post("/internal/evaluations/:evaluationId/query", agentQuery),
      // Verification of a frozen set, step 1: a round's results (policy-mapping-results.mjs).
      post("/internal/policy-mapping-rounds/:roundId/save", policyMappingSave),
      post("/internal/policy-mapping-rounds/:roundId/fail", policyMappingFail),
      post("/internal/coverage-checks/:checkId/save", coverageSave),
      post("/internal/coverage-checks/:checkId/fail", coverageFail),
      post("/internal/conflict-checks/:checkId/save", conflictCheckSave),
      post("/internal/conflict-checks/:checkId/fail", conflictCheckFail),
      post("/internal/start-steps-proposals/:proposalId/save", startStepsProposalSave),
      post("/internal/start-steps-proposals/:proposalId/fail", startStepsProposalFail),
    ],
  ),
];

/** No sign-in yet; writes must come from the workspace origin. */
export const signInRoutes: readonly Route[] = [post("/api/session", signIn)];

/** Signed in; reads only, so no CSRF token is needed. */
export const sessionRoutes: readonly Route[] = [
  get("/api/session", currentSession),
  get("/api/support-info", supportInfo),
];

/** Signed in; every write carries the CSRF token. */
export const workspaceRoutes: readonly Route[] = [
  del("/api/session", signOut),

  // Workspace, applications, changes, requirements (obligations) and revisions
  get("/api/workspace", getWorkspace),
  get("/api/export", exportWorkspace),
  get("/api/applications", listApplications),
  post("/api/applications", createApplication),
  post("/api/changes", createChange),
  get("/api/applications/:applicationId", getApplication),
  post("/api/applications/:applicationId/archive", archiveApplication),
  post("/api/applications/:applicationId/restore", restoreApplication),
  get("/api/changes/:changeId", getChange),
  post("/api/changes/:changeId/archive", archiveChange),
  post("/api/changes/:changeId/restore", restoreChange),
  post("/api/changes/:changeId/obligations", addObligation),
  patch("/api/obligations/:obligationId", editObligation),
  post("/api/obligations/:obligationId/review", reviewObligation),
  get("/api/obligations/:obligationId/history", obligationHistory),
  post("/api/changes/:changeId/revisions", createRevision),

  // Assurance: verification plans and assessment runs (only when assurance is configured).
  // There is no worker claim, completion, evidence-upload or arbitrary URL endpoint.
  ...onlyWhen(
    ({ assurance }) => !!assurance,
    [
      get("/api/changes/:changeId/assurance-context", assuranceContext),
      post("/api/changes/:changeId/assurance-plan", approvePlan),
      post("/api/changes/:changeId/assessments", requestAssessment),
      get("/api/changes/:changeId/assessments", listAssessments),
      post("/api/assessments/:runId/cancel", cancelAssessment),
      get("/api/assessments/:runId", getAssessment),
      get("/api/assessments/:runId/export", exportAssessment),
    ],
  ),

  // Resolution of findings (only when the resolution workflow is configured).
  // There is deliberately no resolve-by-status, waive, evidence-delete or verdict-edit endpoint.
  ...onlyWhen(
    ({ resolution }) => !!resolution,
    [
      get("/api/resolution-assignees", listAssignees),
      get("/api/resolutions", listResolutions),
      get("/api/changes/:changeId/resolutions", listChangeResolutions),
      post("/api/assessments/:runId/resolutions", createResolution),
      post("/api/resolutions/:resolutionId/actions", resolutionAction),
      get("/api/resolutions/:resolutionId", getResolution),
      get("/api/resolutions/:resolutionId/export", exportResolution),
    ],
  ),

  // Verification templates (only when templates are configured). Their query rules apply to every
  // method on these paths, before the endpoint is chosen.
  ...onlyWhen(
    ({ assurance }) => !!assurance?.templates,
    [
      ...checkQuery(["/api/verification-templates"], templateListQueryCheck),
      ...checkQuery(
        [
          "/api/verification-templates/:templateId",
          "/api/verification-templates/:templateId/versions",
          "/api/verification-templates/:templateId/archive",
          "/api/verification-templates/:templateId/export",
        ],
        templateQueryCheck,
      ),
      get("/api/verification-templates", listTemplates),
      get("/api/verification-templates/:templateId", getTemplate),
      get("/api/verification-templates/:templateId/export", exportTemplate),
      post("/api/verification-templates", createTemplate),
      post("/api/verification-templates/:templateId/versions", reviseTemplate),
      post("/api/verification-templates/:templateId/archive", archiveTemplate),
    ],
  ),

  // Revision impact: read-only comparison with the parent revision (only when configured).
  ...onlyWhen(
    ({ repository }) => !!repository.impact,
    [
      get("/api/changes/:changeId/impact", getImpact),
      get("/api/changes/:changeId/impact/export", exportImpact),
    ],
  ),

  // Source drafting: drafted candidates and human decisions (only when configured).
  ...onlyWhen(
    ({ repository }) => !!repository.drafting,
    [
      get("/api/changes/:changeId/drafting", draftingContext),
      post("/api/changes/:changeId/drafting-runs", generateDrafts),
      post(
        "/api/drafting-runs/:runId/suggestions/:suggestionId/actions",
        draftSuggestionAction,
      ),
      get("/api/drafting-runs/:runId", getDraftingRun),
      get("/api/drafting-runs/:runId/export", exportDraftingRun),
    ],
  ),

  // GitHub intake: pull-request source context, open-PR list and webhook activity (only when configured). No GitHub writes.
  ...onlyWhen(
    ({ intake }) => !!intake,
    [
      get("/api/source-repositories", listSourceRepositories),
      post("/api/source-previews", previewSource),
      post("/api/source-imports", importSource),
      get("/api/changes/:changeId/source-imports", listChangeSources),
      get("/api/applications/:applicationId/pull-requests", listPullRequests),
      get("/api/applications/:applicationId/source-events", listSourceEvents),
    ],
  ),

  // PR assurance add-on (only when switched on), per application. The browser sends an application id
  // and a PR number: each application's repositories and token are stored by the server, and every
  // commit is read from GitHub by the server.
  ...onlyWhen(
    ({ prAssurance }) => !!prAssurance,
    [
      post("/api/applications/:applicationId/github", connectGitHub),
      get("/api/pr-assurance", getPrAssuranceOverview),
      get("/api/pr-assurance/applications/:applicationId", getPrAssurance),
      get(
        "/api/pr-assurance/applications/:applicationId/github-pulls",
        listGitHubPulls,
      ),
      post(
        "/api/pr-assurance/applications/:applicationId/pulls/:pullNumber/import",
        importPull,
      ),
      post(
        "/api/pr-assurance/applications/:applicationId/pulls/:pullNumber/runs",
        startRun,
      ),
      get(
        "/api/pr-assurance/applications/:applicationId/pulls/:pullNumber/runs",
        listRuns,
      ),
      get("/api/pr-assurance/runs/:runId", getRun),
      post("/api/pr-assurance/runs/:runId/sync", syncRun),
    ],
  ),

  // Obligation workflow (only when switched on): registering an application with its development, policies and
  // automation repositories, Jira, Xray and OpenRouter. Every credential is checked before it is saved, stored
  // encrypted and never returned.
  ...onlyWhen(
    ({ evaluation }) => !!evaluation,
    [
      post("/api/registrations/check", checkRegistration),
      post("/api/registrations", registerApplication),
      patch("/api/applications/:applicationId", updateApplication),
      post("/api/applications/:applicationId/embedding-consent", giveEmbeddingConsent),
      get("/api/applications/:applicationId/integrations", getIntegrations),
      patch(
        "/api/applications/:applicationId/integrations",
        updateIntegrations,
      ),
      // Change capture: from the form, or from a Jira issue (search, preview, confirm).
      get("/api/applications/:applicationId/jira/issues", searchJira),
      post(
        "/api/applications/:applicationId/changes/jira-preview",
        previewJiraChange,
      ),
      post("/api/applications/:applicationId/changes", captureChange),
      // PR evaluation: open pull requests, evaluate one at its exact head, follow and cancel.
      get("/api/applications/:applicationId/pulls", listPulls),
      post("/api/changes/:changeId/evaluations", startEvaluation),
      get("/api/evaluations/:evaluationId", getEvaluation),
      get("/api/evaluations/:evaluationId/events", evaluationEvents),
      post("/api/evaluations/:evaluationId/cancel", cancelEvaluation),
      // Versions of obligations: the change's versions, and which one is active.
      get("/api/changes/:changeId/versions", listVersions),
      post("/api/evaluations/:evaluationId/activate", activateVersion),
      // Indexing: ask the agents service for a pass; read what ran.
      post("/api/applications/:applicationId/index", requestIndex),
      get("/api/applications/:applicationId/index-status", getIndexStatus),
      // Authority review of an evaluation's obligations, and the signed-in person's notifications.
      get("/api/evaluations/:evaluationId/review", getReview),
      post(
        "/api/evaluations/:evaluationId/obligations/:obligationId/review",
        reviewEvaluationObligation,
      ),
      post(
        "/api/evaluations/:evaluationId/obligations",
        addEvaluationObligation,
      ),
      post(
        "/api/evaluations/:evaluationId/submit-for-review",
        submitEvaluationObligations,
      ),
      post(
        "/api/evaluations/:evaluationId/speculations/:speculationId/submit",
        submitSpeculation,
      ),
      post(
        "/api/evaluations/:evaluationId/speculations/:speculationId/dismiss",
        dismissSpeculation,
      ),
      get("/api/notifications", listNotifications),
      post("/api/notifications/:notificationId/read", readNotification),
      // The frozen obligation set: freeze (Policy Authority), read and export (any role).
      post("/api/evaluations/:evaluationId/freeze", freezeEvaluation),
      get("/api/frozen-sets/:setId", getFrozenSet),
      get("/api/frozen-sets/:setId/export", exportFrozenSet),
      // Verification of a frozen set, step 1: policy mapping. Start (Author), read (any role).
      post("/api/frozen-sets/:setId/verification", startVerification),
      post("/api/frozen-sets/:setId/verification/check-again", checkAgainVerification),
      get("/api/frozen-sets/:setId/verification", getVerification),
      post("/api/frozen-sets/:setId/coverage", startCoverage),
      get("/api/frozen-sets/:setId/coverage", getCoverage),
      post("/api/frozen-sets/:setId/plans", makePlan),
      get("/api/frozen-sets/:setId/plans", getPlans),
      post("/api/plans/:planId/versions", changePlan),
      post("/api/plans/:planId/approve", approveVerificationPlan),
      // A test that disagrees with its obligation: an Author says which to follow.
      post("/api/test-conflicts/:conflictId/answer", answerConflict),
      // How the execution worker installs and starts an application: any role reads the steps, an Author approves a new version.
      get("/api/applications/:applicationId/start-steps", getStartSteps),
      post("/api/applications/:applicationId/start-steps", approveStartSteps),
      // The Execution Agent proposes them, before the first run or after a run that could not start. Its answer comes from the agents service.
      get("/api/frozen-sets/:setId/start-steps-proposals", getStartStepsProposals),
      post("/api/frozen-sets/:setId/start-steps-proposals", askForStartSteps),
      // Running an approved plan's tests. No route takes a result: only the execution worker, a separate program, saves one.
      post("/api/plans/:planId/runs", startVerificationRun),
      get("/api/frozen-sets/:setId/runs", getVerificationRuns),
      get("/api/verification-runs/:runId", getVerificationRun),
      post("/api/verification-runs/:runId/sync", syncVerificationRun),
      post("/api/verification-runs/:runId/cancel", cancelVerificationRun),
      get("/api/frozen-sets/:setId/results", getVerificationResults),
      get("/api/verification-results/:resultId", getVerificationResult),
      get("/api/verification-results/:resultId/export", exportVerificationResult),
      // After a failure: an Author has the failed test compared with its obligation. The answer comes from the agents service.
      post("/api/verification-results/:resultId/conflict-checks", askAboutTest),
      // Submit a round: the Author's decision on every proposed link.
      post("/api/policy-mapping-rounds/:roundId/submit", submitVerificationRound),
    ],
  ),
];
