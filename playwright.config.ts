import { defineConfig, devices } from '@playwright/test';

/**
 * Specs that need the dev/test worker counters (`window.__ALLPDF_DEBUG__`).
 * They run against a separate `vite build --mode metrics` bundle in `dist-metrics`,
 * so the production bundle in `dist` stays free of instrumentation.
 */
const PERF_SPECS = ['**/perf-baseline.spec.ts'];
const METRICS_SPECS = ['**/*.metrics.spec.ts'];
const METRICS_BASE_URL = 'http://localhost:4174';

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
      testIgnore: [...METRICS_SPECS, ...PERF_SPECS],
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'metrics',
      testMatch: METRICS_SPECS,
      use: { ...devices['Desktop Chrome'], baseURL: METRICS_BASE_URL },
    },
    {
      // Baseline timings, on demand only: `pnpm test:perf` (one worker, nothing in parallel).
      // `pnpm test:e2e` selects only the chromium and metrics projects.
      name: 'perf',
      testMatch: PERF_SPECS,
      use: { ...devices['Desktop Chrome'], baseURL: METRICS_BASE_URL },
    },
  ],
  webServer: [
    {
      command: 'pnpm preview --port 4173 --host 127.0.0.1',
      port: 4173,
      reuseExistingServer: !process.env.CI,
    },
    {
      // Builds dist-metrics and serves it; refuses to start while another run holds
      // dist-metrics.lock, so overlapping runs cannot rebuild the bundle under each other.
      command: 'node tests/e2e/serve-metrics.mjs',
      port: 4174,
      timeout: 180_000,
      reuseExistingServer: !process.env.CI,
    },
  ],
});
