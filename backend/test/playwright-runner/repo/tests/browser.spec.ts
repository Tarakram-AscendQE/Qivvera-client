import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => { await page.setContent('<p>hello</p>'); });
test('element check fails in its own time', async ({ page }) => { await expect(page.locator('#no')).toBeVisible({ timeout: 200 }); });
test('element check is cut off by the test time', async ({ page }) => { await expect(page.locator('#no')).toBeVisible({ timeout: 60_000 }); });
test('click times out', async ({ page }) => { await page.click('#no', { timeout: 200 }); });
