import { stepLabel } from './pipeline-model';

/**
 * The Review page's data and the pure rules it shows it by: types as the server sends them, plain names for sources and
 * checks, how well-evidenced an obligation is (counts only, never a score), the progress cells, filters and "what needs
 * action next". No rendering here; ReviewPage and its parts draw it. Nothing in this file decides or changes an obligation.
 */
export interface Citation {
  readonly label: string; readonly evidenceKind: string; readonly title: string; readonly quote: string; readonly externalRef: string;
  readonly url: string | null; readonly sourceVersion?: string;
}
export interface Fact { readonly id: string; readonly statement: string; readonly kind: string; readonly step: string; readonly citations: readonly Citation[] }
export interface ReviewObligation {
  readonly id: string; readonly version: number; readonly statement: string; readonly criticality: string; readonly reviewState: string;
  readonly proposedBy: string; readonly title: string; readonly category: string; readonly suggestedSeverity: string | null; readonly verificationIntent: string;
  readonly acceptanceCriteria: readonly string[]; readonly affectedComponents: readonly string[]; readonly affectedApis: readonly string[]; readonly origin: string;
  readonly facts: readonly Fact[]; readonly lastAction: { readonly action: string; readonly actor: string; readonly rationale: string; readonly at: string } | null;
  /** Set for an obligation an Author made from a speculated idea: what the Critic said, the Speculator's reasoning and the Author's note, read from the idea's immutable row. */
  readonly speculation?: SpeculatedLink | null;
  /** How well the obligation's own cited facts back it, worked out by the server's rule (never by a model). Optional: older servers send none. */
  readonly strength?: Strength;
  /** The changed routes, functions or tables the Writer said this obligation is about (names the server checked exist). Optional: older servers send none. */
  readonly covers?: readonly string[];
  /** The model's own 0 to 1 estimate for an agent-proposed obligation. Shown beside the obligation, never counted, never evidence. */
  readonly modelConfidence?: number | null;
}
export type Strength = 'STRONG' | 'WEAK' | 'NONE';
export interface SpeculatedLink {
  readonly id: string; readonly proposerReasoning: string; readonly criticReason: string | null; readonly criticConcern: string | null; readonly criticChecked: string | null;
  readonly toConfirm: string; readonly note: string | null; readonly submittedBy: string | null; readonly submittedAt: string | null;
}
/** Made from a speculated idea: nothing supports it, whatever state it is in now. */
export const isSpeculated = (o: Pick<ReviewObligation, 'origin'>): boolean => o.origin === 'SPECULATED';
export interface Flag { readonly kind: string; readonly detail: string; readonly raisedBy: string; readonly candidate: string | null }
export interface ReviewData {
  readonly evaluation: { readonly id: string; readonly applicationId: string; readonly changeId: string; readonly changeTitle: string; readonly pullNumber: number;
    readonly headSha: string; readonly status: string; readonly prUrl: string };
  readonly myRoles: readonly string[]; readonly obligations: readonly ReviewObligation[];
  readonly flags: readonly Flag[]; readonly dropped: readonly { readonly title: string; readonly reason: string }[];
  readonly counts: Record<string, number>; readonly canFreeze: boolean;
  /** Optional: a server from before the speculation module sends neither. */
  readonly speculation?: SpeculationState; readonly speculations?: readonly Idea[];
  /** The obligation quality card, counted by the server from recorded facts and citations. Optional: older servers send none. */
  readonly quality?: Quality;
}

/** The card as the server builds it (backend/server/evaluation/quality.mjs). Counts and lists only: no score, no verdict. */
type Origins = { readonly AGENT: number; readonly SPECULATED: number; readonly MANUAL: number };
export type SpeculationFigures =
  | { readonly state: 'OFF' | 'FAILED' | 'NOT_IN_THIS_EVALUATION'; readonly reason: string | null }
  | { readonly state: 'DONE'; readonly reason: null; readonly raised: number; readonly droppedByCode: number; readonly droppedByCritic: number; readonly kept: number;
    readonly submitted: number; readonly dismissed: number; readonly untriaged: number; readonly submittedOutcome: { readonly accepted: number; readonly rejected: number; readonly open: number } };
