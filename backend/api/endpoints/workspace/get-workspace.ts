import { PRODUCT_VERSION } from '../../../../backend/server/release.mjs';
import { applicationSummary } from '../../common/application-summary.js';
import { withAssessmentSummary } from '../../common/assessment-summary.js';
import { reply } from '../../common/respond.js';
import { defineEndpoint } from '../../common/routing.js';

/**
 * GET /api/workspace — the summary the app loads after sign-in: applications, changes (with their latest
 * assessment), recent activity, which features are switched on, and the release. With PR assurance on,
 * each application carries its GitHub connection (repositories and rules) or null; never a token. With the obligation
 * workflow on, each also carries how many active Policy Authorities it has (a count, never who) and whether registration
 * saved a usable GitHub source (yes or no, never which repository). `applicationSummary`
 * holds the Workspace page's four application counts. Any signed-in workspace member.
 */
export const getWorkspace = defineEndpoint({
  async handle({ services: { repository, assurance, resolution, intake, prAssurance, evaluation, releaseRevision } }) {
    const applications = await repository.listApplications() as Record<string, unknown>[];
    // With PR assurance on, each application says whether it is connected to GitHub (repositories only, never the token).
    const connections = prAssurance ? await prAssurance.connections() : null;
    // With the obligation workflow on, roles are held per application (P-13): each says how many active Policy Authorities it has.
    const authorities = evaluation ? await evaluation.policyAuthorityCounts() : null;
    // Registration saves its own GitHub access, apart from the PR-assurance connection above.
    const sources = evaluation ? await evaluation.githubSourceApplications() : null;
    const changes = await repository.listChanges();
    const authoritiesOf = (app: Record<string, unknown>) => authorities ? authorities.get(String(app['id'])) ?? 0 : null;
    return reply({
      applications: applications.map(app => ({ ...app,
        ...(connections ? { github: connections.get(String(app['id'])) ?? null } : {}),
        ...(authorities ? { policyAuthorities: authoritiesOf(app) } : {}),
        ...(sources ? { githubSource: sources.has(String(app['id'])) } : {}) })),
      applicationSummary: applicationSummary(applications.map(app => ({ id: String(app['id']), archived: app['archived'] === true,
        policyAuthorities: authoritiesOf(app) })), changes.filter(change => change.archived !== true)),
      changes: await Promise.all(changes.map(change => withAssessmentSummary(change, assurance))),
      activity: await repository.listActivity(),
      capabilities: {
        registry: true, authorityDecisions: true, changeRevisions: true,
        verifierExecution: !!assurance?.enabled, evidenceCollection: !!assurance?.enabled, assuranceDisposition: !!assurance?.enabled,
        assessmentQueue: !!assurance, resolutionWorkflow: !!resolution, githubIntake: !!intake, githubWebhooks: !!intake?.webhookEnabled,
        obligationDrafting: !!repository.drafting, revisionImpact: !!repository.impact, verificationTemplates: !!assurance?.templates,
        prAssurance: !!prAssurance, githubCredentials: !!prAssurance?.credentialsReady,
        obligationWorkflow: !!evaluation, integrationCredentials: !!evaluation?.credentialsReady
      },
      storage: repository.driver, release: PRODUCT_VERSION, revision: releaseRevision, reviewMode: repository.reviewMode ?? 'not-available'
    });
  }
});
