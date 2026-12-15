import type { ReactNode } from 'react';
import { NO_PULLS, type ChangePulls, type ChangeRecord } from '../change/types';
import { needsPullRequest } from '../change/pull-gate';
import { dialogHost } from '../dialogs/dialog-host';
import { createDraftingUI, type DraftingUI } from '../drafting/drafting-module';
import { createGuideUI, type GuideUI } from '../guide/guide-module';
import { createImpactUI, type ImpactUI } from '../impact/impact-module';
import { createIntakeUI, type IntakeUI } from '../intake/intake-module';
import { createPrAssuranceUI, type PrAssuranceUI } from '../pr-assurance/pr-assurance-module';
import type { PullsData } from '../registration/PullsPage';
import { createRegistrationUI, type RegistrationUI } from '../registration/registration-module';
import { prAssuranceTarget } from '../pr-assurance/targets';
import type { SessionInfo, ShellState, WorkspaceInfo } from '../shell-contract';
import { createResolutionUI, type ResolutionUI } from '../resolution/resolution-module';
import type { ResolutionPage } from '../resolution/parts';
import { createRouteLoading, untilPageAge } from '../shared/route-loading';
import { applyStoredTheme } from '../shared/theme/stored-theme';
import { createTemplatesUI, type TemplatesUI } from '../templates/templates-module';
import type { ActiveCheck } from '../visits';
import { createWorkspaceUI, type WorkspaceUI } from '../workspace/workspace-module';
import { createApiClient, type ApiError } from './api-client';
import { ErrorPage, StartupErrorPage } from './ErrorPages';
import { Frame } from './Frame';
import { createPageHost } from './page-host';
import { parseRoute, type Route } from './routes';
import { SignInPage } from './SignInPage';

/**
 * Built as /app.js (index.html loads it). The page shell: session start and sign-in, the page frame,
 * hash routing, the shared dialog and toast, and assessment polling. Screens are drawn by the screen
 * modules; buttons that carry data-action or data-resolution are handled here by delegation.
 *
 * Every route start invalidates earlier visits: an answer that arrives after the route, session or
 * dialog changed is ignored, and nothing is retried automatically.
 */

interface Session extends SessionInfo { readonly csrfToken?: unknown }
type Workspace = WorkspaceInfo & { readonly capabilities: Readonly<Record<string, unknown>>; readonly release?: unknown; readonly storage?: unknown };
type Run = { readonly status: string };

/** The shell's state. Screen modules read it; only the shell and the change loaders write it. */
interface AppState extends ShellState {
  session: Session | null;
  workspace: Workspace | null;
  change: ChangeRecord | null;
  tab: string;
  obligationsOpen?: boolean;
  selectedPull?: number | null;
  /** The list page the open change was reached from (a hash), so the change's Back link returns there. */
  changeOrigin?: string;
  assuranceContext: unknown;
  runs: readonly Run[];
  assuranceError: string | null;
  resolutions?: ResolutionPage | null;
  resolutionError?: string | null;
  sources?: unknown;
  sourceError?: string | null;
  /** The change page's Pull requests section (PR assurance for the change's application). */
  pulls?: ChangePulls;
}

// Before anything draws, so a reload in the dark theme does not flash light.
applyStoredTheme();

const root = document.querySelector('#root')!;
const modal = document.querySelector<HTMLDialogElement>('#modal')!;
const toastElement = document.querySelector('#toast')!;
const page = createPageHost(root);
/** The Q loader over the content area while a page reads its data (shared/route-loading.tsx). */
const routeLoading = createRouteLoading();
// tab '' means "not chosen": a change then opens on its pull requests, or on its requirements without PR assurance.
const S: AppState = { session: null, workspace: null, change: null, tab: '', assuranceContext: null, runs: [], assuranceError: null };
let routeGeneration = 0, renderedGeneration = 0, dialogGeneration = 0;
let pollTimer: ReturnType<typeof setTimeout> | undefined, toastTimer: ReturnType<typeof setTimeout> | undefined;

const can = (role: string): boolean => (S.session?.roles ?? []).includes(role);
const api = createApiClient(S, () => {
  clearSessionView();
  login('Your session ended. Sign in again to continue. Your saved records are retained.');
});

function toast(text: string): void {
  toastElement.textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastElement.textContent = ''; }, 5000);
}

