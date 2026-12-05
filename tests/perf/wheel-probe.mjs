/* global process, console, Buffer, window, performance, PerformanceObserver, document */
// Phase 1H / H2b.1: long tasks while wheel-scrolling a zoomed page (Reviewer S4; not a
// test). Opens a 6-page content file, zooms to --zoom %, then turns the mouse wheel
// --wheels times down and the same number of times up (100 px per turn, one turn per
// frame-ish, --gap ms apart) and reports the long tasks (Long Tasks API) per direction.
// With --trace each long task is broken down (tests/perf/trace-analysis.mjs).
//
// Usage (a metrics build served at --url):
//   node tests/perf/wheel-probe.mjs --url http://127.0.0.1:4194/ [--dpr 2] [--zoom 400]
//     [--runs 3] [--wheels 60] [--gap 16] [--throttle 1] [--size letter|a4] [--trace]
//     [--rotate 4]   H3: instead of the wheel, turn the page --rotate times (clockwise
//                    button, waiting for the tiles each time) and report the long tasks
// Output: one `[WHEEL-PROBE] {json}` line per run and a summary line.
import { chromium, devices } from '@playwright/test';
import { TRACE_CATEGORIES, analyzeTrace } from './trace-analysis.mjs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next === undefined || next.startsWith('--') ? true : next;
}

const url = String(arg('url', 'http://127.0.0.1:4194/'));
const dpr = Number(arg('dpr', 2));
const zoom = Number(arg('zoom', 400));
const runs = Number(arg('runs', 3));
const wheels = Number(arg('wheels', 60));
const gap = Number(arg('gap', 16));
const throttle = Number(arg('throttle', 1));
const size = String(arg('size', 'letter'));
const trace = arg('trace', false) === true;
const rotate = Number(arg('rotate', 0));
const SIZES = { letter: { width: 612, height: 792 }, a4: { width: 595, height: 842 } };

const { createSyntheticPdf } = await import('../../src/dev/synthetic-pdf.ts');
const pdf = Buffer.from(
  createSyntheticPdf({ pageCount: 6, content: true, seed: 5, ...SIZES[size] })
);

async function waitIdle(page, timeoutMs = 60_000, quietMs = 500) {
  const start = Date.now();
  let quietSince = null;
  while (Date.now() - start < timeoutMs) {
    const m = await page.evaluate(() => window.__ALLPDF_DEBUG__.metrics());
    if (m.clientPending === 0 && m.workerInFlight === 0) {
      quietSince ??= Date.now();
      if (Date.now() - quietSince >= quietMs) return true;
    } else quietSince = null;
    await page.waitForTimeout(50);
  }
  return false;
}

const summary = [];
for (let run = 1; run <= runs; run++) {
  const browser = await chromium.launch();
  const context = await browser.newContext({
    ...devices['Desktop Chrome'],
    deviceScaleFactor: dpr,
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.__wheelLongTasks = [];
    new PerformanceObserver((list) => {
      for (const e of list.getEntries())
        window.__wheelLongTasks.push({ startTime: e.startTime, duration: e.duration });
    }).observe({ type: 'longtask', buffered: true });
  });
  await page.goto(url);
  await page
    .getByTestId('file-input')
    .setInputFiles({ name: 'w.pdf', mimeType: 'application/pdf', buffer: pdf });
  await page.getByTestId('page-count').filter({ hasText: '/ 6' }).waitFor();
  await waitIdle(page);
  const display = page.getByTestId('zoom-display');
  for (let i = 0; i < 40 && parseInt(await display.innerText(), 10) < zoom; i++) {
    await page.getByTestId('zoom-in-btn').click();
    await page.waitForTimeout(60);
  }
  await waitIdle(page);
  if (throttle > 1)
    await (
      await context.newCDPSession(page)
    ).send('Emulation.setCPUThrottlingRate', { rate: throttle });
  const box = await page.getByTestId('viewer-container').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  if (trace) await browser.startTracing(page, { categories: TRACE_CATEGORIES });

  if (rotate > 0) {
    const from = await page.evaluate(() => performance.now());
    for (let i = 0; i < rotate; i++) {
      await page.getByTestId('rotate-cw-btn').click();
      await waitIdle(page, 60_000, 300);
    }
    const tasks = (await page.evaluate(() => window.__wheelLongTasks))
      .filter((t) => t.duration > 50 && t.startTime >= from)
      .map((t) => Math.round(t.duration));
    const result = {
      run,
      dpr,
      zoom: parseInt(await display.innerText(), 10),
      size,
      throttle,
      rotate,
      longTasks: tasks,
    };
    if (trace)
      result.trace = analyzeTrace(JSON.parse((await browser.stopTracing()).toString('utf8')), 50);
    console.log(`[ROTATE-PROBE] ${JSON.stringify(result)}`);
    await browser.close();
    continue;
  }

  const marks = {};
  for (const dir of ['down', 'up']) {
    marks[dir] = await page.evaluate(() => performance.now());
    for (let i = 0; i < wheels; i++) {
      await page.mouse.wheel(0, dir === 'down' ? 100 : -100);
      await page.waitForTimeout(gap);
    }
    await page.waitForTimeout(300);
  }
  marks.end = await page.evaluate(() => performance.now());
  const all = await page.evaluate(() => window.__wheelLongTasks);
  const canvases = await page.evaluate(
    () => document.querySelectorAll('[data-testid="page-container"] canvas').length
  );
  const inDir = (from, to) =>
    all
      .filter((t) => t.duration > 50 && t.startTime >= from && t.startTime < to)
      .map((t) => Math.round(t.duration));
  const result = {
    run,
    dpr,
    zoom: parseInt(await display.innerText(), 10),
    size,
    throttle,
    down: inDir(marks.down, marks.up),
    up: inDir(marks.up, marks.end),
    pageCanvases: canvases,
  };
  if (trace) {
    const json = JSON.parse((await browser.stopTracing()).toString('utf8'));
    result.trace = analyzeTrace(json, 50);
  }
  summary.push([result.down.length, result.up.length]);
  console.log(`[WHEEL-PROBE] ${JSON.stringify(result)}`);
  await browser.close();
}
console.log(
  `[WHEEL-PROBE-SUMMARY] ${JSON.stringify({ url, dpr, zoom, size, throttle, runs, longTasksDownUp: summary })}`
);
