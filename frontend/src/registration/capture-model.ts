/** Capture New Change: the shapes the server sends, and the small pure helpers the page uses to present them. */

export interface IssueRow {
  readonly key: string; readonly summary: string; readonly type: string; readonly status: string; readonly updated?: string | null;
}
export interface Preview {
  readonly issueKey: string; readonly url: string; readonly title: string; readonly intent: string; readonly changeType: string;
  readonly components: readonly string[]; readonly acceptanceCriteria: readonly string[]; readonly linkedIssueKeys: readonly string[]; readonly notes: readonly string[];
}
export interface PreviewState { readonly id: string; readonly expiresAt: string; readonly data: Preview }
/** Where the answer came from: the application's index (the RAG tables) or live Jira. */
export type SearchSource = 'INDEX' | 'JIRA';
/** Why the server went to Jira on its own (it never says so when the person asked for Jira directly). */
export type SearchFallback = 'NO_INDEX' | 'NO_MATCH' | 'INDEX_ERROR';
export interface SearchAnswer {
  readonly issues: readonly IssueRow[]; readonly source?: SearchSource; readonly indexedAt?: string | null; readonly semantic?: boolean; readonly fallback?: SearchFallback;
}
export interface SearchResult {
  readonly q: string; readonly issues: readonly IssueRow[]; readonly source: SearchSource; readonly indexedAt: string | null;
  readonly semantic: boolean; readonly fallback: SearchFallback | null; readonly direct: boolean;
}

const SOURCES: readonly string[] = ['INDEX', 'JIRA'];
const FALLBACKS: readonly string[] = ['NO_INDEX', 'NO_MATCH', 'INDEX_ERROR'];
/** The page's view of a search answer. A server that predates the index sends no source: that is live Jira. Unknown values are not trusted. */
export function toSearchResult(q: string, answer: SearchAnswer, direct: boolean): SearchResult {
  const source: SearchSource = answer.source && SOURCES.includes(answer.source) ? answer.source : 'JIRA';
  const fallback = answer.fallback && FALLBACKS.includes(answer.fallback) ? answer.fallback : null;
  return { q, issues: answer.issues, source, indexedAt: source === 'INDEX' && typeof answer.indexedAt === 'string' ? answer.indexedAt : null,
    semantic: source === 'INDEX' && answer.semantic === true, fallback, direct };
}

/** Why Jira answered instead of the index, in the person's words. Empty when nothing needs explaining. */
export function fallbackNote(fallback: SearchFallback | null): string {
  if (fallback === 'NO_INDEX') return 'This application has not been indexed yet, so Jira answered directly.';
  if (fallback === 'NO_MATCH') return 'Nothing in the index matched, so Jira was searched instead.';
  if (fallback === 'INDEX_ERROR') return 'The index could not be searched just now, so Jira was searched instead.';
  return '';
}

/** What the server returns at most for one search (backend LIMITS.results). */
export const RESULT_LIMIT = 20;
export const CHANGE_TYPES: readonly [string, string][] = [['FEATURE', 'Feature'], ['BUG_FIX', 'Bug fix'], ['SECURITY', 'Security'], ['REFACTOR', 'Refactor'], ['CONFIGURATION', 'Configuration'], ['OTHER', 'Other']];
export const typeLabel = (value: string) => CHANGE_TYPES.find(([v]) => v === value)?.[1] ?? value;

export const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
export const commaList = (value: FormDataEntryValue | null) => String(value ?? '').split(',').map(v => v.trim()).filter(Boolean);
export const lineList = (value: FormDataEntryValue | null) => String(value ?? '').split('\n').map(v => v.trim()).filter(Boolean);

export type IssueKind = 'story' | 'bug' | 'incident' | 'task' | 'other';
/** The icon family for a Jira issue type name. Unknown names are "other", never an error. */
export function issueKind(type: string): IssueKind {
  const t = type.toLowerCase();
  if (t.includes('bug') || t.includes('defect')) return 'bug';
  if (t.includes('incident') || t.includes('outage')) return 'incident';
  if (t.includes('story') || t.includes('feature') || t.includes('epic')) return 'story';
  if (t.includes('task') || t.includes('chore')) return 'task';
  return 'other';
}

/** A status pill tone from the Jira status name. The word is always shown beside it, so colour is never the only signal. */
export function statusTone(status: string): string {
  const s = status.toLowerCase();
  if (/(done|closed|resolved|complete|released|fixed|shipped)/.test(s)) return 'tone-ready';
  if (/(block|reject|cancel|declin|won'?t|invalid|hold)/.test(s)) return 'tone-gap';
  if (/(progress|develop|review|test|qa|verif|doing)/.test(s)) return 'tone-active';
  return 'tone-draft';
}

/** "3 days ago" from a Jira timestamp (which may end +0000, without a colon). Empty when it cannot be read. */
export function relativeTime(value: string | null | undefined, now: number = Date.now()): string {
  if (!value) return '';
  const at = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  if (Number.isNaN(at)) return '';
  const seconds = Math.round((at - now) / 1000);
  const format = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  const units: readonly [Intl.RelativeTimeFormatUnit, number][] = [['year', 31_536_000], ['month', 2_592_000], ['day', 86_400], ['hour', 3_600], ['minute', 60]];
  for (const [unit, size] of units) if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
  return 'just now';
}

/** The clock time a preview stops being usable, in the person's own format. Empty when it cannot be read. */
export function untilTime(expiresAt: string): string {
  const at = new Date(expiresAt);
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