export interface Quality {
  readonly rule: string; readonly computedAt: string;
  readonly evidence: Record<Strength, Origins>;
  readonly changeItems: { readonly state: 'NOT_RECORDED' } | { readonly state: 'RECORDED'; readonly named: number; readonly total: number; readonly unnamed: readonly { readonly kind: string; readonly name: string }[] };
  readonly requirements: { readonly covered: number; readonly total: number; readonly uncovered: readonly { readonly factId: string; readonly statement: string; readonly foundBy: string }[] };
  readonly validation: { readonly proposed: number; readonly dropped: { readonly duplicate: number; readonly vague: number; readonly other: number }; readonly published: number;
    readonly discardedClaims: number; readonly flags: Record<string, number>; readonly raisedBy: { readonly CODE: number; readonly CRITIC: number } };
  readonly review: Record<string, number>;
  readonly speculation: SpeculationFigures;
  readonly open: readonly { readonly kind: string; readonly count: number }[];
}
const OPEN: Record<string, readonly [string, string]> = {
  UNDECIDED_OBLIGATION: ['obligation not decided yet', 'obligations not decided yet'], UNTRIAGED_SPECULATION: ['kept idea not triaged', 'kept ideas not triaged'],
  UNCOVERED_REQUIREMENT: ['requirement not covered', 'requirements not covered'], UNCOVERED_CHANGE_ITEM: ['changed item not named by an obligation', 'changed items not named by an obligation'],
  OPEN_CONFLICT: ['conflict flagged', 'conflicts flagged'], OPEN_QUESTION: ['question raised', 'questions raised'] };
/** "3 requirements not covered": a count and its words (an unknown kind is shown by its code, never hidden). */
export const openWords = (item: { readonly kind: string; readonly count: number }): string =>
  `${item.count} ${(OPEN[item.kind] ?? [item.kind, item.kind])[item.count === 1 ? 0 : 1]}`;
/** The card's one line, for everyone: the evidence mix, then what is open. Counts, never a grade. */
export function qualityLine(q: Quality): string {
  const parts = [`${q.evidence.STRONG.AGENT} strong evidence`, `${q.evidence.WEAK.AGENT} weak evidence`];
  const bare = q.evidence.NONE.AGENT, all = Object.values(q.evidence);
  const speculated = all.reduce((n, o) => n + o.SPECULATED, 0), manual = all.reduce((n, o) => n + o.MANUAL, 0);
  if (bare) parts.push(`${bare} without evidence`);
  if (speculated) parts.push(`${speculated} speculated`);
  if (manual) parts.push(`${manual} added by hand`);
  for (const kind of ['UNCOVERED_REQUIREMENT', 'UNTRIAGED_SPECULATION']) {
    const item = q.open.find(i => i.kind === kind);
    if (item) parts.push(openWords(item));
  }
  return parts.join(' · ');
}
/** The badge's words: text, never colour alone. A speculated obligation carries its own marking (Speculated, No evidence). */
export const strengthWords = (strength: Strength | undefined, origin: string): string | null =>
  strength === undefined || origin === 'SPECULATED' ? null : `Evidence: ${strength.toLowerCase()}${origin === 'MANUAL' ? ' · added by hand' : ''}`;
/** One sentence on what the badge means. */
export const confidenceWords = (value: number | null | undefined): string | null =>
  typeof value === 'number' && Number.isFinite(value) ? `The model's own estimate: ${value.toFixed(2)}. It is not evidence and is not counted anywhere.` : null;

export const strengthExplained = (strength: Strength, origin: string): string =>
  strength === 'STRONG' ? 'Strong: a requirement cited from Jira, Xray, API text or a policy, so someone other than the code\'s author said it must hold.'
    : strength === 'WEAK' ? 'Weak: it rests on the pull request\'s own code, or on statements that are not requirements. Nobody else said it must hold.'
      : origin === 'MANUAL' ? 'None: added by hand, so it cites no source.' : 'None: no recorded statement backs it.';

/**
 * An idea the agents raised with nothing behind it, as the server saved it. Everything the Speculator or the Critic wrote is
 * opinion: it is shown as text and labelled so, and it is never counted as a fact or a source.
 */