/** A check that stays true while the same route, session and route generation are on screen. */
function viewContext(): ActiveCheck {
  const generation = routeGeneration, session = S.session, hash = location.hash;
  return () => !!session && generation === routeGeneration && session === S.session && hash === location.hash;
}

/** Closes the dialog and ends its generation, so a late save cannot act on a newer dialog. */
function closeDialog(): void {
  ++dialogGeneration;
  dialogHost.unmount();
  if (modal.open) modal.close();
  modal.replaceChildren();
}

async function refresh(): Promise<void> {
  const session = S.session, workspace = await api('/api/workspace') as Workspace;
  if (session === S.session) S.workspace = workspace;
}

// Screen modules start on first use in each session and are discarded when the session ends.
let guideUI: GuideUI | null = null, intakeUI: IntakeUI | null = null, draftingUI: DraftingUI | null = null, impactUI: ImpactUI | null = null;
let templatesUI: TemplatesUI | null = null, resolutionUI: ResolutionUI | null = null, workspaceUI: WorkspaceUI | null = null;
let prAssuranceUI: PrAssuranceUI | null = null;
let registrationUI: RegistrationUI | null = null;
const dialogServices = { toast, refresh, route, closeDialog, viewContext, dialogGeneration: () => dialogGeneration };
const guide = () => (guideUI ??= createGuideUI({ S, api, shell }));
const intake = () => (intakeUI ??= createIntakeUI({ S, api, shell, can, ...dialogServices }));
const drafting = () => (draftingUI ??= createDraftingUI({ S, api, shell, can, route, refresh }));
const impact = () => (impactUI ??= createImpactUI({ S, api, shell, route }));
const prAssurance = () => (prAssuranceUI ??= createPrAssuranceUI({ S, api, shell, route, toast }));
const registration = () => (registrationUI ??= createRegistrationUI({ S, api, shell, refresh, toast }));
const templates = () => (templatesUI ??= createTemplatesUI({ S, api, shell, can, route, refresh }));
const workspace = () => (workspaceUI ??= createWorkspaceUI({ S, api, shell, can, ...dialogServices, nextDialog: () => ++dialogGeneration, resolutionEnabled: () => !!resolutionUI }));
function resolution(): ResolutionUI {
  if (!resolutionUI) {
    resolutionUI = createResolutionUI({ S, api, can, shell, ...dialogServices });
    resolutionUI.setChangeRenderer(changePage);
  }
  return resolutionUI;
}
function invalidateVisits(): void {
  for (const ui of [draftingUI, impactUI, templatesUI, resolutionUI, intakeUI, prAssuranceUI]) ui?.invalidate();
}

function clearSessionView(): void {
  Object.assign(S, { session: null, workspace: null, change: null, assuranceContext: null, runs: [], resolutions: null, sources: [], assuranceError: null, sourceError: null });
  invalidateVisits();
  guideUI = intakeUI = draftingUI = impactUI = templatesUI = resolutionUI = workspaceUI = prAssuranceUI = registrationUI = null;
  clearTimeout(pollTimer);
  clearTimeout(toastTimer);
  ++routeGeneration;
  // The route in progress is now obsolete and will not end the page loader itself.
  routeLoading.dispose();
  drawnHash = null;
  dialogHost.unmount();
  if (modal.open) modal.close();
  modal.replaceChildren();
  toastElement.textContent = '';
}

/** Draws a screen in the page frame. A screen that fails to render throws, and the route shows its error page. */
function shell(screen: ReactNode, active = 'overview', label = 'Workspace'): void {
  renderedGeneration = routeGeneration;
  const session = S.session as Session;
  const email = session.email;
  page.showScreen(screen, content => <Frame active={active} label={label} email={email} roles={session.roles} workspace={S.workspace} api={api}>{content}</Frame>);
}

function errorPage(message: string): void {
  shell(<ErrorPage message={message} />);
}

function login(error = ''): void {
  routeLoading.dispose();
  page.render(<SignInPage error={error} signIn={async fields => {
    S.session = await api('/api/session', { method: 'POST', data: fields }) as Session;
    await refresh();
    await route();
  }} />);
}

function pollAssessment(): void {
  pollTimer = setTimeout(() => {
    if (modal.open || document.hidden) pollAssessment();
    else void route({ background: true });
  }, 2500);
}

