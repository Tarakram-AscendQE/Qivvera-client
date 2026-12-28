/** An approved plan whose tests Qivvera's own execution worker runs, and the worker's side of the database. */
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { openEvaluationService } from '../server/evaluation/service.mjs';
import { openDatabase } from '../server/workflow-store.mjs';
import { canonical } from '../server/evaluation/freeze.mjs';
import { startSteps } from '../server/execution/start-steps.mjs';
import { approved } from './verification-run-fixture.mjs';

export const WORKER = 'worker-0001';
export const STEPS = startSteps(JSON.parse(readFileSync(new URL('./fixtures/start-steps-vendorpay.json', import.meta.url), 'utf8')));
export const IMAGES = { tests: 'mcr.microsoft.com/playwright@sha256:' + 'a'.repeat(64), app: 'node@sha256:' + 'b'.repeat(64) };

/** Start steps as an Author's approval writes them. */
export async function saveSteps(h, { version = 1, steps = STEPS, digest } = {}) {
  const text = canonical(steps), row = { id: randomUUID(), version, digest: digest ?? `sha256:${createHash('sha256').update(text).digest('hex')}` };
  await h.sql(`INSERT INTO application_start_steps (id, application_id, version, steps, digest, request_key, approved_by, approved_at) VALUES ($1, $2, $3, $4, $5, $6, 'author@example.test', $7)`,
    [row.id, h.applicationId, version, text, row.digest, randomUUID(), new Date().toISOString()]);
  return row;
}

/** The execution worker's own service on the same database. */
export async function workerOf(t, h, over = {}) {
  const database = { ...h.database, ...over }, service = await openEvaluationService({ database, worker: true, fetchFn: (u, i) => h.net().fetchFn(u, i), secretEnv: { QIVVERA_CREDENTIAL_KEY: h.credentialKey } });
  const db = await openDatabase(database);
  t.after(async () => { await service.close(); await db.close(); });
  return { queue: service.runQueue, db, sql: text => db.transaction(c => c.query(text)) };
}

/** An approved plan with start steps and a first run that waits for a worker. */
export async function waiting(t, { steps = true, start = true, ...options } = {}) {
  const h = await approved(t, { ...options, service: { testRunner: 'WORKER', ...options.service } });
  const ready = { ...h, applicationId: h.appId };
  const saved = steps ? await saveSteps(ready) : null, { queue, db } = await workerOf(t, ready);
  /** Moves one of a run's times into the past: what is fixed in a run can only be changed with its trigger off. */
  const past = async (id, column, minutes) => {
    await h.sql('ALTER TABLE verification_runs DISABLE TRIGGER USER');
    await h.sql(`UPDATE verification_runs SET ${column} = $2 WHERE id = $1`, [id, new Date(Date.now() - minutes * 60_000).toISOString()]);
    await h.sql('ALTER TABLE verification_runs ENABLE TRIGGER USER');
  };
  return { ...ready, steps: saved, queue, db, past, first: start ? (await h.run()).body.run : null };
}