export interface Idea {
  readonly id: string; readonly status: 'PROPOSED' | 'SUBMITTED' | 'DISMISSED' | 'DROPPED'; readonly title: string; readonly statement: string; readonly category: string;
  readonly suggestedSeverity: string | null; readonly verificationIntent: string; readonly acceptanceCriteria: readonly string[];
  readonly affectedComponents: readonly string[]; readonly affectedApis: readonly string[]; readonly proposerReasoning: string; readonly toConfirm: string;
  readonly basisFacts: readonly { readonly id: string; readonly statement: string; readonly kind: string }[];
  readonly criticReason: string | null; readonly criticConcern: string | null; readonly criticChecked: string | null;
  readonly droppedBy: string | null; readonly dropReason: string | null; readonly decidedBy: string | null; readonly decidedAt: string | null;
  readonly note: string | null; readonly obligationId: string | null; readonly createdAt: string;
}
export interface SpeculationState { readonly state: 'DONE' | 'OFF' | 'FAILED' | 'NOT_IN_THIS_EVALUATION'; readonly reason: string | null }

/** What the Agent-Speculated Obligations section shows. Anything but a recorded save shows no idea: nobody validated them. */
export type SpeculationView =
  | { readonly kind: 'ABSENT' }
  | { readonly kind: 'NOT_IN_THIS_EVALUATION' }
  | { readonly kind: 'NOT_VALIDATED'; readonly code: string | null }
  | { readonly kind: 'DONE'; readonly kept: readonly Idea[]; readonly handled: readonly Idea[]; readonly dropped: readonly Idea[] };
export function speculationView(data: Pick<ReviewData, 'speculation' | 'speculations'>): SpeculationView {
  const s = data.speculation;
  if (!s) return { kind: 'ABSENT' };
  if (s.state === 'NOT_IN_THIS_EVALUATION') return { kind: 'NOT_IN_THIS_EVALUATION' };
  if (s.state !== 'DONE') return { kind: 'NOT_VALIDATED', code: s.reason };
  const all = data.speculations ?? [];
  return { kind: 'DONE', kept: all.filter(i => i.status === 'PROPOSED'), handled: all.filter(i => i.status === 'SUBMITTED' || i.status === 'DISMISSED'), dropped: all.filter(i => i.status === 'DROPPED') };
}
/** The ideas an Author can still act on: none unless the save was recorded. */
export const keptIdeas = (data: Pick<ReviewData, 'speculation' | 'speculations'>): readonly Idea[] => { const view = speculationView(data); return view.kind === 'DONE' ? view.kept : []; };
const WHY: Record<string, string> = {
  SWITCHED_OFF: 'The speculation steps are switched off for this service.',
  OUTPUT_INVALID: 'A model answered in a form that could not be used.',
  TOOL_LIMIT: 'A step used up the lookups it is allowed.',
  STEP_FAILED: 'A speculation step failed.',
  NOT_SAVED: 'The ideas were not saved.',
};
export const speculationWhy = (code: string | null): string => (code && WHY[code]) || 'A speculation step did not finish.';
export const droppedByWords = (by: string | null): string => (by === 'CRITIC' ? 'the Critic' : by === 'CODE' ? 'an automatic check' : 'a check');

/** State label and the existing pill tone; `tone` is the short word used by the progress cells and rail dots. */
export const STATE: Record<string, { readonly label: string; readonly pill: string; readonly tone: string }> = {
  DRAFT: { label: 'Draft', pill: 'pill', tone: 'draft' }, IN_REVIEW: { label: 'In review', pill: 'pill tone-waiting', tone: 'review' },
  CLARIFICATION_REQUIRED: { label: 'Question asked', pill: 'pill tone-waiting', tone: 'question' },
  ACCEPTED: { label: 'Accepted', pill: 'pill tone-ready', tone: 'accepted' }, REJECTED: { label: 'Rejected', pill: 'pill tone-not-ready', tone: 'rejected' },
};
export const stateInfo = (state: string) => STATE[state] ?? { label: state, pill: 'pill', tone: 'draft' };
export const LEVELS = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export const levelWord = (level: string): string => level.charAt(0) + level.slice(1).toLowerCase();

/** Evidence kinds the agents record, in a reader's words and grouped for one icon and colour per group. */
export type SourceGroup = 'jira' | 'code' | 'policy' | 'test';
const SOURCE: Record<string, { readonly label: string; readonly group: SourceGroup }> = {
  JIRA_ISSUE: { label: 'Jira ticket', group: 'jira' }, JIRA_SEARCH: { label: 'Jira search', group: 'jira' },
  PR_DIFF: { label: 'Pull request diff', group: 'code' }, CODE_FILE: { label: 'Code file', group: 'code' }, CODE_SEARCH: { label: 'Code search', group: 'code' },
  GRAPH_RESULT: { label: 'Knowledge graph', group: 'policy' }, RAG_RESULT: { label: 'Policy or document', group: 'policy' }, XRAY_TEST: { label: 'Xray test', group: 'test' },
};
export const sourceInfo = (kind: string) => SOURCE[kind] ?? { label: kind.toLowerCase().replaceAll('_', ' '), group: 'policy' as SourceGroup };
export const GROUP_WORD: Record<SourceGroup, [string, string]> = { jira: ['Jira ticket', 'Jira tickets'], code: ['code source', 'code sources'], policy: ['policy or document', 'policies or documents'], test: ['test', 'tests'] };