function changePage(): void {
  workspace().showChange(!!resolutionUI);
}

/** Reads the change, its assurance context, resolution items and sources, then draws the change page. */
async function showChange(target: Extract<Route, { kind: 'change' }>, current: () => boolean): Promise<void> {
  const change = await api(`/api/changes/${encodeURIComponent(target.id)}${target.revisionId ? '?revision=' + encodeURIComponent(target.revisionId) : ''}`) as ChangeRecord & { assuranceError?: { message?: string } };
  if (!current()) return;
  // Opening this change now (not a redraw or a background re-read of the one on screen).
  const entering = !S.tab || S.change?.id !== change.id;
  Object.assign(S, { change, runs: [], assuranceContext: null, assuranceError: change.assuranceError?.message ?? null, resolutions: null, resolutionError: null });
  // Capabilities are read after each answer: a workspace refresh may have replaced them meanwhile.
  if (S.workspace!.capabilities?.['assessmentQueue']) {
    try {
      const [context, runs] = await Promise.all([api(`/api/changes/${change.id}/assurance-context?revision=${change.revision.id}`), api(`/api/changes/${change.id}/assessments?revision=${change.revision.id}`)]);
      if (!current()) return;
      Object.assign(S, { assuranceContext: context, runs, assuranceError: null });
    } catch (failure) {
      const error = failure as ApiError;
      if (error.status === 401 || error.staleSession) throw error;
      if (!current()) return;
      S.assuranceError = error.message;
    }
  }
  if (S.workspace!.capabilities['resolutionWorkflow']) {
    await resolution().loadChange();
    if (!current()) return;
  }
  S.sources = [];
  S.sourceError = null;
  if (S.workspace!.capabilities['githubIntake']) {
    try {
      const sources = await api(`/api/changes/${change.id}/source-imports`);
      if (!current()) return;
      S.sources = sources;
    } catch (failure) {
      const error = failure as ApiError;
      if (error.status === 401 || error.staleSession) throw error;
      if (!current()) return;
      S.sourceError = error.message;
    }
  }
  // A list read for another application is never shown while this one loads.
  if (S.pulls?.scenario && (S.pulls.scenario as { application?: { id?: unknown } }).application?.id !== change.applicationId) S.pulls = NO_PULLS;
  if (S.pulls?.applicationId && S.pulls.applicationId !== change.applicationId) S.pulls = NO_PULLS;
  if (S.workspace!.capabilities['prAssurance']) await loadChangePulls(current);
  else S.pulls = NO_PULLS;
  if (!current()) return;
  const github = !!(S.workspace!.applications.find(app => app.id === change.applicationId) as { github?: unknown } | undefined)?.github;
  if (!S.tab || (S.tab === 'pulls' && !S.workspace!.capabilities['prAssurance'])) S.tab = S.workspace!.capabilities['prAssurance'] && github && !S.workspace!.capabilities['obligationWorkflow'] ? 'pulls' : 'obligations'; // with the workflow on, the pull request is the hero above every section
  // Dynamic flow: a change with no pull request yet opens on choosing it (only on entering the change, so a redraw keeps
  // the section the person is on).
  if (entering && needsPullRequest(change, S.workspace!.capabilities)) S.tab = 'pulls';
  changePage();
  if (S.runs.some(run => ['QUEUED', 'RUNNING'].includes(run.status))) pollAssessment();
}

/**
 * Reads the pull requests imported for the change's application (the PR assurance answer that "Run assurance"
 * also reads). A failure is shown in the section, not as a page error; the previous list stays while re-reading.
 */
