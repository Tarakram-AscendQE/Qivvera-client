import { defineConfig } from '@playwright/test';

// A made-up automation repository. It refuses to load without BASE_URL, as VendorPay's does.
if (!process.env.BASE_URL) throw new Error('Set BASE_URL to the environment under test');

export default defineConfig({
  testDir: './tests', timeout: 1500, retries: 1, maxFailures: 1, use: { baseURL: process.env.BASE_URL },
  projects: process.env.TWO_PROJECTS ? [{ name: 'one' }, { name: 'two' }] : [{ name: 'one' }],
});
