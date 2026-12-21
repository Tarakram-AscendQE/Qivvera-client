/**
 * The evaluation's agent workflow as a graph: Read the PR → Re-index → Change Analyst → the lens analysts in parallel →
 * Obligation Writer → Validation and Critic → [Speculator → its Critic] → Publish for review (the order agents/qivvera_agents/runner.py runs them).
 * Pure data and geometry, no rendering: AgentPipeline.tsx draws it, pipeline-model.test.ts checks it.
 * A node's state comes only from the recorded step rows; nothing here guesses a result.
 */
export interface StepRow {
  readonly stepKey: string; readonly attempt: number; readonly status: string; readonly failureCode?: string | null; readonly toolCalls?: number;
  /** Recorded by the agents service; the page shows how long a step took (or has been running), never an estimate. */
  readonly startedAt?: string | null; readonly finishedAt?: string | null;
}

export type NodeState = 'waiting' | 'running' | 'done' | 'failed' | 'skipped' | 'stopped';
export interface PipeNode {
  readonly key: string; readonly label: string; readonly x: number; readonly y: number; readonly w: number; readonly h: number;
  readonly state: NodeState; readonly calls: number; readonly attempt: number; readonly failureCode: string | null;
  /** A step the run can do without (switched off, or older than the feature): it never counts against a finished run. */
  readonly optional: boolean;
}
export interface PipeEdge { readonly id: string; readonly path: string; readonly state: 'idle' | 'flowing' | 'done' }
export interface Pipeline { readonly nodes: readonly PipeNode[]; readonly edges: readonly PipeEdge[]; readonly width: number; readonly height: number; readonly live: boolean }

/**
 * What a person sees for each step, in plain words (no agent jargon): a short name for the box, and one sentence for what
 * is going on while it runs. The keys are the step keys the agents service records.
 */
export const STEP_INFO: Record<string, { readonly label: string; readonly doing: string }> = {
  start: { label: 'Read the change', doing: 'Fetching the code changes from GitHub' },
  index: { label: 'Learn the project', doing: 'Refreshing what Qivvera knows: code, policies, API docs and Jira' },
  'agent.change_analyst': { label: 'Understand change', doing: 'Working out what this pull request actually changes' },
  'agent.business_analyst': { label: 'Business rules', doing: 'Reading Jira for the rules this change must respect, and for past bugs in the same area' },
  'agent.policy_analyst': { label: 'Company policies', doing: 'Looking for company policies and rules that apply' },
  'agent.risk_historian': { label: 'Past incidents', doing: 'Checking past bugs and incidents in this area' },
  'agent.api_contract_analyst': { label: 'API promises', doing: 'Comparing the change with what the API description promises' },
  // Not run today: the Business Analyst reads past incidents itself, the Change Analyst does the code-impact job (P-35) and the test-coverage analyst
  // is switched off (P-36). The names stay so an evaluation recorded with one of these steps still reads in plain words instead of showing the raw key.
  'agent.code_impact_analyst': { label: 'What else it touches', doing: 'Tracing which other code depends on the change' },
  'agent.test_coverage_analyst': { label: 'Existing tests', doing: 'Checking which tests already cover this change' },
  'agent.obligation_writer': { label: 'Write obligations', doing: 'Turning everything found into obligations that can be checked' },
  validate: { label: 'Double-check', doing: 'Removing duplicates and anything not backed by evidence' },
  // 'agent.speculator' is the step of evaluations made while ideas were raised and checked by two agents; it is drawn only when it has a row.
  'agent.speculator': { label: 'Raise ideas', doing: 'Thinking of what this change might also need, with no evidence behind it' },
  'agent.speculation_critic': { label: 'Raise and check ideas', doing: 'Thinking of what this change might also need, then looking each idea up in what is connected; most are dropped' },
  publish: { label: 'Ready for review', doing: 'Sending the obligations to people to review' },
};
export const stepLabel = (key: string): string => STEP_INFO[key]?.label ?? key;

/** The analysts that run in parallel, in display order; any other lens step that has a row is added after them. */
const LENSES = ['agent.business_analyst', 'agent.policy_analyst', 'agent.api_contract_analyst'];
/**
 * The speculation step comes after the double-check and is not critical: the run publishes without it. It is drawn while the run is
 * going (it is coming) and whenever it has a row; an evaluation that is over and never had one (older than the feature) has no such
 * box, so nothing there waits for something that will never happen. Evaluations made while two agents did this work also have the
 * earlier `agent.speculator` row: that box is drawn only when that row exists, never as a step still to come.
 */
const SPECULATION = ['agent.speculator', 'agent.speculation_critic'];
const COLUMNS: readonly { keys: readonly string[]; w: number; lens?: boolean; optional?: boolean; legacy?: boolean }[] = [
  { keys: ['start'], w: 126 }, { keys: ['index'], w: 134 }, { keys: ['agent.change_analyst'], w: 146 }, { keys: [], w: 164, lens: true },
  { keys: ['agent.obligation_writer'], w: 142 }, { keys: ['validate'], w: 120 },
  { keys: ['agent.speculator'], w: 126, optional: true, legacy: true }, { keys: ['agent.speculation_critic'], w: 150, optional: true }, { keys: ['publish'], w: 134 },
];
const GAP = 28, PAD_X = 20, PAD_Y = 26, NODE_H = 58, LENS_H = 48, LENS_GAP = 12;

