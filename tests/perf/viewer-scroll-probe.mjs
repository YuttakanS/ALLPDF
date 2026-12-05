/* global process, console, window, performance, PerformanceObserver, URL, Buffer */
// Phase 1H / H2b.1: measurement probe for the long task of `tests/e2e/viewer.spec.ts`
// (not a test). Runs the same steps as that spec (open a 100-page blank file, six jumps
// down with 150 ms pauses, then the bottom) under CPU throttling, and reports every
// long task with its start time and the step it fell in. With --trace it also breaks
// each long task down into trace events and JavaScript functions.
//
// Usage (a production or metrics build served at --url):
//   node tests/perf/viewer-scroll-probe.mjs --url http://127.0.0.1:4180/ --runs 5 --throttle 4 [--trace] [--dpr 1]
// Output: one `[VIEWER-PROBE] {json}` line per run and a summary line.
import { chromium, devices } from '@playwright/test';
import { TRACE_CATEGORIES, analyzeTrace, markTs } from './trace-analysis.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next === undefined || next.startsWith('--') ? true : next;
}

const url = String(arg('url', 'http://127.0.0.1:4180/'));
const runs = Number(arg('runs', 1));
const throttle = Number(arg('throttle', 1));
const dpr = Number(arg('dpr', 1));
const trace = arg('trace', false) === true;
const pages = Number(arg('pages', 100));
const { createSyntheticPdf } = await import('../../src/dev/synthetic-pdf.ts');
const pdf = Buffer.from(createSyntheticPdf({ pageCount: pages, width: 612, height: 792 }));

const summary = [];
for (let run = 1; run <= runs; run++) {
  const browser = await chromium.launch();
  const context = await browser.newContext({
    ...devices['Desktop Chrome'],
    deviceScaleFactor: dpr,
  });
  const page = await context.newPage();
  if (throttle > 1)
    await (
      await context.newCDPSession(page)
    ).send('Emulation.setCPUThrottlingRate', { rate: throttle });
  await page.addInitScript(() => {
    window.__probeLongTasks = [];
    window.__probeSteps = [];
    new PerformanceObserver((list) => {
      for (const e of list.getEntries())
        window.__probeLongTasks.push({ startTime: e.startTime, duration: e.duration });
    }).observe({ type: 'longtask', buffered: true });
  });
  if (trace) await browser.startTracing(page, { categories: TRACE_CATEGORIES });
  const step = (name) =>
    page.evaluate((n) => {
      performance.mark(`probe:${n}`);
      window.__probeSteps.push({ name: n, at: performance.now() });
    }, name);

  // H5: `?synthetic=N` exists in the dev server only; the same file goes in by the input
  await page.goto(new URL('/', url).href);
  await page
    .getByTestId('file-input')
    .setInputFiles({ name: 'synthetic.pdf', mimeType: 'application/pdf', buffer: pdf });
  await step('goto-done');
  const container = page.getByTestId('viewer-container');
  await page
    .locator('[data-testid="page-container"][data-page-index="0"] canvas')
    .first()
    .waitFor({ timeout: 60_000 });
  await step('first-canvas');
  for (let i = 1; i <= 6; i++) {
    await step(`jump-${i}`);
    await container.evaluate((el, s) => {
      el.scrollTop = (el.scrollHeight / 6) * s;
    }, i);
    await page.waitForTimeout(150);
  }
  await step('bottom');
  await container.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await page
    .locator(`[data-testid="page-container"][data-page-index="${pages - 1}"]`)
    .waitFor({ timeout: 30_000 });
  await step('end');
  const { longTasks, steps } = await page.evaluate(() => ({
    longTasks: window.__probeLongTasks,
    steps: window.__probeSteps,
  }));
  const stepOf = (t) => [...steps].reverse().find((s) => s.at <= t)?.name ?? 'before-goto-done';
  const result = {
    run,
    throttle,
    dpr,
    longTasks: longTasks
      .filter((t) => t.duration > 50)
      .map((t) => ({
        startMs: Math.round(t.startTime),
        ms: Math.round(t.duration),
        step: stepOf(t.startTime),
      })),
    steps: steps.map((s) => [s.name, Math.round(s.at)]),
  };
  if (trace) {
    const json = JSON.parse((await browser.stopTracing()).toString('utf8'));
    // Long task start times relative to the navigation start are on the page clock;
    // trace tasks are given relative to the `probe:goto-done` mark for matching.
    result.trace = analyzeTrace(json, 50, markTs(json, 'probe:goto-done'));
  }
  summary.push(result.longTasks.length);
  console.log(`[VIEWER-PROBE] ${JSON.stringify(result)}`);
  await browser.close();
}
console.log(
  `[VIEWER-PROBE-SUMMARY] ${JSON.stringify({ url, throttle, dpr, runs, longTasksPerRun: summary })}`
);
