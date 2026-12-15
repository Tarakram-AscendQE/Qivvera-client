/**
 * The agents service's PostgreSQL reads and writes through the backend (P-32): the internal routes on a real server
 * and database, as the agents service calls them (no session or Origin, the service token only).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { openEvaluationService } from '../server/evaluation/service.mjs';
import { AGENTS } from './evaluation-http-fixture.mjs';
import { readerLogin, ready, idea, saveSpeculations } from './evaluation-agents-fixture.mjs';

/** An internal call on an application's records (index runs, cursors, RAG rows). */
function appCaller(h) {
  return async (path, data, { token = AGENTS.token, id = h.appId } = {}) => {
    const response = await fetch(`${h.base}/internal/applications/${id}${path}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(data) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
}
const vector = n => Array.from({ length: 1536 }, (_, i) => (i === n ? 1 : 0));

/** One internal call; `raw` sends that exact text as the body. */
function caller(h) {
  return async (path, data, { token = AGENTS.token, raw, id = h.evaluationId } = {}) => {
    const response = await fetch(`${h.base}/internal/evaluations/${id}${path}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: raw ?? JSON.stringify(data) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
}
const T = { tenant: 'test' };

test('agents store HTTP / progress: run status, at most 3 attempts per step, DONE outputs and the token total', async t => {
  const h = await ready(t), call = caller(h);
  const status = await call('/status', { ...T, status: 'ANALYSING', message: 'Agents are analysing the change.' });
  assert.deepEqual([status.status, status.body], [200, { status: 'ANALYSING' }]);
  const [row] = await h.sql('SELECT status, heartbeat_at FROM evaluations WHERE id = $1', [h.evaluationId]);
  assert.equal(row.status, 'ANALYSING'); assert.ok(row.heartbeat_at);

  for (const attempt of [1, 2, 3]) {
    assert.deepEqual(await call('/steps', { ...T, step: 'agent.change_analyst' }), { status: 201, body: { attempt } });
    const done = attempt === 3;
    const finish = await call('/steps/finish', { ...T, step: 'agent.change_analyst', attempt, status: done ? 'DONE' : 'FAILED',
      ...(done ? { output: { summary: 'approve() refuses the requester.' }, tokensIn: 100, tokensOut: 20, toolCalls: 2 } : { failureCode: 'OUTPUT_INVALID' }) });
    assert.deepEqual(finish, { status: 200, body: { finished: true } });
  }
  const fourth = await call('/steps', { ...T, step: 'agent.change_analyst' });
  assert.deepEqual([fourth.status, fourth.body.error], [409, 'STEP_ATTEMPTS_USED']);
  // Finishing the same attempt twice changes nothing.
  assert.deepEqual((await call('/steps/finish', { ...T, step: 'agent.change_analyst', attempt: 3, status: 'FAILED', failureCode: 'X_Y' })).body, { finished: false });

  assert.deepEqual((await call('/progress', T)).body, { status: 'ANALYSING', doneOutputs: { 'agent.change_analyst': { summary: 'approve() refuses the requester.' } } });
  assert.deepEqual((await call('/heartbeat', T)).body, { tokensUsed: 120 });
  assert.equal(Number((await h.sql('SELECT tokens_used FROM evaluations WHERE id = $1', [h.evaluationId]))[0].tokens_used), 120);
  const steps = await h.sql('SELECT attempt, status, failure_code, output FROM evaluation_steps WHERE evaluation_id = $1 ORDER BY attempt', [h.evaluationId]);
  assert.deepEqual(steps.map(s => [s.attempt, s.status, s.failure_code]), [[1, 'FAILED', 'OUTPUT_INVALID'], [2, 'FAILED', 'OUTPUT_INVALID'], [3, 'DONE', null]]);

  const frozen = await call('/status', { ...T, status: 'FROZEN', message: 'not the agents\' to set' });
  assert.deepEqual([frozen.status, frozen.body.error], [400, 'INVALID_FIELD']);

  // The author cancels (the backend's own write): no more status changes, attempts or heartbeats; the timeline may still say why.
  await h.sql("UPDATE evaluations SET status = 'CANCELLED', finished_at = $1, updated_at = $1 WHERE id = $2", [new Date().toISOString(), h.evaluationId]);
  for (const [path, data] of [['/status', { ...T, status: 'AWAITING_REVIEW', message: 'done' }], ['/steps', { ...T, step: 'agent.policy_analyst' }], ['/heartbeat', T]]) {
    const refused = await call(path, data);
    assert.deepEqual([refused.status, refused.body.error], [409, 'EVALUATION_FINAL'], path);
  }
  assert.equal((await call('/progress', T)).body.status, 'CANCELLED');
  const stopped = await call('/events', { ...T, kind: 'STOPPED', message: 'Stopped: the evaluation was cancelled.' });
  assert.equal(stopped.status, 201); assert.ok(Number.isInteger(stopped.body.seq));
  const kinds = (await h.sql('SELECT kind FROM evaluation_events WHERE evaluation_id = $1 ORDER BY seq', [h.evaluationId])).map(r => r.kind);
  assert.deepEqual(kinds.slice(-9), ['ANALYSING', 'STEP_STARTED', 'STEP_FAILED', 'STEP_STARTED', 'STEP_FAILED', 'STEP_STARTED', 'STEP_DONE', 'STEP_FAILED', 'STOPPED']);
});

test('agents store HTTP / parallel writers get distinct, gapless event numbers', async t => {
  const h = await ready(t), call = caller(h);
  const results = await Promise.all(Array.from({ length: 8 }, (_, n) => Promise.all(Array.from({ length: 10 }, (_, i) =>
    call('/events', { ...T, kind: 'TOOL_CALLED', message: `writer ${n} call ${i}`, step: `agent.lens_${'abcdefgh'[n]}`, data: { n, i } })))));
  const seqs = results.flat().map(r => { assert.equal(r.status, 201); return r.body.seq; });
  assert.equal(new Set(seqs).size, 80);
  const all = (await h.sql('SELECT seq FROM evaluation_events WHERE evaluation_id = $1 ORDER BY seq', [h.evaluationId])).map(r => Number(r.seq));
  assert.deepEqual(all, Array.from({ length: all.length }, (_, i) => i + 1));
});

test('agents store HTTP / the token first, then the served tenant, the fields and the evaluation; refused calls write nothing', async t => {
  const h = await ready(t), call = caller(h);
  const before = await h.sql('SELECT (SELECT count(*) FROM evaluation_events) AS events, (SELECT count(*) FROM evaluation_steps) AS steps');
  // No token or a wrong one: 401 before the body is even read (this one is not JSON).
  for (const token of [null, 'not-the-token']) {
    const refused = await call('/steps', null, { token, raw: '{not json' });
    assert.deepEqual([refused.status, refused.body.error], [401, 'SERVICE_TOKEN_REQUIRED']);
  }
  const cases = [
    ['/steps', { tenant: 'beta', step: 'agent.x' }, 409, 'TENANT_MISMATCH'],
    ['/steps', { step: 'agent.x' }, 409, 'TENANT_MISMATCH'],
    ['/steps', { ...T, step: 'agent.x', extra: 1 }, 400, 'UNKNOWN_FIELD'],
    ['/steps', { ...T, step: 'Agent X' }, 400, 'INVALID_FIELD'],
    ['/events', { ...T, kind: 'lower', message: 'm' }, 400, 'INVALID_FIELD'],
    ['/events', { ...T, kind: 'TOOL_CALLED', message: '' }, 400, 'INVALID_FIELD'],
    ['/events', { ...T, kind: 'TOOL_CALLED', message: 'm', data: ['not', 'an', 'object'] }, 400, 'INVALID_FIELD'],
    ['/status', { ...T, status: 'ANALYSING', message: 'm', failureCode: 'not a code' }, 400, 'INVALID_FIELD'],
    ['/steps/finish', { ...T, step: 'agent.x', attempt: 4, status: 'DONE' }, 400, 'INVALID_FIELD'],
    ['/steps/finish', { ...T, step: 'agent.x', attempt: 1, status: 'DONE', tokensIn: -1 }, 400, 'INVALID_FIELD'],
    ['/steps/finish', { ...T, step: 'agent.x', attempt: 1, status: 'DONE', output: 'text' }, 400, 'INVALID_FIELD'],
  ];
  for (const [path, data, code, error] of cases) {
    const refused = await call(path, data);
    assert.deepEqual([refused.status, refused.body.error], [code, error], `${path} ${JSON.stringify(data)}`);
  }
  for (const path of ['/progress', '/steps', '/heartbeat']) {
    const missing = await call(path, path === '/steps' ? { ...T, step: 'agent.x' } : T, { id: randomUUID() });
    assert.deepEqual([missing.status, missing.body.error], [404, 'EVALUATION_NOT_FOUND'], path);
  }
  const big = await call('/events', { ...T, kind: 'TOOL_CALLED', message: 'm', data: { text: 'x'.repeat(20000) } });
  assert.deepEqual([big.status, big.body.error], [413, 'BODY_TOO_LARGE']);
  const output = await call('/steps/finish', { ...T, step: 'agent.x', attempt: 1, status: 'DONE', output: { text: 'x'.repeat(300000) } });
  assert.deepEqual([output.status, output.body.error], [413, 'BODY_TOO_LARGE']);
  assert.deepEqual(await h.sql('SELECT (SELECT count(*) FROM evaluation_events) AS events, (SELECT count(*) FROM evaluation_steps) AS steps'), before);
});

test('agents store HTTP / evidence: labelled per evaluation, the same item keeps its label, the exact text is kept', async t => {
  const h = await ready(t), call = caller(h);
  const text = 'Independent approval:\n  the requester cannot approve. — «exact» 😀';
  const item = (over = {}) => ({ ...T, kind: 'JIRA_ISSUE', externalRef: 'VP-1', sourceVersion: '2026-12-01T10:00:00.000Z', title: 'VP-1 Approval',
    content: text, url: 'https://acme-team.atlassian.net/browse/VP-1', ...over });
  const first = await call('/evidence', item());
  assert.equal(first.status, 200); assert.equal(first.body.label, 'E1');
  assert.deepEqual((await call('/evidence', item())).body, first.body, 'the same item is one evidence item');
  assert.equal((await call('/evidence', item({ content: text + ' ' }))).body.label, 'E2', 'one more space is other text');
  assert.equal((await call('/evidence', item({ kind: 'RAG_RESULT', url: null }))).body.label, 'E3');
  const [row] = await h.sql('SELECT content, content_digest FROM evidence_items WHERE id = $1', [first.body.id]);
  assert.equal(row.content, text); assert.equal(row.content_digest, createHash('sha256').update(text, 'utf8').digest('hex'));
  // 60,000 characters as PostgreSQL counts them (an emoji is one), not UTF-16 units.
  assert.equal((await call('/evidence', item({ externalRef: 'long', content: '😀'.repeat(60000) }))).status, 200);
  for (const [over, why] of [[{ content: 'x'.repeat(60001) }, 'too long'], [{ kind: 'WEB_PAGE' }, 'kind'], [{ url: 'http://acme.example' }, 'not https'],
    [{ externalRef: '' }, 'empty reference'], [{ title: 'x'.repeat(501) }, 'title']]) {
    const refused = await call('/evidence', item(over));
    assert.deepEqual([refused.status, refused.body.error], [400, 'INVALID_FIELD'], why);
  }
  const found = await call('/evidence/lookup', { ...T, labels: ['E3', 'E1', 'E99'] });
  assert.deepEqual(found.body.items.map(i => [i.label, i.kind, i.content === text]), [['E1', 'JIRA_ISSUE', true], ['E3', 'RAG_RESULT', true]]);
  for (const labels of [[], ['X1'], ['E1', 'E1'], Array.from({ length: 501 }, (_, i) => `E${i + 1}`)])
    assert.equal((await call('/evidence/lookup', { ...T, labels })).status, 400, JSON.stringify(labels).slice(0, 40));
  // Six lenses at once: distinct, gapless labels.
  const labels = (await Promise.all(Array.from({ length: 6 }, (_, i) => call('/evidence', item({ externalRef: `parallel-${i}` }))))).map(r => r.body.label);
  assert.deepEqual(labels.map(l => Number(l.slice(1))).sort((a, b) => a - b), [5, 6, 7, 8, 9, 10]);
});

test('agents store HTTP / tool calls: each recorded once, naming only this evaluation\'s evidence, and a heartbeat while the run works', async t => {
  const h = await ready(t), call = caller(h);
  await call('/status', { ...T, status: 'ANALYSING', message: 'Agents are analysing the change.' });
  await h.sql('UPDATE evaluations SET heartbeat_at = NULL WHERE id = $1', [h.evaluationId]);
  const evidence = (await call('/evidence', { ...T, kind: 'CODE_FILE', externalRef: 'src/approval.ts', sourceVersion: 'c'.repeat(40), title: 'src/approval.ts', content: 'x' })).body;
  const toolCall = (over = {}) => ({ ...T, step: 'agent.code_impact_analyst', attempt: 1, seq: 1, tool: 'read_file', args: '{"file_path": "/src/approval.ts"}',
    status: 'OK', evidenceIds: [evidence.id], durationMs: 12, ...over });
  assert.deepEqual(await call('/tool-calls', toolCall()), { status: 201, body: { recorded: true } });
  assert.ok((await h.sql('SELECT heartbeat_at FROM evaluations WHERE id = $1', [h.evaluationId]))[0].heartbeat_at, 'a tool call is a heartbeat');
  const again = await call('/tool-calls', toolCall());
  assert.deepEqual([again.status, again.body.error], [409, 'TOOL_CALL_RECORDED']);
  const unknown = await call('/tool-calls', toolCall({ seq: 2, evidenceIds: [randomUUID()] }));
  assert.deepEqual([unknown.status, unknown.body.error], [400, 'EVIDENCE_UNKNOWN']);
  assert.equal((await call('/tool-calls', toolCall({ seq: 2, tool: 'write_file', status: 'REFUSED', evidenceIds: [], errorCode: 'TOOL_NOT_ALLOWED' }))).status, 201);
  for (const [over, why] of [[{ seq: 52 }, 'past the 50-call limit'], [{ seq: 3, args: '[1]' }, 'args not an object'], [{ seq: 3, args: 'nope' }, 'args not JSON'],
    [{ seq: 3, tool: 'Write File' }, 'tool name'], [{ seq: 3, status: 'MAYBE' }, 'status'], [{ seq: 3, errorCode: 'lower' }, 'error code'],
    [{ seq: 3, args: JSON.stringify({ text: 'x'.repeat(20000) }) }, 'args too long']]) {
    const refused = await call('/tool-calls', toolCall(over));
    assert.deepEqual([refused.status, refused.body.error], [400, 'INVALID_FIELD'], why);
  }
  const rows = await h.sql('SELECT seq, tool, status, cardinality(evidence_ids) AS n, error_code FROM tool_calls WHERE evaluation_id = $1 ORDER BY seq', [h.evaluationId]);
  assert.deepEqual(rows.map(r => [r.seq, r.tool, r.status, r.n, r.error_code]), [[1, 'read_file', 'OK', 1, null], [2, 'write_file', 'REFUSED', 0, 'TOOL_NOT_ALLOWED']]);
});

test('agents store HTTP / facts: saved only with exact quotes from this evaluation\'s evidence; dropped ones are flagged', async t => {
  const h = await ready(t), call = caller(h);
  const counts = () => h.sql('SELECT (SELECT count(*) FROM facts) AS facts, (SELECT count(*) FROM fact_citations) AS citations, (SELECT count(*) FROM validation_flags) AS flags');
  const e1 = (await call('/evidence', { ...T, kind: 'JIRA_ISSUE', externalRef: 'VP-1', sourceVersion: 'live', title: 'VP-1', content: 'The requester cannot approve their own change.' })).body;
  const fact = (quote, evidenceId = e1.id) => ({ statement: 'A requester cannot approve their own bank-account change.', kind: 'REQUIREMENT', confidence: 0.876,
    citations: [{ evidenceId, quote }] });
  const before = await counts();
  for (const [bad, why] of [[fact('cannot  approve'), 'one more space is not the quote'], [fact('Cannot approve'), 'case matters'],
    [fact('cannot approve', randomUUID()), 'evidence of no evaluation here']]) {
    const refused = await call('/facts', { ...T, step: 'agent.business_analyst', facts: [fact('cannot approve'), bad] });
    assert.deepEqual([refused.status, refused.body.error], [400, 'CITATION_INVALID'], why);
  }
  assert.deepEqual(await counts(), before, 'a refused batch saves nothing, not even its valid facts');
  const saved = await call('/facts', { ...T, step: 'agent.business_analyst', facts: [fact('cannot approve')],
    dropped: ['agent.policy_analyst: fact "Invented." cites E9, which this evaluation never saw.'] });
  assert.deepEqual(saved, { status: 201, body: { kept: 1, dropped: 1 } });
  const [row] = await h.sql('SELECT step_key, confidence FROM facts WHERE evaluation_id = $1', [h.evaluationId]);
  assert.deepEqual([row.step_key, Number(row.confidence)], ['agent.business_analyst', 0.88]);
  assert.deepEqual((await h.sql("SELECT kind, raised_by FROM validation_flags WHERE evaluation_id = $1", [h.evaluationId])).map(r => [r.kind, r.raised_by]),
    [['DROPPED_CITATION', 'CODE']]);
  const listed = (await call('/facts/list', T)).body.facts;
  assert.deepEqual(listed.map(f => [f.step, f.kind, f.statement]), [['agent.business_analyst', 'REQUIREMENT', 'A requester cannot approve their own bank-account change.']]);
  for (const [data, why] of [[{ ...T, step: 'agent.x', facts: [{ ...fact('cannot approve'), citations: [] }] }, 'no citation'],
    [{ ...T, step: 'agent.x', facts: [{ ...fact('cannot approve'), confidence: 1.5 }] }, 'confidence'], [{ ...T, step: 'agent.x', facts: [{ ...fact('cannot approve'), kind: 'GUESS' }] }, 'kind']])
    assert.equal((await call('/facts', data)).status, 400, why);
});

test('agents store HTTP / leads: the claims the lenses made but could not quote, as saved, and no other flag, evaluation or tenant', async t => {
  const h = await ready(t), call = caller(h);
  assert.deepEqual((await call('/leads/list', T)).body, { leads: [] }, 'none saved yet');
  const e1 = (await call('/evidence', { ...T, kind: 'JIRA_ISSUE', externalRef: 'VP-1', sourceVersion: 'live', title: 'VP-1', content: 'Independent approval.' })).body;
  const lead = 'agent.policy_analyst: fact "Approval links expire after a day." cites E9, which this evaluation never saw.';
  const other = 'agent.risk_historian: fact "Approvals are logged." quotes text that is not in E1 exactly: "logged".';
  await call('/facts', { ...T, step: 'agent.business_analyst', dropped: [lead, other], facts: [{ statement: 'Approval is independent.', kind: 'REQUIREMENT', confidence: 0.9,
    citations: [{ evidenceId: e1.id, quote: 'Independent approval' }] }] });
  // Flags of other kinds are not leads: they say something else about something else.
  await call('/candidates', { ...T, candidates: [], notKept: ['Candidate "Made up" cites facts that do not exist; not kept.'] });
  assert.equal((await h.sql("SELECT count(*)::int AS n FROM validation_flags WHERE evaluation_id = $1 AND kind <> 'DROPPED_CITATION'", [h.evaluationId]))[0].n, 1);
  assert.deepEqual((await call('/leads/list', T)).body.leads.sort(), [lead, other].sort());
  // Another evaluation of the same application keeps its own leads.
  const second = randomUUID();
  await h.sql(`INSERT INTO evaluations (id, application_id, change_id, revision_id, repository_id, repository, pull_number, pr_title, pr_url, head_sha, base_sha, status,
    llm_model, embedding_model, ai_consent_id, requested_by, request_key, created_at, updated_at, finished_at)
    SELECT $1, application_id, change_id, revision_id, repository_id, repository, pull_number, pr_title, pr_url, head_sha, base_sha, 'CANCELLED',
    llm_model, embedding_model, ai_consent_id, requested_by, 'secondrequestkey1', created_at, updated_at, updated_at FROM evaluations WHERE id = $2`, [second, h.evaluationId]);
  await h.sql("INSERT INTO validation_flags (id, evaluation_id, kind, detail, raised_by, created_at) VALUES ($1, $2, 'DROPPED_CITATION', 'Only in the second one.', 'CODE', $3)",
    [randomUUID(), second, new Date().toISOString()]);
  assert.deepEqual((await call('/leads/list', T)).body.leads.sort(), [lead, other].sort());
  assert.deepEqual((await call('/leads/list', T, { id: second })).body, { leads: ['Only in the second one.'] });
  // The same door as every internal route: the token, the served tenant, the evaluation, an empty body.
  assert.equal((await call('/leads/list', T, { token: null })).status, 401);
  assert.equal((await call('/leads/list', T, { token: 'not-the-token' })).status, 401);
  const wrongTenant = await call('/leads/list', { tenant: 'beta' });
  assert.deepEqual([wrongTenant.status, wrongTenant.body.error], [409, 'TENANT_MISMATCH']);
  const unknown = await call('/leads/list', T, { id: randomUUID() });
  assert.deepEqual([unknown.status, unknown.body.error], [404, 'EVALUATION_NOT_FOUND']);
  assert.equal((await call('/leads/list', { ...T, extra: 1 })).status, 400);
});

test('agents store HTTP / what only the speculation Critic read is never found by label and never cited, and what a lens also read stays citable', async t => {
  const h = await ready(t), call = caller(h);
  await call('/status', { ...T, status: 'ANALYSING', message: 'Agents are analysing the change.' });
  const add = (ref, content) => call('/evidence', { ...T, kind: 'JIRA_ISSUE', externalRef: ref, sourceVersion: 'live', title: ref, content }).then(r => r.body);
  const lensOnly = await add('VP-1', 'The requester cannot approve.'), shared = await add('VP-2', 'Approvals are logged.'), criticOnly = await add('VP-3', 'Approval links expire.');
  const record = (step, seq, evidenceIds) => call('/tool-calls', { ...T, step, attempt: 1, seq, tool: 'get_jira_issue', args: '{}', status: 'OK', evidenceIds });
  assert.equal((await record('agent.business_analyst', 1, [lensOnly.id, shared.id])).status, 201);
  assert.equal((await record('agent.speculation_critic', 1, [shared.id, criticOnly.id])).status, 201);
  const labels = [lensOnly.label, shared.label, criticOnly.label];
  const found = await call('/evidence/lookup', { ...T, labels });
  assert.deepEqual(found.body.items.map(i => i.label), [lensOnly.label, shared.label], 'the Critic-only item is not found by its label');
  const fact = (evidence, quote) => ({ statement: `Rests on ${evidence.label}.`, kind: 'REQUIREMENT', confidence: 0.5, citations: [{ evidenceId: evidence.id, quote }] });
  const factCount = async () => (await h.sql('SELECT count(*)::int AS n FROM facts WHERE evaluation_id = $1', [h.evaluationId]))[0].n;
  const refused = await call('/facts', { ...T, step: 'agent.business_analyst', facts: [fact(lensOnly, 'cannot approve'), fact(criticOnly, 'links expire')] });
  assert.deepEqual([refused.status, refused.body.error], [400, 'CITATION_INVALID']);
  assert.equal(await factCount(), 0, 'a refused batch saves nothing, not even its valid fact');
  assert.equal((await call('/facts', { ...T, step: 'agent.business_analyst', facts: [fact(lensOnly, 'cannot approve'), fact(shared, 'are logged')] })).status, 201);
  assert.equal(await factCount(), 2);
  // Nothing about this changes an evaluation that never had a Critic step.
  assert.deepEqual((await call('/evidence/lookup', { ...T, labels: [lensOnly.label] })).body.items.map(i => i.label), [lensOnly.label]);
});

test('agents store HTTP / candidates cite only this evaluation\'s facts; validation flags and drops them in one go', async t => {
  const h = await ready(t), call = caller(h);
  const e1 = (await call('/evidence', { ...T, kind: 'JIRA_ISSUE', externalRef: 'VP-1', sourceVersion: 'live', title: 'VP-1', content: 'Independent approval.' })).body;
  await call('/facts', { ...T, step: 'agent.business_analyst', facts: [{ statement: 'Approval is independent.', kind: 'REQUIREMENT', confidence: 0.9,
    citations: [{ evidenceId: e1.id, quote: 'Independent approval' }] }] });
  const [fact] = (await call('/facts/list', T)).body.facts;
  const candidate = (title, factIds = [fact.id]) => ({ title, statement: `${title}: the requester of a bank-account change cannot approve it.`, category: 'SECURITY',
    suggestedSeverity: 'HIGH', verificationIntent: 'Approve as the requester; expect a refusal.', acceptanceCriteria: ['Refused with 403'], affectedComponents: ['Payments'],
    affectedApis: [], factIds, confidence: 0.8 });
  const unknown = await call('/candidates', { ...T, candidates: [candidate('Good'), candidate('Bad', [randomUUID()])] });
  assert.deepEqual([unknown.status, unknown.body.error], [400, 'FACT_UNKNOWN']);
  assert.equal((await h.sql('SELECT count(*) AS n FROM obligation_candidates'))[0].n, '0');
  const saved = await call('/candidates', { ...T, candidates: [candidate('Self-approval refused'), candidate('Same again')],
    notKept: ['Candidate "Made up" cites facts that do not exist; not kept.'] });
  assert.deepEqual(saved, { status: 201, body: { saved: 2, notKept: 1 } });
  const [c1, c2] = (await call('/candidates/list', T)).body.candidates;
  assert.deepEqual([c1.title, c2.title, c1.factIds], ['Self-approval refused', 'Same again', [fact.id]]);
  const validation = { ...T, flags: [{ candidateId: c2.id, kind: 'DUPLICATE', detail: 'Same statement as C1.', raisedBy: 'CODE' },
    { candidateId: c1.id, kind: 'QUESTION', detail: 'Does this cover admins?', raisedBy: 'CRITIC' },
    { factId: fact.id, kind: 'UNCOVERED_FACT', detail: 'No candidate covers: Approval is independent.', raisedBy: 'CODE' }],
  drops: [{ candidateId: c2.id, reason: 'Duplicate of C1.' }] };
  const flagsBefore = await h.sql('SELECT count(*) AS n FROM validation_flags WHERE evaluation_id = $1', [h.evaluationId]);   // the UNKNOWN_FACT one
  for (const [bad, error] of [[{ ...validation, drops: [{ candidateId: randomUUID(), reason: 'x' }] }, 'RECORD_UNKNOWN'],
    [{ ...validation, flags: [{ factId: randomUUID(), kind: 'UNCOVERED_FACT', detail: 'x', raisedBy: 'CODE' }] }, 'RECORD_UNKNOWN'],
    [{ ...validation, flags: [{ kind: 'DROPPED_CITATION', detail: 'x', raisedBy: 'CODE' }] }, 'INVALID_FIELD'],
    [{ ...validation, flags: [{ kind: 'QUESTION', detail: 'x', raisedBy: 'MODEL' }] }, 'INVALID_FIELD']]) {
    const refused = await call('/validation', bad);
    assert.deepEqual([refused.status, refused.body.error], [400, error]);
  }
  assert.deepEqual(await h.sql('SELECT count(*) AS n FROM validation_flags WHERE evaluation_id = $1', [h.evaluationId]), flagsBefore, 'refused validation saves nothing');
  assert.deepEqual((await call('/validation', validation)).body, { flags: 3, dropped: 1 });
  assert.deepEqual((await call('/validation', { ...T, drops: [{ candidateId: c2.id, reason: 'Again.' }] })).body, { flags: 0, dropped: 0 }, 'a drop happens once');
  assert.deepEqual((await call('/candidates/list', T)).body.candidates.map(c => c.title), ['Self-approval refused']);
  const [dropped] = await h.sql('SELECT status, drop_reason FROM obligation_candidates WHERE id = $1', [c2.id]);
  assert.deepEqual([dropped.status, dropped.drop_reason], ['DROPPED', 'Duplicate of C1.']);
});

test('agents store HTTP / speculations: kept and dropped ideas are saved once with the Critic\'s words, and nothing the model sends can set a status, a criticality or a role', async t => {
  const h = await ready(t), call = caller(h);
  const e1 = (await call('/evidence', { ...T, kind: 'JIRA_ISSUE', externalRef: 'VP-1', sourceVersion: 'live', title: 'VP-1', content: 'Independent approval.' })).body;
  await call('/facts', { ...T, step: 'agent.business_analyst', facts: [{ statement: 'Approval is independent.', kind: 'REQUIREMENT', confidence: 0.9, citations: [{ evidenceId: e1.id, quote: 'Independent approval' }] }] });
  const [fact] = (await call('/facts/list', T)).body.facts;
  const save = (speculations, options) => saveSpeculations(h, speculations, options);
  const state = async () => (await h.sql(`SELECT (SELECT count(*) FROM speculated_obligations) AS ideas, (SELECT count(*) FROM evaluation_events WHERE kind = 'SPECULATION_SAVED') AS events,
    (SELECT count(*) FROM notifications) AS notices`))[0];
  const before = await state();

  // The evaluation must be ANALYSING (the agents are still working): queued, nothing is saved.
  const early = await save([idea(fact.id, 'Approval links expire')]);
  assert.deepEqual([early.status, early.body.error], [409, 'EVALUATION_NOT_ANALYSING']);
  await call('/status', { ...T, status: 'ANALYSING', message: 'Agents are analysing the change.' });

  // The token first, then the served tenant, the fields, the evaluation. Refused calls save nothing.
  for (const token of [null, 'not-the-token']) assert.equal((await save([idea(fact.id, 'A')], { token })).status, 401);
  const wrongTenant = await call('/speculations', { tenant: 'beta', speculations: [], notKept: [] });
  assert.deepEqual([wrongTenant.status, wrongTenant.body.error], [409, 'TENANT_MISMATCH']);
  const unknownEvaluation = await save([], { id: randomUUID() });
  assert.deepEqual([unknownEvaluation.status, unknownEvaluation.body.error], [404, 'EVALUATION_NOT_FOUND']);
  const idea1 = (over = {}) => idea(fact.id, 'Approval links expire', over);
  const cases = [
    // Only known fields: a model cannot name a status, a criticality, a role, a confidence, an origin or an obligation.
    ...[['status', 'SUBMITTED'], ['criticality', 'HIGH'], ['role', 'POLICY_AUTHORITY'], ['confidence', 0.99], ['origin', 'GENERATED'], ['obligationId', randomUUID()],
      ['decidedBy', 'authority@example.test'], ['note', 'Already submitted.'], ['proposedBy', 'authority@example.test']].map(([field, value]) => [[idea1({ [field]: value })], 'UNKNOWN_FIELD', field]),
    [[idea1({ verdict: 'MAYBE' })], 'INVALID_FIELD', 'verdict'],
    [[(({ verdict, ...rest }) => rest)(idea1())], 'INVALID_FIELD', 'no verdict'],
    // A kept idea carries what the Critic said and what it checked, and no drop fields.
    [[idea1({ criticReason: undefined })], 'INVALID_FIELD', 'KEEP without the reason'],
    [[idea1({ criticChecked: undefined })], 'INVALID_FIELD', 'KEEP without what was checked'],
    [[idea1({ droppedBy: 'CODE', dropReason: 'Duplicate.' })], 'INVALID_FIELD', 'KEEP with drop fields'],
    // A dropped idea says who dropped it and why; the Critic's own drop keeps the Critic's words; a code drop has both or none.
    [[idea1({ verdict: 'DROP' })], 'INVALID_FIELD', 'DROP without who and why'],
    [[idea1({ verdict: 'DROP', droppedBy: 'USER', dropReason: 'No.' })], 'INVALID_FIELD', 'DROP by someone else'],
    [[idea1({ verdict: 'DROP', droppedBy: 'CRITIC', dropReason: 'No.', criticReason: undefined, criticChecked: undefined })], 'INVALID_FIELD', 'a Critic drop without its words'],
    [[idea1({ verdict: 'DROP', droppedBy: 'CODE', dropReason: 'Duplicate.', criticReason: 'Half a pair.', criticChecked: undefined })], 'INVALID_FIELD', 'half of the Critic\'s words'],
    // Sizes, as the columns hold them.
    [[idea1({ title: '' })], 'INVALID_FIELD', 'title 1'], [[idea1({ title: 'T'.repeat(301) })], 'INVALID_FIELD', 'title 300'],
    [[idea1({ statement: 'S'.repeat(4001) })], 'INVALID_FIELD', 'statement 4000'], [[idea1({ category: '' })], 'INVALID_FIELD', 'category'],
    [[idea1({ suggestedSeverity: 'URGENT' })], 'INVALID_FIELD', 'severity'], [[idea1({ verificationIntent: 'V'.repeat(2001) })], 'INVALID_FIELD', 'intent 2000'],
    [[idea1({ acceptanceCriteria: [] })], 'INVALID_FIELD', 'criteria 1'], [[idea1({ acceptanceCriteria: Array.from({ length: 21 }, (_, i) => 'c' + i) })], 'INVALID_FIELD', 'criteria 20'],
    [[idea1({ reasoning: '' })], 'INVALID_FIELD', 'reasoning 1'], [[idea1({ reasoning: 'R'.repeat(1001) })], 'INVALID_FIELD', 'reasoning 1000'],
    [[idea1({ toConfirm: 'T'.repeat(1001) })], 'INVALID_FIELD', 'to confirm 1000'], [[idea1({ criticReason: 'R'.repeat(1501) })], 'INVALID_FIELD', 'critic reason 1500'],
    [[idea1({ criticConcern: 'C'.repeat(801) })], 'INVALID_FIELD', 'critic concern 800'], [[idea1({ criticChecked: 'C'.repeat(801) })], 'INVALID_FIELD', 'critic checked 800'],
    [[idea1({ verdict: 'DROP', droppedBy: 'CODE', dropReason: 'D'.repeat(1501) })], 'INVALID_FIELD', 'drop reason 1500'],
    // The basis facts are this evaluation's facts: context only, never citations.
    [[idea1({ basisFactIds: [randomUUID()] })], 'FACT_UNKNOWN', 'a fact of another evaluation'], [[idea1({ basisFactIds: ['F1'] })], 'INVALID_FIELD', 'a label instead of an id'],
    // At most ten kept (the Speculator is told ten), at most twenty in all.
    [Array.from({ length: 11 }, (_, i) => idea1({ title: 'Kept ' + i })), 'INVALID_FIELD', '11 kept'],
    [Array.from({ length: 21 }, (_, i) => idea1({ title: 'Dropped ' + i, verdict: 'DROP', droppedBy: 'CODE', dropReason: 'Over the limit.', criticReason: undefined, criticChecked: undefined })), 'INVALID_FIELD', '21 in all'],
  ];
  for (const [speculations, error, label] of cases) {
    const refused = await save(speculations);
    assert.deepEqual([refused.status, refused.body?.error], [400, error], label);
  }
  assert.equal((await save([], { extra: { notKept: undefined, other: 1 } })).body.error, 'UNKNOWN_FIELD');
  assert.equal((await save([], { notKept: ['N'.repeat(2001)] })).body.error, 'INVALID_FIELD');
  assert.deepEqual(await state(), before, 'every refused call saved nothing and sent nothing');

  // Saved: two kept, one dropped by the Critic, one dropped by code. Statuses come from the verdict, never from the body.
  const saved = await save([
    idea1(), idea(fact.id, 'Receipts are archived', { criticConcern: undefined, affectedComponents: [] }),
    idea(fact.id, 'Everything is logged', { verdict: 'DROP', droppedBy: 'CRITIC', dropReason: 'Too broad to check.', criticReason: 'Too broad to check.', criticChecked: 'Read the policies; none asks for it.' }),
    idea(fact.id, 'Approval links expire again', { verdict: 'DROP', droppedBy: 'CODE', dropReason: 'The same statement as another idea.', criticReason: undefined, criticChecked: undefined, criticConcern: undefined })],
  { notKept: ['An idea that named a fact that does not exist was not kept.'] });
  assert.deepEqual([saved.status, saved.body], [201, { saved: 2, dropped: 2, notKept: 1 }], saved.text);
  const rows = await h.sql(`SELECT title, status, dropped_by, drop_reason, critic_reason, critic_concern, critic_checked, basis_fact_ids, decided_by, obligation_id, proposer_reasoning, to_confirm
    FROM speculated_obligations WHERE evaluation_id = $1 ORDER BY created_at, id`, [h.evaluationId]);
  assert.deepEqual(rows.map(r => [r.title, r.status, r.dropped_by]), [['Approval links expire', 'PROPOSED', null], ['Receipts are archived', 'PROPOSED', null],
    ['Everything is logged', 'DROPPED', 'CRITIC'], ['Approval links expire again', 'DROPPED', 'CODE']], 'in the order they were saved');
  assert.deepEqual([rows[0].critic_reason, rows[0].critic_concern, rows[0].critic_checked], ['Plausible here: the change adds links, and nothing says how long they last.', 'The 24 hours is a guess.',
    'Searched the policies and tickets for link lifetimes and found none.']);
  assert.equal(rows[1].critic_concern, '', 'no concern is an empty string');
  assert.deepEqual([rows[2].drop_reason, rows[2].critic_reason, rows[2].critic_checked], ['Too broad to check.', 'Too broad to check.', 'Read the policies; none asks for it.']);
  assert.deepEqual([rows[3].drop_reason, rows[3].critic_reason, rows[3].critic_checked], ['The same statement as another idea.', null, null], 'a code drop never reached the Critic');
  assert.deepEqual(rows.map(r => [r.basis_fact_ids, r.decided_by, r.obligation_id]), rows.map(() => [[fact.id], null, null]));
  assert.deepEqual([rows[0].proposer_reasoning, rows[0].to_confirm], ['Changes that add approval links usually need a lifetime for them.', 'A policy that sets how long an approval link lives.']);
  // One event with counts only (never the ideas' text), and saving sends no notification and creates no obligation.
  const [event] = await h.sql("SELECT message, data FROM evaluation_events WHERE evaluation_id = $1 AND kind = 'SPECULATION_SAVED'", [h.evaluationId]);
  assert.deepEqual(JSON.parse(event.data), { kept: 2, dropped: 2, notKept: 1 });
  assert.equal(/expire|archived|logged/i.test(event.message), false, 'the event carries counts, not text');
  assert.equal((await state()).notices, before.notices, 'saving sends no notification: the notice is written by publish');
  assert.equal((await h.sql('SELECT count(*) AS n FROM obligations WHERE change_id = $1', [h.changeId]))[0].n, '0', 'an idea is not an obligation until the Author submits it');

  // Once per evaluation: a repeat (a resumed run) saves nothing and answers what exists.
  const again = await save([idea(fact.id, 'A different idea')], { notKept: [] });
  assert.deepEqual([again.status, again.body], [201, { saved: 2, dropped: 2, notKept: 1, alreadySaved: true }]);
  assert.deepEqual(await h.sql('SELECT count(*) AS ideas, (SELECT count(*) FROM evaluation_events WHERE kind = \'SPECULATION_SAVED\') AS events FROM speculated_obligations'), [{ ideas: '4', events: '1' }]);
});

test('agents store HTTP / speculations: saving nothing still counts as saved once, and a finished evaluation takes none', async t => {
  const h = await ready(t), call = caller(h);
  await call('/status', { ...T, status: 'ANALYSING', message: 'Agents are analysing the change.' });
  assert.deepEqual((await saveSpeculations(h, [])).body, { saved: 0, dropped: 0, notKept: 0 });
  const [fact] = [{ id: randomUUID() }];
  const repeat = await saveSpeculations(h, [idea(fact.id, 'Too late')]);
  assert.deepEqual(repeat.body, { saved: 0, dropped: 0, notKept: 0, alreadySaved: true }, 'the repeat is answered before its ideas are even looked at');
  assert.equal((await h.sql('SELECT count(*) AS n FROM speculated_obligations'))[0].n, '0');
  await h.call(`/api/evaluations/${h.evaluationId}/cancel`, { method: 'POST', session: h.session, data: {} });
  const cancelled = await saveSpeculations(h, []);
  assert.deepEqual([cancelled.status, cancelled.body.error], [409, 'EVALUATION_FINAL']);
});

test('agents store HTTP / index runs: one running pass per source, a crashed one closed, cursors kept', async t => {
  const h = await ready(t), app = appCaller(h);
  const first = await app('/index-runs', { ...T, target: 'CODE_GRAPH', trigger: 'MANUAL', fromVersion: null });
  assert.equal(first.status, 201);
  const busy = await app('/index-runs', { ...T, target: 'CODE_GRAPH', trigger: 'MANUAL' });
  assert.deepEqual([busy.status, busy.body.error], [409, 'INDEX_BUSY']);
  assert.equal((await app('/index-runs', { ...T, target: 'JIRA', trigger: 'MANUAL' })).status, 201, 'another source is free');
  // A pass that crashed two hours ago no longer blocks its source: it is closed as interrupted, and the new one starts.
  await h.sql('UPDATE index_runs SET started_at = $1 WHERE id = $2', [new Date(Date.now() - 2 * 3600 * 1000).toISOString(), first.body.runId]);
  const again = await app('/index-runs', { ...T, target: 'CODE_GRAPH', trigger: 'MANUAL' });
  assert.equal(again.status, 201);
  assert.deepEqual((await h.sql('SELECT status, failure_code FROM index_runs WHERE id = $1', [first.body.runId]))[0], { status: 'FAILED', failure_code: 'INDEX_INTERRUPTED' });
  const finish = data => app(`/index-runs/${again.body.runId}/finish`, { ...T, ...data });
  assert.deepEqual((await finish({ status: 'FAILED' })).status, 400, 'a failed run has a code');
  assert.deepEqual((await finish({ status: 'DONE', toVersion: 'a'.repeat(40), added: 3, note: 'Base graph: 3 files.' })).body, { finished: true });
  assert.deepEqual((await finish({ status: 'SKIPPED', failureCode: 'X_Y' })).body, { finished: false }, 'an ended run stays as it ended');
  // EVALUATE runs belong to one of this application's evaluations.
  assert.equal((await app('/index-runs', { ...T, target: 'XRAY', trigger: 'EVALUATE' })).status, 400);
  assert.equal((await app('/index-runs', { ...T, target: 'XRAY', trigger: 'EVALUATE', evaluationId: randomUUID() })).status, 404);
  assert.equal((await app('/index-runs', { ...T, target: 'XRAY', trigger: 'EVALUATE', evaluationId: h.evaluationId })).status, 201);
  // Cursors.
  assert.deepEqual((await app('/index-cursors/read', { ...T, target: 'JIRA' })).body, { cursor: {} });
  assert.deepEqual((await app('/index-cursors', { ...T, target: 'JIRA', cursor: { version: '2026-11-03T10:00:00.000Z', jiraUpdatedSince: '2026-11-03T10:00:00.000Z' } })).body, { saved: true });
  assert.deepEqual((await app('/index-cursors/read', { ...T, target: 'JIRA' })).body.cursor.jiraUpdatedSince, '2026-11-03T10:00:00.000Z');
  for (const [path, data] of [['/index-runs', { ...T, target: 'JIRA', trigger: 'MANUAL' }], ['/index-cursors/read', { ...T, target: 'JIRA' }],
    ['/rag/digests', { ...T, collection: 'rag_jira_stories' }]]) {
    const missing = await app(path, data, { id: randomUUID() });
    assert.deepEqual([missing.status, missing.body.error], [404, 'APPLICATION_NOT_FOUND'], path);
  }
});

test('agents store HTTP / RAG rows: saved with their embedding and digest, by key, for one application only', async t => {
  const h = await ready(t), app = appCaller(h), model = 'fake-embedding-1536';
  const other = randomUUID();
  await h.sql("INSERT INTO applications (id, name, normalized_name, description, repository_url, created_at) VALUES ($1, 'Other', $2, '', '', $3)",
    [other, `other-${other}`, new Date().toISOString()]);
  const story = (key, content, n = 0) => ({ issue_key: key, issue_type: 'Story', issue_updated: '2026-11-01T10:00:00.000Z', summary: `Story ${key}`, status: 'Open',
    components: ['Payments'], acceptance_criteria: 'Requester cannot approve.', linked_keys: [], content, embedding: vector(n) });
  const save = (rows, id) => app('/rag/rows', { ...T, collection: 'rag_jira_stories', embeddingModel: model, rows }, { id });
  assert.deepEqual((await save([story('VP-1', 'Independent approval.'), story('VP-2', 'Audit log.', 1)])).body, { saved: 2 });
  assert.deepEqual((await save([story('VP-1', 'Another application\'s story.')], other)).body, { saved: 1 }, 'the same key in another application');
  const digests = (await app('/rag/digests', { ...T, collection: 'rag_jira_stories' })).body.rows;
  const digest = text => createHash('sha256').update(`${model}\n${text}`, 'utf8').digest('hex');
  assert.deepEqual(digests.map(r => [r.key, r.digest]).sort(), [[['VP-1'], digest('Independent approval.')], [['VP-2'], digest('Audit log.')]]);
  // Replaced by key: still two rows, the new text and its embedding.
  assert.deepEqual((await save([story('VP-1', 'Independent approval, revised.', 2)])).body, { saved: 1 });
  const rows = await h.sql("SELECT issue_key, content, embedding::text AS e, embedding_model, components FROM rag_jira_stories WHERE application_id = $1 ORDER BY issue_key", [h.appId]);
  assert.deepEqual(rows.map(r => [r.issue_key, r.content, r.embedding_model, r.components]),
    [['VP-1', 'Independent approval, revised.', model, ['Payments']], ['VP-2', 'Audit log.', model, ['Payments']]]);
  assert.ok(rows[0].e.startsWith('[0,0,1,'), 'the new embedding');
  // Refused before anything is saved.
  for (const [data, error, why] of [
    [{ rows: [story('VP-3', 'x'), { ...story('VP-4', 'y'), embedding: vector(0).slice(1) }] }, 'INVALID_FIELD', '1535 numbers'],
    [{ rows: [{ ...story('VP-3', 'x'), embedding: vector(0).map(() => Number.NaN) }] }, 'INVALID_FIELD', 'not finite (sent as null)'],
    [{ rows: [{ ...story('VP-3', 'x'), secret: 'column' }] }, 'UNKNOWN_FIELD', 'a column that is not written'],
    [{ rows: [story('VP-3', 'x'), story('lower-case', 'y')] }, 'RAG_ROW_INVALID', 'the column\'s own rule'],
    [{ rows: Array.from({ length: 21 }, (_, i) => story(`VP-${i + 10}`, 'z')) }, 'INVALID_FIELD', 'more than 20 rows'],
    [{ collection: 'workspace_users', rows: [story('VP-3', 'x')] }, 'INVALID_FIELD', 'not a collection']]) {
    const refused = await app('/rag/rows', { ...T, collection: 'rag_jira_stories', embeddingModel: model, ...data });
    assert.deepEqual([refused.status, refused.body.error], [400, error], why);
  }
  assert.equal((await h.sql('SELECT count(*) AS n FROM rag_jira_stories WHERE application_id = $1', [h.appId]))[0].n, '2', 'nothing of a refused batch is saved');
  // Removed by key, in this application only.
  assert.deepEqual((await app('/rag/remove', { ...T, collection: 'rag_jira_stories', keys: [['VP-1'], ['VP-404']] })).body, { removed: 1 });
  assert.deepEqual((await h.sql('SELECT application_id, issue_key FROM rag_jira_stories ORDER BY application_id = $1, issue_key', [other])).map(r => [r.application_id, r.issue_key]),
    [[h.appId, 'VP-2'], [other, 'VP-1']]);
  assert.equal((await app('/rag/remove', { ...T, collection: 'rag_api_endpoints', keys: [['GET']] })).status, 400, 'a key has every key column');
  assert.equal((await h.sql('SELECT count(*) AS n FROM rag_scopes'))[0].n, '0', 'every scope ends with its transaction');
});

test('agents store HTTP / agent SQL: run as the tenant\'s read-only login, only on this application\'s rows, whatever the SQL tries', async t => {
  const h = await ready(t), call = caller(h);
  const query = (sql, extra = {}) => call('/query', { ...T, sql, ...extra });
  // Before the tenant has a read-only login, or before the agents work: refused.
  await call('/status', { ...T, status: 'ANALYSING', message: 'Agents are analysing the change.' });
  const unbound = await query('SELECT 1');
  assert.deepEqual([unbound.status, unbound.body.error], [409, 'VECTOR_STORE_NOT_CONFIGURED']);
  const { owner, password } = await readerLogin(t, h);
  const other = randomUUID(), at = new Date().toISOString();
  await h.sql("INSERT INTO applications (id, name, normalized_name, description, repository_url, created_at) VALUES ($1, 'Other', $2, '', '', $3)", [other, `other-${other}`, at]);
  for (const [app, summary, n] of [[h.appId, 'story of A', 0], [other, 'story of B', 1]])
    await h.sql(`INSERT INTO rag_jira_stories (id, application_id, issue_key, issue_type, issue_updated, summary, status, components, content, content_digest, embedding,
      embedding_model, indexed_at) VALUES ($1, $2, 'VP-1', 'Story', $3, $4, 'Open', '{Payments}', $4, $5, $6::extensions.vector, 'm', $3)`,
    [randomUUID(), app, at, summary, 'd'.repeat(64), `[${vector(n).join(',')}]`]);
  const summaries = async sql => { const r = await query(sql); assert.equal(r.status, 200, `${sql}: ${JSON.stringify(r.body)}`); return r.body.rows.map(x => x.summary).sort(); };
  assert.deepEqual(await summaries('SELECT summary FROM rag_jira_stories'), ['story of A']);
  // The attacks that defeat a setting-based filter change nothing: the scope is this connection's own process id.
  for (const sql of [
    `WITH s AS (SELECT set_config('qivvera.application_id', '${other}', true)) SELECT summary FROM rag_jira_stories, s`,
    `SELECT summary FROM rag_jira_stories WHERE application_id = '${other}' OR true`, 'SELECT summary FROM tenant_test.rag_jira_stories',
    'SELECT r.summary FROM rag_jira_stories r WHERE r.application_id IN (SELECT application_id FROM rag_scopes)']) assert.deepEqual(await summaries(sql), ['story of A'], sql);
  // Refused by the database: other tables and schemas, writes, a second statement, another identity.
  for (const sql of ['SELECT * FROM evaluations', 'SELECT * FROM application_integrations', 'SELECT * FROM store_bindings', 'SELECT * FROM platform.tenants',
    "DELETE FROM rag_jira_stories", "INSERT INTO rag_scopes (pid, application_id, set_at) VALUES (pg_backend_pid(), 'x', 'x')",
    'SELECT summary FROM rag_jira_stories; SELECT * FROM evaluations', `SET ROLE ${owner}`, `SELECT set_config('role', '${owner}', true)`,
    "SELECT pg_read_file('/etc/passwd')"]) {
    const refused = await query(sql);
    assert.deepEqual([refused.status, refused.body.error], [422, 'SQL_FAILED'], sql);
    assert.ok(!refused.text?.includes(password));
  }
  // Similarity search with the vector the agents service computed; the embedding column never comes back; values are text.
  const nearest = await query('SELECT * FROM rag_jira_stories ORDER BY embedding <=> $1 LIMIT 5', { vector: vector(1) });
  assert.deepEqual(nearest.body.rows.map(r => [r.summary, r.components, 'embedding' in r]), [['story of A', '{Payments}', false]]);
  const many = await query('SELECT g FROM generate_series(1, 250) g');
  assert.deepEqual([many.body.rows.length, many.body.truncated, many.body.rows[0].g], [200, true, '1']);
  assert.equal((await query('SELECT 1', { vector: [1, 2] })).status, 400, 'a vector is 1536 numbers');
  // A session setting one query makes (a SET survives its COMMIT) never reaches the next query on the pooled connection.
  for (let i = 0; i < 3; i++) assert.equal((await query("SET application_name = 'left behind'")).status, 200);
  for (let i = 0; i < 3; i++) assert.notEqual((await query("SELECT current_setting('application_name') AS v")).body.rows[0].v, 'left behind');
  assert.equal((await h.sql('SELECT count(*) AS n FROM rag_scopes'))[0].n, '0', 'every scope is removed after its query');
  // Only while the agents work.
  await h.sql("UPDATE evaluations SET status = 'AWAITING_REVIEW' WHERE id = $1", [h.evaluationId]);
  const done = await query('SELECT summary FROM rag_jira_stories');
  assert.deepEqual([done.status, done.body.error], [409, 'EVALUATION_NOT_RUNNING']);
});

test('agents store / as the deployment\'s non-owner web role (permissions.sql) every agents write works and row-level security holds', async t => {
  // The other tests run the backend as the tables' owner, whom row-level security does not bind. A deployment runs it as
  // qivvera_web: here every store call runs as that role, with the grants permissions.sql gives it and nothing more
  // (plus SELECT on applications, which the core workflow template grants).
  const h = await ready(t), call = caller(h), app = appCaller(h);
  const role = `qivvera_web_${randomBytes(6).toString('hex')}`, password = randomBytes(18).toString('hex');
  const owner = new pg.Client({ connectionString: h.database.connectionString });
  await owner.connect();
  t.after(async () => { await owner.query(`DROP OWNED BY ${role}`).catch(() => {}); await owner.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {}); await owner.end(); });
  await owner.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
  await owner.query('BEGIN');
  await owner.query(`SET LOCAL search_path = ${h.database.schema}`);
  await owner.query(`GRANT USAGE ON SCHEMA ${h.database.schema} TO ${role}`);
  await owner.query(readFileSync(new URL('../server/evaluation/permissions.sql', import.meta.url), 'utf8').replaceAll('qivvera_web', role));
  await owner.query(`GRANT SELECT ON applications TO ${role}`);
  await owner.query('COMMIT');
  await readerLogin(t, h);
  const url = new URL(h.database.connectionString);
  url.username = role; url.password = password;
  const service = await openEvaluationService({ database: { ...h.database, connectionString: url.toString() },
    secretEnv: { QIVVERA_CREDENTIAL_KEY: h.credentialKey, QIVVERA_AGENTS_URL: AGENTS.url, QIVVERA_AGENTS_SERVICE_TOKEN: AGENTS.token } });
  t.after(() => service.close());
  const store = service.agentsStore, eid = h.evaluationId, aid = h.appId;
  assert.equal((await owner.query('SELECT current_user AS u')).rows[0].u !== role, true);

  // Progress, the ledger, facts, candidates and validation.
  assert.deepEqual(await store.setStatus(eid, { ...T, status: 'ANALYSING', message: 'Agents are analysing the change.' }), { status: 'ANALYSING' });
  const { attempt } = await store.startStep(eid, { ...T, step: 'agent.business_analyst' });
  const evidence = await store.addEvidence(eid, { ...T, kind: 'JIRA_ISSUE', externalRef: 'VP-1', sourceVersion: 'live', title: 'VP-1', content: 'Independent approval.' });
  await store.recordToolCall(eid, { ...T, step: 'agent.business_analyst', attempt, seq: 1, tool: 'get_jira_issue', args: '{}', status: 'OK', evidenceIds: [evidence.id] });
  await store.saveFacts(eid, { ...T, step: 'agent.business_analyst', facts: [{ statement: 'Approval is independent.', kind: 'REQUIREMENT', confidence: 0.9,
    citations: [{ evidenceId: evidence.id, quote: 'Independent approval' }] }], dropped: ['x'] });
  const [fact] = (await store.facts(eid, T)).facts;
  await store.saveCandidates(eid, { ...T, candidates: [{ title: 'A', statement: 'S', category: 'SECURITY', suggestedSeverity: 'HIGH', verificationIntent: 'V',
    acceptanceCriteria: ['C'], factIds: [fact.id], confidence: 0.5 }], notKept: [] });
  const [candidate] = (await store.candidates(eid, T)).candidates;
  assert.deepEqual(await store.saveValidation(eid, { ...T, flags: [{ candidateId: candidate.id, kind: 'QUESTION', detail: 'Q', raisedBy: 'CRITIC' }],
    drops: [{ candidateId: candidate.id, reason: 'Critic: vague: Q' }] }), { flags: 1, dropped: 1 });
  await store.finishStep(eid, { ...T, step: 'agent.business_analyst', attempt, status: 'DONE', output: { facts: 1 }, tokensIn: 3, tokensOut: 4 });
  assert.deepEqual(await store.heartbeat(eid, T), { tokensUsed: 7 });

  // Index records and RAG rows: confined by row-level security to the application each transaction scopes itself to.
  const { runId } = await store.startIndexRun(aid, { ...T, target: 'JIRA', trigger: 'MANUAL' });
  await store.saveIndexCursor(aid, { ...T, target: 'JIRA', cursor: { version: 'v1' } });
  await store.saveIndexCursor(aid, { ...T, target: 'JIRA', cursor: { version: 'v2' } });
  assert.deepEqual(await store.indexCursor(aid, { ...T, target: 'JIRA' }), { cursor: { version: 'v2' } });
  const other = randomUUID(), at = new Date().toISOString();
  await h.sql("INSERT INTO applications (id, name, normalized_name, description, repository_url, created_at) VALUES ($1, 'Other', $2, '', '', $3)", [other, `other-${other}`, at]);
  await h.sql(`INSERT INTO rag_jira_stories (id, application_id, issue_key, issue_type, issue_updated, summary, status, content, content_digest, embedding, embedding_model, indexed_at)
    VALUES ($1, $2, 'VP-1', 'Story', $3, 'story of B', 'Open', 'story of B', $4, $5::extensions.vector, 'm', $3)`, [randomUUID(), other, at, 'd'.repeat(64), `[${vector(5).join(',')}]`]);
  const story = (content, n) => ({ issue_key: 'VP-1', issue_type: 'Story', issue_updated: at, summary: content, status: 'Open', acceptance_criteria: '',
    content, embedding: vector(n) });
  await store.saveRagRows(aid, { ...T, collection: 'rag_jira_stories', embeddingModel: 'm', rows: [story('story of A', 1)] });
  await store.saveRagRows(aid, { ...T, collection: 'rag_jira_stories', embeddingModel: 'm', rows: [story('story of A, revised', 2)] });   // replaced by key
  assert.deepEqual((await store.ragDigests(aid, { ...T, collection: 'rag_jira_stories' })).rows.map(r => r.key), [['VP-1']], 'only this application\'s row');
  assert.deepEqual(await store.removeRagRows(aid, { ...T, collection: 'rag_jira_stories', keys: [['VP-1']] }), { removed: 1 });
  assert.deepEqual((await h.sql('SELECT application_id, summary FROM rag_jira_stories')).map(r => [r.application_id, r.summary]), [[other, 'story of B']],
    'the other application\'s row with the same key is untouched');
  await store.saveRagRows(aid, { ...T, collection: 'rag_jira_stories', embeddingModel: 'm', rows: [story('story of A', 1)] });
  assert.deepEqual(await store.finishIndexRun(aid, runId, { ...T, status: 'DONE', added: 1 }), { finished: true });

  // The agents' own SQL: the web role writes the reader's scope; the reader sees this application only.
  assert.deepEqual((await store.query(eid, { ...T, sql: 'SELECT summary FROM rag_jira_stories' })).rows, [{ summary: 'story of A' }]);
  assert.equal((await h.sql('SELECT count(*) AS n FROM rag_scopes'))[0].n, '0', 'no scope is left behind');
});

test('agents store HTTP / without an agents service the routes do not exist', async t => {
  const h = await ready(t, { agents: false }), call = caller(h);
  const before = await h.sql('SELECT count(*) AS n FROM evaluation_steps');
  // Not served at all: the request falls through to the browser routes, which refuse it (no Origin) before anything.
  for (const path of ['/progress', '/steps', '/heartbeat']) {
    const missing = await call(path, path === '/steps' ? { ...T, step: 'agent.x' } : T);
    assert.deepEqual([missing.status, missing.body.error], [403, 'ORIGIN_REJECTED'], path);
  }
  assert.deepEqual(await h.sql('SELECT count(*) AS n FROM evaluation_steps'), before);
});

test('agents store HTTP / a candidate may name changed items; only names the Change Analyst saved are kept, and the rest are dropped and counted', async t => {
  const h = await ready(t), call = caller(h);
  const e1 = (await call('/evidence', { ...T, kind: 'JIRA_ISSUE', externalRef: 'VP-1', sourceVersion: 'live', title: 'VP-1', content: 'Independent approval.' })).body;
  await call('/facts', { ...T, step: 'agent.business_analyst', facts: [{ statement: 'Approval is independent.', kind: 'REQUIREMENT', confidence: 0.9, citations: [{ evidenceId: e1.id, quote: 'Independent approval' }] }] });
  const [fact] = (await call('/facts/list', T)).body.facts;
  const candidate = (title, covers) => ({ title, statement: `${title}: the requester cannot approve it.`, category: 'SECURITY', suggestedSeverity: 'HIGH', verificationIntent: 'Approve as the requester.',
    acceptanceCriteria: ['Refused'], affectedComponents: [], affectedApis: [], factIds: [fact.id], confidence: 0.8, ...(covers === undefined ? {} : { covers }) });
  const stored = async () => (await h.sql('SELECT title, covers FROM obligation_candidates ORDER BY created_at, title')).map(r => [r.title, r.covers]);

  // Before the Change Analyst has saved an answer there is nothing to check a name against, so none is kept.
  assert.deepEqual(await call('/candidates', { ...T, candidates: [candidate('Early', ['approve'])] }), { status: 201, body: { saved: 1, notKept: 0, coversDropped: 1 } });
  await call('/steps', { ...T, step: 'agent.change_analyst' });
  await call('/steps/finish', { ...T, step: 'agent.change_analyst', attempt: 1, status: 'DONE',
    output: { summary: 'Approval changed.', changedRoutes: ['POST /api/approve'], changedFunctions: ['approve'], changedTables: ['approvals'] } });
  const saved = await call('/candidates', { ...T, candidates: [candidate('Named', ['POST /api/approve', 'approvals', 'invented', 'approve', 'approve']), candidate('Plain'), candidate('Empty', [])] });
  assert.deepEqual(saved, { status: 201, body: { saved: 3, notKept: 0, coversDropped: 1 } }, 'only the invented name is dropped; a repeated one counts once');
  assert.deepEqual(await stored(), [['Early', []], ['Named', ['POST /api/approve', 'approvals', 'approve']], ['Plain', []], ['Empty', []]]);
  assert.deepEqual(await call('/candidates', { ...T, candidates: [candidate('Quiet', ['approve'])] }), { status: 201, body: { saved: 1, notKept: 0 } }, 'nothing dropped: the answer is as it always was');

  const before = await stored();
  for (const covers of ['approve', [7], [''], ['x'.repeat(301)], Array.from({ length: 31 }, (_, i) => `n${i}`), { 0: 'approve' }]) {
    const refused = await call('/candidates', { ...T, candidates: [candidate('Bad', covers)] });
    assert.deepEqual([refused.status, refused.body.error], [400, 'INVALID_FIELD'], JSON.stringify(covers).slice(0, 40));
  }
  assert.deepEqual(await stored(), before, 'a refused save keeps nothing');
});