const STATE: Record<string, NodeState> = { RUNNING: 'running', DONE: 'done', FAILED: 'failed', SKIPPED: 'skipped' };

/** The latest attempt of every step: the one that decides what the node shows. */
function latest(steps: readonly StepRow[]): Map<string, StepRow> {
  const out = new Map<string, StepRow>();
  for (const s of steps) { const old = out.get(s.stepKey); if (!old || s.attempt >= old.attempt) out.set(s.stepKey, s); }
  return out;
}

/** `live` false (the evaluation is final or waiting on people) turns a step still marked running into 'stopped'. */
export function buildPipeline(steps: readonly StepRow[], live: boolean): Pipeline {
  const rows = latest(steps);
  const lensKeys = [...LENSES, ...[...rows.keys()].filter(k => k.startsWith('agent.') && !LENSES.includes(k)
    && !['agent.change_analyst', 'agent.obligation_writer', ...SPECULATION].includes(k))];
  const speculation = live || SPECULATION.some(k => rows.has(k));
  const stackH = lensKeys.length * LENS_H + (lensKeys.length - 1) * LENS_GAP;
  const height = Math.max(stackH, NODE_H) + PAD_Y * 2, midY = height / 2;
  const columns = COLUMNS.filter(c => c.legacy ? c.keys.every(k => rows.has(k)) : !c.optional || speculation).map(c => (c.lens ? { ...c, keys: lensKeys } : c));

  const nodes: PipeNode[] = [];
  let x = PAD_X;
  for (const column of columns) {
    const h = column.lens ? LENS_H : NODE_H;
    const total = column.keys.length * h + (column.keys.length - 1) * LENS_GAP;
    column.keys.forEach((key, i) => {
      const row = rows.get(key);
      const raw = row ? STATE[row.status] ?? 'waiting' : 'waiting';
      nodes.push({ key, label: stepLabel(key), x, y: midY - total / 2 + i * (h + LENS_GAP), w: column.w, h,
        state: raw === 'running' && !live ? 'stopped' : raw, calls: row?.toolCalls ?? 0, attempt: row?.attempt ?? 0, failureCode: row?.failureCode ?? null,
        optional: !!column.optional });
    });
    x += column.w + GAP;
  }
  const at = (key: string) => nodes.find(n => n.key === key)!;
  const link = (from: PipeNode, to: PipeNode): PipeEdge => {
    const x1 = from.x + from.w, y1 = from.y + from.h / 2, x2 = to.x, y2 = to.y + to.h / 2, mx = (x1 + x2) / 2;
    const state = to.state === 'running' ? 'flowing' : to.state === 'waiting' || to.state === 'stopped' ? 'idle' : 'done';
    return { id: `${from.key}>${to.key}`, path: `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`, state };
  };
  const edges: PipeEdge[] = [link(at('start'), at('index')), link(at('index'), at('agent.change_analyst'))];
  for (const key of lensKeys) edges.push(link(at('agent.change_analyst'), at(key)), link(at(key), at('agent.obligation_writer')));
  edges.push(link(at('agent.obligation_writer'), at('validate')));
  const after = ['validate', ...(speculation ? SPECULATION.filter(k => nodes.some(n => n.key === k)) : []), 'publish'];
  after.slice(1).forEach((key, i) => edges.push(link(at(after[i]!), at(key))));
  return { nodes, edges, width: x - GAP + PAD_X, height, live };
}

export interface PipelineTotals { readonly done: number; readonly total: number; readonly calls: number }
/**
 * Finished steps out of all drawn steps, and every tool call recorded (all attempts, so retries are counted). An optional step has
 * finished when it failed too (it is shown failed, but the run is not unfinished for it), and one that never ran in a run that is
 * over (its predecessor failed) is left out of the count rather than shown as work still to do.
 */
export function totals(pipeline: Pipeline, steps: readonly StepRow[]): PipelineTotals {
  const counted = pipeline.nodes.filter(n => !(n.optional && n.state === 'waiting' && !pipeline.live));
  return { done: counted.filter(n => n.state === 'done' || n.state === 'skipped' || (n.optional && n.state === 'failed')).length, total: counted.length,
    calls: steps.reduce((sum, s) => sum + (s.toolCalls ?? 0), 0) };
}

const STEP_EVENT: Readonly<Record<string, string>> = { STEP_STARTED: 'Started', STEP_DONE: 'Finished', STEP_FAILED: 'Failed', STEP_SKIPPED: 'Skipped' };
/**
 * What a log line says. A step's start and finish are recorded with the step's internal name ("agent.change_analyst started."); the log line already
 * shows the step's plain name beside it, so these read "Started." and "Finished.". Only that exact default wording is replaced: a sentence the
 * agents or the server wrote themselves (a reason, a count), a line for another step or for none, and any kind not listed here are shown as recorded.
 */
export function eventWords(e: { readonly kind: string; readonly stepKey?: string | null; readonly message: string }): string {
  const word = STEP_EVENT[e.kind];
  if (!word || !e.stepKey) return e.message;
  const m = /^(\S+) (?:started|done|failed|skipped)(?: \((attempt \d+)\))?\.$/.exec(e.message);
  return m && m[1] === e.stepKey ? `${word}${m[2] ? ` (${m[2]})` : ''}.` : e.message;
}