async function loadChangePulls(current: () => boolean): Promise<void> {
  const previous = S.pulls ?? NO_PULLS, applicationId = S.change?.applicationId;
  if (!applicationId) return;
  S.pulls = { ...previous, loading: true, error: null };
  const id = encodeURIComponent(String(applicationId));
  // With the obligation workflow on, the list is the registered repository's open pull requests, read live from GitHub
  // with the access saved at registration, each with the flow's status. The old PR-assurance import list is not read.
  const workflow = !!S.workspace!.capabilities['obligationWorkflow'];
  const dynamic = workflow
    ? api(`/api/applications/${id}/pulls`).then(data => ({ dynamic: data as PullsData, dynamicError: null }), (failure: ApiError) => {
      if (failure.status === 401 || failure.staleSession) throw failure;
      return { dynamic: null, dynamicError: failure.message };
    })
    : Promise.resolve({ dynamic: null, dynamicError: null });
  try {
    const [scenario, flow] = await Promise.all([workflow ? Promise.resolve(null) : api(`/api/pr-assurance/applications/${id}`), dynamic]);
    // How far review has got for this change's own evaluations. A tally that cannot be read is left out, never guessed.
    const reviews: Record<string, Record<string, number>> = {};
    const evaluated = (flow.dynamic?.pulls ?? []).filter(row => row.evaluationId && row.changeId === S.change?.id && ['AWAITING_REVIEW', 'OBLIGATIONS_FROZEN'].includes(row.status)).slice(0, 3);
    await Promise.all(evaluated.map(row => api(`/api/evaluations/${encodeURIComponent(row.evaluationId!)}/review`).then(review => {
      const counts = (review as { counts?: Record<string, number> }).counts;
      if (counts) reviews[row.evaluationId!] = counts;
    }, (failure: ApiError) => { if (failure.status === 401 || failure.staleSession) throw failure; })));
    if (current()) S.pulls = { ...(S.pulls ?? NO_PULLS), scenario, ...flow, reviews, applicationId: String(applicationId), loading: false, error: null };
  } catch (failure) {
    const error = failure as ApiError;
    if (error.status === 401 || error.staleSession) throw error;
    if (current()) S.pulls = { ...(S.pulls ?? NO_PULLS), loading: false, error: error.message };
  }
}

async function show(target: Route, current: () => boolean): Promise<void> {
  // Leaving the change pages: the next change opens on its default section unless a link chooses one first, and its
  // requirements list starts closed. Another change opened directly also starts with the list closed.
  if (target.kind !== 'change') { S.tab = ''; S.obligationsOpen = false; S.selectedPull = null; }
  else if (S.change && S.change.id !== target.id) { S.obligationsOpen = false; S.selectedPull = null; }
  switch (target.kind) {
    case 'guide': return guide().showGuide();
    case 'support': return guide().showSupport();
    case 'templates': {
      const ui = templates(), view = target.view;
      if (view.kind === 'list') return ui.showList(view.options);
      if (view.kind === 'detail') return ui.showDetail(view.templateId, view.versionId);
      if (view.kind === 'save') return ui.showSave(view.changeId, view.revisionId, view.templateId);
      if (view.kind === 'plan') return ui.showPlan(view.changeId, view.revisionId, view.templateId, view.versionId);
      return errorPage('This verification-template link is incomplete. Open a template from the saved list or a current verification plan.');
    }
    case 'impact': return impact().show(target.changeId, target.revisionId);
    case 'drafting': return drafting().show(target.changeId, target.revisionId, { runId: target.runId, offset: target.offset });
    case 'resolution-inbox': return resolution().showInbox();
    case 'resolution': return resolution().showItem(target.id);
    case 'intake': return intake().show(target.repositoryKey, target.pullNumber);
    case 'pr-assurance': return prAssurance().show();
    case 'pr-assurance-app': return prAssurance().showApplication(target.applicationId);
    case 'pr-assurance-pull': return prAssurance().showPull(target.applicationId, target.number);
    case 'pr-assurance-run': return prAssurance().showRun(target.runId);
    case 'register-application': return registration().show();
    case 'edit-application':
      if (!S.workspace!.applications.some(application => application.id === target.applicationId)) return errorPage('Application not found.');
      return registration().showEdit(target.applicationId);
    case 'capture-change':
      if (!S.workspace!.applications.some(application => application.id === target.applicationId)) return errorPage('Application not found.');
      return registration().showCapture(target.applicationId);
    case 'pulls':
      if (!S.workspace!.applications.some(application => application.id === target.applicationId)) return errorPage('Application not found.');
      return registration().showPulls(target.applicationId, target.fromChangeId);
    case 'evaluation': return registration().showEvaluation(target.evaluationId);
    case 'change-pull': {
      const change = S.workspace!.changes.find(entry => entry.id === target.changeId);
      if (!change) return errorPage('Change not found.');
      return registration().showChangePull({ id: change.id, title: String(change.title), applicationId: String(change.applicationId) }, target.number);
    }
    case 'evaluation-review': return registration().showReview(target.evaluationId);
    case 'notifications': return registration().showNotifications();
    case 'frozen-set': return registration().showFrozenSet(target.setId);
    case 'application':
      if (!S.workspace!.applications.some(application => application.id === target.id)) return errorPage('Application not found.');
      return workspace().showApplication(target.id);
    case 'changes': return workspace().showChanges();
    case 'change': return showChange(target, current);
    case 'activity': return workspace().showActivity();
    case 'overview': return workspace().showOverview();
    case 'error': return errorPage(target.message);
  }
}

