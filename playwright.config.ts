import { defineConfig, devices } from '@playwright/test';

/**
 * Specs that need the dev/test worker counters (`window.__ALLPDF_DEBUG__`).
 * They run against a separate `vite build --mode metrics` bundle in `dist-metrics`,
 * so the production bundle in `dist` stays free of instrumentation.
 */
const METRICS_SPECS = ['**/perf-baseline.spec.ts', '**/*.metrics.spec.ts'];

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: 'html',
  use: {
    baseURL: 'http://localhost:4173',
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      testIgnore: METRICS_SPECS,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'metrics',
      testMatch: METRICS_SPECS,
      use: { ...devices['Desktop Chrome'], baseURL: 'http://localhost:4174' },
    },
  ],
  webServer: [
    {
      command: 'pnpm preview --port 4173 --host 127.0.0.1',
      port: 4173,
      reuseExistingServer: !process.env.CI,
    },
    {
      command:
        'pnpm build:metrics && pnpm exec vite preview --outDir dist-metrics --port 4174 --strictPort --host 127.0.0.1',
      port: 4174,
      timeout: 180_000,
      reuseExistingServer: !process.env.CI,
    },
  ],
});
