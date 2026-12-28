import { expect, test } from '@playwright/test';

test('V1/qe-runs-head-commit', async ({ request }) => {
  expect((await (await request.get('/version')).json()).gitSha).toBe(process.env.EXPECTED_SHA);
});