/** The address of the page last drawn by a route, so a redraw of the same page can be told from moving to another. */
let drawnHash: string | null = null;
/** Pages a change is opened from: the workspace, the changes list, an application, the activity list. */
const ORIGIN_KINDS: readonly string[] = ['overview', 'changes', 'application', 'activity'];

/**
 * Reads and draws the view for the current hash. A newer route, or a session change, makes this one obsolete.
 * The page loader shows only when moving to another page that takes a moment. A redraw of the page already
 * on screen (an evaluation finishing, a saved dialog, Refresh, background polling) keeps that page as it is,
 * and the first page after start-up or signing in has its own loader.
 */
async function route(options: { readonly background?: boolean } = {}): Promise<void> {
  const generation = ++routeGeneration;
  invalidateVisits();
  closeDialog();
  clearTimeout(pollTimer);
  if (!S.session) return login();
  const movingToAnotherPage = location.hash !== drawnHash;
  if (!options.background && movingToAnotherPage && root.querySelector('.layout')) routeLoading.start();
  try {
    const target = parseRoute(location.hash, S.workspace!);
    // Remember the page a change was opened from. Moving between a change's own pages (tabs, impact, evaluations) keeps it.
    if (target.kind === 'change' && drawnHash && drawnHash !== location.hash && ORIGIN_KINDS.includes(parseRoute(drawnHash, S.workspace!).kind)) S.changeOrigin = drawnHash;
    await show(target, () => generation === routeGeneration);
    if (generation === routeGeneration) drawnHash = location.hash;
  } catch (failure) {
    const error = failure as ApiError;
    if (error.staleSession || generation !== routeGeneration) return;
    if (error.status === 401) {
      clearSessionView();
      return login('Your session ended. Please sign in again.');
    }
    errorPage(error.message);
  } finally {
    // Only the newest route ends the loader; an older one finishing late leaves it to the newer.
    if (generation === routeGeneration) routeLoading.stop();
  }
}