/** The agents' step keys and ids mean nothing to a reader: use the names the evaluation page shows. */
export const plain = (text: string): string => text.replace(/\bagent\.[a-z_]+/g, key => stepLabel(key)).replace(/\bfact "/g, 'statement "');
export const factKindWord = (kind: string): string => { const t = kind.toLowerCase().replaceAll('_', ' '); return t.charAt(0).toUpperCase() + t.slice(1); };
export const foundBy = (step: string): string => stepLabel(step);

export interface Backing { readonly statements: number; readonly quotes: number; readonly sources: number; readonly groups: readonly { group: SourceGroup; n: number }[] }
/** How much stands behind an obligation: counts of what is recorded. Deliberately not a confidence score. */
export function backing(o: ReviewObligation): Backing {
  const cites = o.facts.flatMap(f => f.citations), labels = new Map<string, SourceGroup>();
  for (const c of cites) labels.set(c.label, sourceInfo(c.evidenceKind).group);
  const groups = (['jira', 'code', 'policy', 'test'] as SourceGroup[]).map(group => ({ group, n: [...labels.values()].filter(g => g === group).length })).filter(g => g.n > 0);
  return { statements: o.facts.length, quotes: cites.length, sources: labels.size, groups };
}
export function backingSentence(b: Backing): string {
  if (b.statements === 0) return 'Added by hand: no agent evidence is attached.';
  const parts = b.groups.map(g => `${g.n} ${GROUP_WORD[g.group][g.n === 1 ? 0 : 1]}`).join(', ');
  return `Backed by ${b.statements} ${b.statements === 1 ? 'statement' : 'statements'} from ${b.sources} ${b.sources === 1 ? 'source' : 'sources'}${parts ? `: ${parts}` : ''}.`;
}

/** An action is waiting on this person: an Authority decides what is in review; an Author submits drafts and answers questions. */
export function needsAction(o: ReviewObligation, roles: readonly string[]): boolean {
  return (roles.includes('POLICY_AUTHORITY') && o.reviewState === 'IN_REVIEW') || (roles.includes('AUTHOR') && ['DRAFT', 'CLARIFICATION_REQUIRED'].includes(o.reviewState));
}
/** The next obligation after `afterId` (wrapping round) that needs action, if any. */
export function nextNeedingAction(list: readonly ReviewObligation[], roles: readonly string[], afterId: string): ReviewObligation | undefined {
  const at = list.findIndex(o => o.id === afterId);
  return [...list.slice(at + 1), ...list.slice(0, Math.max(at, 0))].find(o => o.id !== afterId && needsAction(o, roles));
}

export type Filter = 'ALL' | string;
export const decided = (o: ReviewObligation): boolean => ['ACCEPTED', 'REJECTED'].includes(o.reviewState);
export const progressWords = (list: readonly ReviewObligation[]): string => `${list.filter(decided).length} of ${list.length} decided`;
/** 'ALL', 'SPECULATED' (the origin, not a state) or a review state. */
export const applyFilter = (list: readonly ReviewObligation[], filter: Filter): readonly ReviewObligation[] =>
  (filter === 'ALL' ? list : filter === 'SPECULATED' ? list.filter(isSpeculated) : list.filter(o => o.reviewState === filter));

export const checkName = (raisedBy: string): string => (raisedBy === 'CRITIC' ? 'Double-check' : 'Automatic check');
export const flagName = (kind: string): string => { const t = kind.toLowerCase().replaceAll('_', ' '); return t.charAt(0).toUpperCase() + t.slice(1); };
/** The statements the checks rejected for want of evidence (their text), in plain words. */
export const rejectedStatements = (flags: readonly Flag[]): readonly string[] => flags.filter(f => f.kind === 'DROPPED_CITATION').map(f => plain(f.detail));
