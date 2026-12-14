import { describe, expect, it } from 'vitest';
import { buildPipeline, STEP_INFO, totals, type StepRow } from './pipeline-model';

const row = (stepKey: string, status: string, over: Partial<StepRow> = {}): StepRow => ({ stepKey, attempt: 1, status, toolCalls: 0, ...over });
const state = (steps: StepRow[], key: string, live = true) => buildPipeline(steps, live).nodes.find(n => n.key === key)!;

describe('agent pipeline model', () => {
  it('draws every stage as waiting when no step has started, and flows nowhere', () => {
    const p = buildPipeline([], true);
    expect(p.nodes.map(n => n.state).every(s => s === 'waiting')).toBe(true);
    expect(p.edges.every(e => e.state === 'idle')).toBe(true);
    expect(p.nodes.map(n => n.key)).toContain('agent.api_contract_analyst');
  });

  it('shows the step that is running with live edges into it, and finished steps with done edges', () => {
    const steps = [row('start', 'DONE'), row('index', 'DONE'), row('agent.change_analyst', 'DONE', { toolCalls: 12 }), row('agent.risk_historian', 'RUNNING', { toolCalls: 4 })];
    const p = buildPipeline(steps, true);
    expect(p.nodes.find(n => n.key === 'agent.risk_historian')!.state).toBe('running');
    expect(p.edges.find(e => e.id === 'agent.change_analyst>agent.risk_historian')!.state).toBe('flowing');
    expect(p.edges.find(e => e.id === 'index>agent.change_analyst')!.state).toBe('done');
    expect(p.edges.find(e => e.id === 'agent.risk_historian>agent.obligation_writer')!.state).toBe('idle');
  });

  it('uses the latest attempt, so a retry that finished replaces the failed first try', () => {
    const steps = [row('agent.change_analyst', 'FAILED', { failureCode: 'OUTPUT_INVALID', toolCalls: 3 }), row('agent.change_analyst', 'DONE', { attempt: 2, toolCalls: 7 })];
    const node = state(steps, 'agent.change_analyst');
    expect([node.state, node.attempt, node.calls]).toEqual(['done', 2, 7]);
    expect(totals(buildPipeline(steps, true), steps).calls).toBe(10); // every attempt's calls are counted
  });

  it('keeps a failed step failed with its code', () => {
    const node = state([row('agent.policy_analyst', 'FAILED', { failureCode: 'TOOL_LIMIT' })], 'agent.policy_analyst');
    expect([node.state, node.failureCode]).toEqual(['failed', 'TOOL_LIMIT']);
  });

  it('shows a step still marked running as stopped once the evaluation is no longer live', () => {
    const steps = [row('agent.business_analyst', 'RUNNING')];
    expect(state(steps, 'agent.business_analyst', true).state).toBe('running');
    const stopped = buildPipeline(steps, false);
    expect(stopped.nodes.find(n => n.key === 'agent.business_analyst')!.state).toBe('stopped');
    expect(stopped.edges.some(e => e.state === 'flowing')).toBe(false);
  });

  it('adds a lens step that is not in the usual set when it has a row, and counts done steps', () => {
    const steps = [row('start', 'DONE'), row('agent.test_coverage_analyst', 'DONE')];
    const p = buildPipeline(steps, true);
    expect(p.nodes.map(n => n.key)).toContain('agent.test_coverage_analyst');
    expect(totals(p, steps)).toEqual({ done: 2, total: p.nodes.length, calls: 0 });
  });

  it('names every step in plain words: no agent jargon in a label or its sentence', () => {
    for (const [key, info] of Object.entries(STEP_INFO)) {
      expect(`${info.label} ${info.doing}`, key).not.toMatch(/agent|analyst|critic|historian|writer|tool call|LLM/i);
    }
    expect(buildPipeline([], true).nodes.every(n => n.label === STEP_INFO[n.key]!.label)).toBe(true);
  });
});
