import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env['PLAYWRIGHT_WEB_PORT'] ?? '3100');
const baseURL = process.env['PLAYWRIGHT_BASE_URL'] ?? `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  forbidOnly: Boolean(process.env['CI']),
  retries: process.env['CI'] ? 1 : 0,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL,
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: process.env['PLAYWRIGHT_BASE_URL']
    ? undefined
    : {
        command: `pnpm exec next dev -p ${port}`,
        url: `${baseURL}/login`,
        reuseExistingServer: !process.env['CI'],
        timeout: 120_000,
      },
});
