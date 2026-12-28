/**
 * Saves the facts of one real run for the backend's tests: every way a test can end, from real Playwright.
 * Run it again when the reporter changes: npm run sample
 */
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { ENVIRONMENT, application, place, workspace } from './harness.mjs';

const titles = file => [...readFileSync(new URL(`./repo/tests/${file}.spec.ts`, import.meta.url), 'utf8').matchAll(/^ *test\('([^']+)'/gm)].map(m => m[1]);

test('save the sample', async t => {
  const tests = [ENVIRONMENT, ...['outcomes', 'browser'].flatMap(file => titles(file).map(title => place(file, title)))];
  const w = await workspace(t, { base: await application(t), tests });
  await w.node('tests.mjs', ['run']);
  writeFileSync(new URL('../fixtures/run-facts.json', import.meta.url), JSON.stringify(w.facts()) + '\n');
});
