import { expect, test as base } from '@playwright/test';

// Every way a test can end that Qivvera must tell apart. Each title says what happens.
const test = base.extend<{ broken: string }>({
  broken: async ({}, use) => { expect('fixture').toBe('ready'); await use('x'); },
});
const later = (ms: number) => new Promise(done => setTimeout(done, ms));
const arrange = <T>(title: string, body: () => Promise<T>) => test.step(`arrange: ${title}`, body);

test('passes', async () => { expect(1).toBe(1); });
test('check fails', async () => { expect(200, 'the requester must not approve account 123456789012').toBe(403); });
test('check fails inside a step', async () => { await test.step('outer', async () => { expect(1).toBe(2); }); });
test('soft check fails, then the test goes on', async () => { expect.soft(1).toBe(2); expect(1).toBe(1); });
test('check fails, then the clean-up hangs', async () => { test.info().annotations.push({ type: 'hang' }); expect(1).toBe(2); });
test('soft check fails, then the test times out', async () => { expect.soft(1).toBe(2); await later(5000); });
test('polled check fails in its own time', async () => { await expect.poll(() => 1, { timeout: 200 }).toBe(2); });
test('retried block fails in its own time', async () => { await expect(() => expect(1).toBe(2)).toPass({ timeout: 200 }); });

test('check fails while arranging', async () => { await arrange('data', async () => { expect(500).toBe(201); }); });
test('check fails in a step while arranging', async () => { await arrange('data', async () => { await test.step('inner', async () => { expect(500).toBe(201); }); }); });
test('soft check fails while arranging', async () => { await arrange('data', async () => { expect.soft(500).toBe(201); }); });
test('check fails in a fixture', async ({ broken }) => { expect(broken).toBe('x'); });
test('times out', async () => { await later(5000); });
test('polled check is cut off by the test time', async () => { await expect.poll(() => 1, { timeout: 60_000 }).toBe(2); });
test('retried block is cut off by the test time', async () => { await expect(() => expect(1).toBe(2)).toPass({ timeout: 60_000 }); });
test('script error', async () => { (undefined as any).call(); });
test('caught check, then a script error', async () => { try { expect(1).toBe(2); } catch { /* tried */ } throw new Error('boom'); });
test('caught check, then passes', async () => { try { expect(1).toBe(2); } catch { /* tried */ } });
test('throws its own error', async () => { throw new Error('status was 200'); });
test('marks itself as expected to fail and passes', async () => { test.fail(); });
test('marks itself as expected to fail and fails', async () => { test.fail(); expect(1).toBe(2); });
test('skips itself', async () => { test.skip(true, 'not at this commit'); });

test.describe('with a failing beforeEach', () => {
  test.beforeEach(() => { expect('hook').toBe('ready'); });
  test('check fails in a hook', async () => {});
});
test.describe('with a failing beforeAll', () => {
  test.beforeAll(() => { throw new Error('no database'); });
  test('first after a failing beforeAll', async () => {});
  test('second after a failing beforeAll', async () => {});
});
test.describe('serial', () => {
  test.describe.configure({ mode: 'serial', retries: 0 });
  test('serial first fails', async () => { expect(1).toBe(2); });
  test('serial second never runs', async () => {});
});
test.describe('retried by the file itself', () => {
  test.describe.configure({ retries: 2 });
  test('fails, then passes when repeated', async ({}, info) => { expect(info.retry).toBe(1); });
});
test.afterEach(async ({}, info) => { if (info.annotations.some(a => a.type === 'hang')) await later(5000); });
test.describe('with a failing afterEach', () => {
  test.afterEach(() => { expect('clean-up').toBe('done'); });
  test('check fails while cleaning up', async () => {});
});
