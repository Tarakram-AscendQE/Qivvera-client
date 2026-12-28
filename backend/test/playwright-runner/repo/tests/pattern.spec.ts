import { test } from '@playwright/test';

for (const role of ['a', 'b']) test.describe(role, () => {
  test('runs once for each role', async () => {});
});
test.describe('not asked for as a whole', () => {
  test('one of two', async () => {});
  test('two of two', async () => {});
});
