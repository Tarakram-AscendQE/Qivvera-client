import { describe, expect, it } from 'vitest';
import { buildPipeline, STEP_INFO, totals, type StepRow, eventWords } from './pipeline-model';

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

  describe('the speculation step', () => {
    const keys = (steps: StepRow[], live: boolean) => buildPipeline(steps, live).nodes.map(n => n.key);
    const chain = (steps: StepRow[], live: boolean) => buildPipeline(steps, live).edges.filter(e => /validate|speculat|publish/.test(e.id)).map(e => e.id);

    it('draws one box between the double-check and the hand-over while the run is live, joined in that order, and no box for a step that will never run', () => {
      expect(keys([], true).slice(-3)).toEqual(['validate', 'agent.speculation_critic', 'publish']);
      expect(chain([], true)).toEqual(['agent.obligation_writer>validate', 'validate>agent.speculation_critic', 'agent.speculation_critic>publish']);
      expect(keys([], true)).not.toContain('agent.speculator');
    });

    it('draws it from its row once the run is over, and leaves it out of an evaluation that never had it', () => {
      const ran = [row('validate', 'DONE'), row('agent.speculation_critic', 'DONE'), row('publish', 'DONE')];
      expect(keys(ran, false)).toContain('agent.speculation_critic');
      expect(keys(ran, false)).not.toContain('agent.speculator');
      expect(chain(ran, false)).toEqual(['agent.obligation_writer>validate', 'validate>agent.speculation_critic', 'agent.speculation_critic>publish']);
      const older = [row('validate', 'DONE'), row('publish', 'DONE')];
      expect(keys(older, false)).not.toContain('agent.speculation_critic');
      expect(chain(older, false)).toEqual(['agent.obligation_writer>validate', 'validate>publish']);
      expect(totals(buildPipeline(older, false), older).total).toBe(buildPipeline(older, false).nodes.length);
    });

    it('shows a step that was switched off as skipped, with the code that says why, and counts it as finished', () => {
      const steps = [row('validate', 'DONE'), row('agent.speculation_critic', 'SKIPPED', { failureCode: 'SWITCHED_OFF' })];
      const node = state(steps, 'agent.speculation_critic', false);
      expect([node.state, node.failureCode]).toEqual(['skipped', 'SWITCHED_OFF']);
      expect(totals(buildPipeline(steps, false), steps).done).toBe(2);
    });

    it('keeps a failed step failed without failing the run: the other nodes and edges stay as they were', () => {
      const steps = [row('start', 'DONE'), row('index', 'DONE'), row('agent.change_analyst', 'DONE'), row('agent.obligation_writer', 'DONE'), row('validate', 'DONE'),
        row('agent.speculation_critic', 'FAILED', { attempt: 3, failureCode: 'OUTPUT_INVALID' }), row('publish', 'DONE')];
      const p = buildPipeline(steps, false);
      expect(p.nodes.filter(n => n.state === 'failed').map(n => n.key)).toEqual(['agent.speculation_critic']);
      expect(p.edges.find(e => e.id === 'agent.speculation_critic>publish')!.state).toBe('done');
      const sum = totals(p, steps);
      expect(sum.total).toBe(p.nodes.length);
      expect(sum.done).toBe(7);                          // six finished steps, and the failed optional one is settled, not work still to do
    });
  });

  describe('an evaluation made while two agents raised and checked the ideas', () => {
    const keys = (steps: StepRow[], live: boolean) => buildPipeline(steps, live).nodes.map(n => n.key);

    it('still draws the earlier Raise ideas box from its row, in order', () => {
      const earlier = [row('validate', 'DONE'), row('agent.speculator', 'DONE'), row('agent.speculation_critic', 'DONE'), row('publish', 'DONE')];
      expect(keys(earlier, false).slice(-4)).toEqual(['validate', 'agent.speculator', 'agent.speculation_critic', 'publish']);
      expect(buildPipeline(earlier, false).edges.filter(e => /validate|speculat|publish/.test(e.id)).map(e => e.id))
        .toEqual(['agent.obligation_writer>validate', 'validate>agent.speculator', 'agent.speculator>agent.speculation_critic', 'agent.speculation_critic>publish']);
    });

    it('keeps a failed Raise ideas failed, leaves the later step that never ran waiting, and counts neither against a finished run', () => {
      const steps = [row('validate', 'DONE'), row('agent.speculator', 'FAILED', { attempt: 3, failureCode: 'OUTPUT_INVALID' }), row('publish', 'DONE')];
      const p = buildPipeline(steps, false);
      expect(p.nodes.find(n => n.key === 'agent.speculator')!.state).toBe('failed');
      expect(p.nodes.find(n => n.key === 'agent.speculation_critic')!.state).toBe('waiting');
      const sum = totals(p, steps);
      expect(sum.done).toBe(3);                          // validate, the failed earlier step (settled) and publish
      expect(sum.total).toBe(p.nodes.length - 1);        // the later step never ran and the run is over, so it is not counted
    });

    it('does not count a step that never ran against a run that is not live', () => {
      const steps = [row('agent.speculator', 'FAILED', { attempt: 3 })];
      const settled = totals(buildPipeline(steps, false), steps), going = totals(buildPipeline(steps, true), steps);
      expect(going.total - settled.total).toBe(1);
    });
  });

  it('names every step in plain words: no agent jargon in a label or its sentence', () => {
    for (const [key, info] of Object.entries(STEP_INFO)) {
      expect(`${info.label} ${info.doing}`, key).not.toMatch(/agent|analyst|critic|historian|writer|tool call|LLM/i);
    }
    expect(buildPipeline([], true).nodes.every(n => n.label === STEP_INFO[n.key]!.label)).toBe(true);
  });
});

describe('log lines in plain words', () => {
  const line = (kind: string, stepKey: string | null, message: string) => eventWords({ kind, stepKey, message });
  it('says a step started, finished, failed or was skipped, without the step\'s internal name, and keeps the attempt', () => {
    expect(line('STEP_STARTED', 'agent.change_analyst', 'agent.change_analyst started.')).toBe('Started.');
    expect(line('STEP_STARTED', 'agent.change_analyst', 'agent.change_analyst started (attempt 2).')).toBe('Started (attempt 2).');
    expect(line('STEP_DONE', 'validate', 'validate done.')).toBe('Finished.');
    expect(line('STEP_FAILED', 'index', 'index failed.')).toBe('Failed.');
    expect(line('STEP_SKIPPED', 'agent.speculation_critic', 'agent.speculation_critic skipped.')).toBe('Skipped.');
  });
  it('keeps every sentence the agents or the server wrote themselves, and anything it does not recognise', () => {
    expect(line('STEP_DONE', 'agent.speculation_critic', 'Speculated ideas saved: 1 kept, 2 dropped, 0 not kept.')).toBe('Speculated ideas saved: 1 kept, 2 dropped, 0 not kept.');
    expect(line('STEP_FAILED', 'index', 'The index could not be refreshed: the graph store is unreachable.')).toBe('The index could not be refreshed: the graph store is unreachable.');
    expect(line('PUBLISHED', null, '24 obligations ready for a Policy Authority\'s review.')).toBe('24 obligations ready for a Policy Authority\'s review.');
    expect(line('STEP', 'start', 'Reading pull request #6.')).toBe('Reading pull request #6.');
    expect(line('STEP_DONE', 'validate', 'agent.change_analyst done.')).toBe('agent.change_analyst done.');     // names another step: not the default wording, so left alone
    expect(line('STEP_DONE', null, 'start done.')).toBe('start done.');
  });
});
