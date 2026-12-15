/**
 * The quality card's pure rule and measures (obligation workflow, Q1): no database, no clock. Everything is counted from facts and
 * their verified citations; a speculation is never evidence; the speculation funnel adds up.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { changedItems, computeQuality, obligationStrengths, strengthOf } from '../server/evaluation/quality.mjs';

const fact = (id, kind, step, ...citations) => ({ id, kind, step, statement: `${id} statement`, citations });
const ob = (id, origin, state, factIds = [], covers) => ({ id, origin, state, factIds, covers });
const card = (over = {}) => computeQuality({ obligations: [], facts: [], candidates: [], flags: [], speculation: { state: 'NOT_IN_THIS_EVALUATION' }, changeItems: null,
  computedAt: '2026-12-15T10:00:00.000Z', ...over });

test('strength / the rule: independent requirement is STRONG, code or non-requirement facts are WEAK, nothing is NONE', () => {
  for (const [name, facts, expected] of [
    ['no facts', [], 'NONE'],
    ['a requirement from Jira', [fact('f', 'REQUIREMENT', 'agent.business_analyst', 'JIRA_ISSUE')], 'STRONG'],
    ['a constraint from Jira search', [fact('f', 'CONSTRAINT', 'agent.risk_historian', 'JIRA_SEARCH')], 'STRONG'],
    ['a requirement from an Xray test', [fact('f', 'REQUIREMENT', 'agent.x', 'XRAY_TEST')], 'STRONG'],
    ['a requirement from indexed text', [fact('f', 'REQUIREMENT', 'agent.api_contract_analyst', 'RAG_RESULT')], 'STRONG'],
    ['a requirement from a policy graph read by the Policy Analyst', [fact('f', 'REQUIREMENT', 'agent.policy_analyst', 'GRAPH_RESULT')], 'STRONG'],
    ['a graph read by another lens is not a policy', [fact('f', 'REQUIREMENT', 'agent.change_analyst', 'GRAPH_RESULT')], 'WEAK'],
    ['a requirement only from the PR diff', [fact('f', 'REQUIREMENT', 'agent.business_analyst', 'PR_DIFF')], 'WEAK'],
    ['a requirement only from code files and code search', [fact('f', 'REQUIREMENT', 'agent.x', 'CODE_FILE', 'CODE_SEARCH')], 'WEAK'],
    ['a risk from Jira is not a requirement', [fact('f', 'RISK', 'agent.risk_historian', 'JIRA_ISSUE')], 'WEAK'],
    ['behaviour, gap and conflict facts', [fact('a', 'BEHAVIOUR', 'x', 'RAG_RESULT'), fact('b', 'COVERAGE_GAP', 'x', 'XRAY_TEST'), fact('c', 'CONFLICT', 'x', 'JIRA_ISSUE')], 'WEAK'],
    ['one independent requirement among weak facts', [fact('a', 'REQUIREMENT', 'x', 'PR_DIFF'), fact('b', 'REQUIREMENT', 'x', 'JIRA_ISSUE')], 'STRONG'],
  ]) assert.equal(strengthOf(facts), expected, name);
});

test('strength / a speculated or hand-made obligation is NONE whatever its links, and the same data gives the same answer', () => {
  const facts = [fact('f1', 'REQUIREMENT', 'agent.business_analyst', 'JIRA_ISSUE')];
  const obligations = [ob('a', 'GENERATED', 'DRAFT', ['f1']), ob('s', 'SPECULATED', 'DRAFT', ['f1']), ob('m', 'MANUAL', 'DRAFT', ['f1']), ob('e', 'GENERATED', 'DRAFT', [])];
  const first = obligationStrengths(obligations, facts);
  assert.deepEqual(first, { a: 'STRONG', s: 'NONE', m: 'NONE', e: 'NONE' });
  assert.deepEqual(obligationStrengths(obligations, facts), first);
  assert.deepEqual(obligationStrengths([ob('x', 'GENERATED', 'DRAFT', ['missing'])], facts), { x: 'NONE' }, 'a link to a fact that is not there counts for nothing');
});

test('evidence mix / counted by strength and origin; speculation never reaches an evidence numerator', () => {
  const facts = [fact('f1', 'REQUIREMENT', 'x', 'JIRA_ISSUE'), fact('f2', 'BEHAVIOUR', 'x', 'PR_DIFF')];
  const c = card({ facts, obligations: [ob('a', 'GENERATED', 'DRAFT', ['f1']), ob('b', 'GENERATED', 'DRAFT', ['f2']), ob('s1', 'SPECULATED', 'IN_REVIEW', ['f1']),
    ob('s2', 'SPECULATED', 'DRAFT'), ob('m', 'MANUAL', 'DRAFT')] });
  assert.deepEqual(c.evidence, { STRONG: { AGENT: 1, SPECULATED: 0, MANUAL: 0 }, WEAK: { AGENT: 1, SPECULATED: 0, MANUAL: 0 }, NONE: { AGENT: 0, SPECULATED: 2, MANUAL: 1 } });
  assert.equal(c.evidence.STRONG.SPECULATED + c.evidence.WEAK.SPECULATED, 0);
});

test('requirement coverage / a rejected obligation still covers; zero stays zero; no NaN anywhere', () => {
  const facts = [fact('r1', 'REQUIREMENT', 'agent.business_analyst', 'JIRA_ISSUE'), fact('r2', 'CONSTRAINT', 'agent.policy_analyst', 'GRAPH_RESULT'), fact('b', 'BEHAVIOUR', 'x', 'PR_DIFF')];
  const c = card({ facts, obligations: [ob('a', 'GENERATED', 'REJECTED', ['r1'])] });
  assert.deepEqual(c.requirements, { covered: 1, total: 2, uncovered: [{ factId: 'r2', statement: 'r2 statement', foundBy: 'agent.policy_analyst' }] });
  assert.deepEqual(card().requirements, { covered: 0, total: 0, uncovered: [] });
  assert.ok(!JSON.stringify(card()).includes('NaN'));
});

test('validation / candidates, drops by reason, published, discarded claims and flags by kind and raiser', () => {
  const candidates = [{ id: 'c1', status: 'PUBLISHED' }, { id: 'c2', status: 'DROPPED' }, { id: 'c3', status: 'DROPPED' }, { id: 'c4', status: 'DROPPED' }, { id: 'c5', status: 'PROPOSED' }];
  const flags = [{ kind: 'DUPLICATE', raisedBy: 'CODE', candidateId: 'c2' }, { kind: 'VAGUE', raisedBy: 'CRITIC', candidateId: 'c3' }, { kind: 'DROPPED_CITATION', raisedBy: 'CODE' },
    { kind: 'DROPPED_CITATION', raisedBy: 'CODE' }, { kind: 'CONFLICT', raisedBy: 'CRITIC' }, { kind: 'QUESTION', raisedBy: 'CRITIC' }];
  const v = card({ candidates, flags }).validation;
  assert.deepEqual([v.proposed, v.published, v.discardedClaims, v.dropped], [5, 1, 2, { duplicate: 1, vague: 1, other: 1 }]);
  assert.deepEqual([v.flags.CONFLICT, v.flags.QUESTION, v.flags.DUPLICATE, v.raisedBy], [1, 1, 1, { CODE: 3, CRITIC: 3 }]);
});

test('review progress / by state; accepted of decided counts agent obligations only', () => {
  const r = card({ obligations: [ob('a', 'GENERATED', 'ACCEPTED'), ob('b', 'GENERATED', 'ACCEPTED'), ob('c', 'GENERATED', 'REJECTED'), ob('d', 'GENERATED', 'IN_REVIEW'),
    ob('e', 'SPECULATED', 'ACCEPTED'), ob('f', 'MANUAL', 'REJECTED')] }).review;
  assert.deepEqual(r, { DRAFT: 0, IN_REVIEW: 1, CLARIFICATION_REQUIRED: 0, ACCEPTED: 3, REJECTED: 2, agentDecided: 3, agentAccepted: 2 });
});

test('speculation funnel / raised = droppedByCode + droppedByCritic + kept, and kept = submitted + dismissed + untriaged', () => {
  const rows = [{ status: 'DROPPED', droppedBy: 'CODE' }, { status: 'DROPPED', droppedBy: 'CRITIC' }, { status: 'DROPPED', droppedBy: 'CRITIC' },
    { status: 'PROPOSED' }, { status: 'DISMISSED' }, { status: 'SUBMITTED', obligationState: 'ACCEPTED' }, { status: 'SUBMITTED', obligationState: 'IN_REVIEW' }, { status: 'SUBMITTED', obligationState: 'REJECTED' }];
  const s = card({ speculation: { state: 'DONE', rows } }).speculation;
  assert.equal(s.raised, s.droppedByCode + s.droppedByCritic + s.kept);
  assert.equal(s.kept, s.submitted + s.dismissed + s.untriaged);
  assert.deepEqual([s.raised, s.droppedByCode, s.droppedByCritic, s.kept, s.submitted, s.dismissed, s.untriaged, s.submittedOutcome], [8, 1, 2, 5, 3, 1, 1, { accepted: 1, rejected: 1, open: 1 }]);
});

test('speculation states / not run is never shown as none raised, and "the Critic dropped them all" is its own answer', () => {
  for (const state of ['OFF', 'FAILED', 'NOT_IN_THIS_EVALUATION']) {
    const s = card({ speculation: { state, reason: 'WHY', rows: [{ status: 'PROPOSED' }] } }).speculation;
    assert.deepEqual(s, { state, reason: 'WHY' }, `${state}: no figures at all`);
  }
  const none = card({ speculation: { state: 'DONE', rows: [] } }).speculation;
  assert.deepEqual([none.state, none.raised, none.kept], ['DONE', 0, 0]);
  const dropped = card({ speculation: { state: 'DONE', rows: [{ status: 'DROPPED', droppedBy: 'CRITIC' }] } }).speculation;
  assert.deepEqual([dropped.raised, dropped.droppedByCritic, dropped.kept], [1, 1, 0]);
});

test('change coverage / named by an obligation; not recorded is its own state', () => {
  assert.deepEqual(card().changeItems, { state: 'NOT_RECORDED' });
  const items = [{ kind: 'route', name: 'POST /pay' }, { kind: 'function', name: 'schedule' }, { kind: 'table', name: 'payments' }];
  const c = card({ changeItems: items, obligations: [ob('a', 'GENERATED', 'DRAFT', [], ['POST /pay', 'payments'])] }).changeItems;
  assert.deepEqual(c, { state: 'RECORDED', named: 2, total: 3, unnamed: [{ kind: 'function', name: 'schedule' }] });
});

test('open items / only what is open, each with a count', () => {
  const c = card({ facts: [fact('r', 'REQUIREMENT', 'x', 'JIRA_ISSUE')], obligations: [ob('a', 'GENERATED', 'IN_REVIEW'), ob('b', 'GENERATED', 'ACCEPTED')],
    flags: [{ kind: 'CONFLICT', raisedBy: 'CRITIC' }, { kind: 'QUESTION', raisedBy: 'CODE' }, { kind: 'QUESTION', raisedBy: 'CRITIC' }],
    speculation: { state: 'DONE', rows: [{ status: 'PROPOSED' }] } });
  assert.deepEqual(c.open, [{ kind: 'UNDECIDED_OBLIGATION', count: 1 }, { kind: 'UNTRIAGED_SPECULATION', count: 1 }, { kind: 'UNCOVERED_REQUIREMENT', count: 1 },
    { kind: 'OPEN_CONFLICT', count: 1 }, { kind: 'OPEN_QUESTION', count: 2 }]);
  assert.deepEqual(card().open, []);
});

test('card / carries its rule version and the caller\'s time, and is deterministic', () => {
  const c = card();
  assert.deepEqual([c.rule, c.computedAt], ['strength/v1', '2026-12-15T10:00:00.000Z']);
  assert.deepEqual(card(), c);
});

test('change items / routes, then functions, then tables, leaving out what the agents service leaves out', () => {
  const out = { changedRoutes: ['POST /a', 'POST /a', '  '], changedFunctions: ['f', 7, null, 'x'.repeat(301), 'g'], changedTables: ['t'] };
  assert.deepEqual(changedItems(out), [{ kind: 'ROUTE', name: 'POST /a' }, { kind: 'FUNCTION', name: 'f' }, { kind: 'FUNCTION', name: 'g' }, { kind: 'TABLE', name: 't' }]);
  for (const nothing of [null, undefined, {}, 'text', { changedRoutes: 'not a list' }, { changedFunctions: { 0: 'f' } }]) assert.deepEqual(changedItems(nothing), [], String(nothing));
  assert.equal(changedItems({ changedFunctions: ['x'.repeat(300)] }).length, 1, 'exactly 300 characters is allowed');
});
