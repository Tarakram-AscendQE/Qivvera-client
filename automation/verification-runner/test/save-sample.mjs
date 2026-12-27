/**
 * Saves the text of one real check run for Qivvera's own tests: every way a test can end, from real Playwright.
 * Run it again when the reporter changes: npm run sample
 */
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { ENVIRONMENT, application, github, place, workspace } from './harness.mjs';

const titles = file => [...readFileSync(new URL(`./repo/tests/${file}.spec.ts`, import.meta.url), 'utf8').matchAll(/^ *test\('([^']+)'/gm)].map(m => m[1]);

test('save the sample', async t => {
  const tests = [ENVIRONMENT, ...['outcomes', 'browser'].flatMap(file => titles(file).map(title => place(file, title)))];
  const w = await workspace(t, { base: await application(t), tests }), hub = await github(t);
  await w.node('tests.mjs', ['run']);
  await w.node('publish.mjs', [], { GH_TOKEN: 'job-token', GITHUB_API_URL: hub.url, GITHUB_REPOSITORY: 'made-up/verifiers' });
  writeFileSync(new URL('../../../backend/test/fixtures/verification-check-run.json', import.meta.url), hub.sent[0].body.output.text + '\n');
});