async function handleAction(button: HTMLElement, active: ActiveCheck): Promise<void> {
  const data = button.dataset, ui = workspace;
  switch (data['action']) {
    case 'configure-plan': ui().openPlan(); break;
    case 'run-assurance': ui().openRequestAssessment(); break;
    case 'run-pr-assurance': {
      // Opens the pull request whose head is this change's source commit, else the application's PR list.
      const applicationId = data['app']!;
      let target = `#/pr-assurance/apps/${applicationId}`;
      try { target = prAssuranceTarget(applicationId, await api(`/api/pr-assurance/applications/${applicationId}`), data['revision']); } catch { /* the PR list explains any problem */ }
      if (active()) location.hash = target;
      break;
    }
    case 'refresh-assurance': await route(); break;
    case 'open-assessment': await ui().showAssessment(data['id']!); break;
    case 'cancel-assessment':
      await api(`/api/assessments/${data['id']}/cancel`, { method: 'POST', data: {} });
      if (active()) await route();
      break;
    case 'logout':
      clearTimeout(pollTimer);
      await api('/api/session', { method: 'DELETE' });
      clearSessionView();
      login();
      break;
    case 'new-application': ui().openNewApplication(); break;
    case 'new-change': ui().openNewChange(data['app']); break;
    case 'archive-application': ui().openArchiveApplication(data['id']!, true); break;
    case 'restore-application': ui().openArchiveApplication(data['id']!, false); break;
    case 'delete-change': ui().openArchiveChange(data['id']!, true); break;
    case 'restore-change': ui().openArchiveChange(data['id']!, false); break;
    case 'connect-github': ui().openConnectGitHub(data['id']!); break;
    case 'review-submit': ui().openReview(data['id']!, 'SUBMIT'); break;
    case 'review-withdraw': ui().openReview(data['id']!, 'WITHDRAW'); break;
    case 'review-decision': ui().openReview(data['id']!, 'DECISION'); break;
    case 'obligation-history': await ui().showObligationHistory(data['id']!); break;
    case 'new-obligation': ui().openObligation(); break;
    case 'edit-obligation': ui().openObligation(data['id']); break;
    case 'tab': S.tab = data['tab']!; changePage(); break;
    case 'toggle-obligations': S.obligationsOpen = !S.obligationsOpen; changePage(); break;
    // Choosing the change's pull request keeps the change page: the hero shows the choice with its evaluation start.
    case 'select-pull':
      S.selectedPull = Number(data['number']) || null;
      changePage();
      document.querySelector('.cp-hero')?.scrollIntoView({ block: 'nearest' });
      break;
    case 'clear-pull': S.selectedPull = null; changePage(); break;
    case 'show-pulls':
      // Pull requests: shown in the change page itself, read again on each click.
      S.tab = 'pulls';
      {
        const reading = loadChangePulls(active); // marks the section as loading before it is drawn
        changePage();
        await reading;
      }
      if (active()) changePage();
      break;
    case 'change-import-pull': {
      const number = Number(data['number']), pulls = S.pulls ?? NO_PULLS, applicationId = String(S.change?.applicationId ?? '');
      if (!number || pulls.importing !== null || !applicationId) break;
      S.pulls = { ...pulls, importing: number, errors: { ...pulls.errors, [number]: '' } };
      changePage();
      try {
        await api(`/api/pr-assurance/applications/${encodeURIComponent(applicationId)}/pulls/${number}/import`, { method: 'POST' });
        if (!active()) break;
        toast(`PR #${number} imported from GitHub. Nothing has been evaluated yet.`);
        await loadChangePulls(active);
      } catch (failure) {
        const error = failure as ApiError;
        if (error.status === 401 || error.staleSession || error.sessionExpired) throw error;
        if (active()) S.pulls = { ...(S.pulls ?? NO_PULLS), errors: { ...(S.pulls ?? NO_PULLS).errors, [number]: error.message } };
      } finally {
        if (active()) { S.pulls = { ...(S.pulls ?? NO_PULLS), importing: null }; changePage(); }
      }
      break;
    }
    case 'retry':
      if (S.session) {
        await refresh();
        if (active()) await route();
      } else await start();
      break;
  }
}

// Buttons on the page act through data-action / data-resolution. A click on a page drawn for an
// earlier route is ignored (except sign-out); an error is shown only while its view is current.
root.addEventListener('click', event => {
  const button = (event.target as Element).closest<HTMLElement>('[data-action],[data-resolution]');
  if (!button || (renderedGeneration !== routeGeneration && button.dataset['action'] !== 'logout')) return;
  const active = viewContext();
  void (async () => {
    try {
      if (button.dataset['resolution']) await resolutionUI?.handle(button);
      else await handleAction(button, active);
    } catch (failure) {
      const error = failure as ApiError;
      if ((active() || button.dataset['action'] === 'logout') && !error.sessionExpired && !error.staleSession) toast(error.message);
    }
  })();
});
modal.addEventListener('click', event => {
  const button = (event.target as Element).closest<HTMLElement>('[data-resolution]');
  if (!button) return;
  void (async () => {
    try {
      await resolutionUI?.handle(button);
    } catch (failure) {
      const error = failure as ApiError;
      if (!error.sessionExpired && !error.staleSession) toast(error.message);
    }
  })();
});
modal.addEventListener('cancel', () => { ++dialogGeneration; });
window.addEventListener('hashchange', () => void route());

/** The first-load loader in index.html stays at least this long, so a fast start does not flash it. */
const STARTUP_LOADER_MS = 600;

/** Opens the existing session, or shows sign-in. Nothing is submitted on the person's behalf. */
async function start(): Promise<void> {
  const loaderShown = untilPageAge(STARTUP_LOADER_MS);
  try {
    S.session = await api('/api/session') as Session;
    await refresh();
    await loaderShown;
    await route();
  } catch (failure) {
    await loaderShown;
    const error = failure as ApiError;
    if (error.sessionExpired || error.staleSession) return;
    if (error.status === 401) {
      clearSessionView();
      login();
      return;
    }
    if (S.session) {
      errorPage(error.message);
      return;
    }
    page.render(<StartupErrorPage message={error.message} />);
  }
}

void start();
