import { defineConfig, devices } from '@playwright/test';
import { BROWSER_APP_URL } from './src/browser/config.js';

export default defineConfig({
  testDir: './src/browser',
  testMatch: '**/*.pw.spec.ts',
  globalSetup: './src/browser/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  outputDir: 'test-results/browser',
  reporter: [
    ['line'],
    ['html', { open: 'never', outputFolder: 'playwright-report' }],
  ],
  use: {
    baseURL: BROWSER_APP_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
