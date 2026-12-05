/* global process, console, Buffer, window, document, performance, PerformanceObserver, atob, File, DataTransfer, Event */
// Phase 1H / H2a: measurement probe for the render pipeline (not a test).
//
// Opens a synthetic content PDF in a metrics build and reports, per run:
// - tile counters of the metrics build (`window.__ALLPDF_DEBUG__.renders()`, names
//   `tile.*`) and the worker tile statistics, for the open, scroll and zoom phases
// - every long task (> 50 ms) after the file <input> change, and with --trace a
//   Chrome trace of the open: what each long task spent its time on (trace events,
//   self time) and which JavaScript functions ran in it (CPU profile samples)
//
// Usage (a metrics build must be served at --url; build it with
// `vite build --mode metrics --minify false` to get readable function names):
//   node tests/perf/h2a-probe.mjs --url http://127.0.0.1:4175/ --pages 500 --runs 3 [--dpr 2] [--trace]
//     [--phases open,scroll,zoom] [--deliver prebuilt|input] [--task-ms 50] [--throttle 6]
// Output: one `[H2A-PROBE] {json}` line per run.
import { chromium, devices } from '@playwright/test';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next === undefined || next.startsWith('--') ? true : next;
}

const url = arg('url', 'http://127.0.0.1:4175/');
const pages = Number(arg('pages', 100));
const runs = Number(arg('runs', 1));
const dpr = Number(arg('dpr', 1));
const trace = arg('trace', false) === true;
const phases = String(arg('phases', 'open')).split(',');
// `input`: Playwright setInputFiles (decodes the file inside the page, in the same
// task as the change event). `prebuilt`: the File is built in the page beforehand and
// handed to the file input like a browser does after the user picked a file.
const deliver = String(arg('deliver', 'prebuilt'));
// Trace: break down main-thread tasks longer than this (ms)
const taskMs = Number(arg('task-ms', 50));
// CPU slowdown of the page (DevTools CPU throttling; H2b: long task at 6x)
const throttle = Number(arg('throttle', 1));

const { createSyntheticPdf } = await import('../helpers/synthetic-pdf.ts');
const pdf = Buffer.from(createSyntheticPdf({ pageCount: pages, content: true, label: `PERF-${pages}` }));

const TRACE_CATEGORIES = [
  'toplevel',
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'v8.execute',
  'blink.user_timing',
  'disabled-by-default-v8.cpu_profiler',
];

async function waitIdle(page, timeoutMs = 120_000, quietMs = 600) {
  const start = Date.now();
  let quietSince = null;
  while (Date.now() - start < timeoutMs) {
    const pending = await page.evaluate(async () => (await window.__ALLPDF_DEBUG__.metrics()).clientPending);
    if (pending <= 1) {
      quietSince ??= Date.now();
      if (Date.now() - quietSince >= quietMs) return true;
    } else {
      quietSince = null;
    }
    await page.waitForTimeout(150);
  }
  return false;
}

function tileStats(m) {
  const counts = Object.values(m.tileRenderCounts);
  return {
    tileRenders: m.tileRenders,
    uniqueTiles: counts.length,
    rendersPerTile: counts.length ? Math.round((m.tileRenders / counts.length) * 100) / 100 : 0,
    maxRendersOneTile: counts.length ? Math.max(...counts) : 0,
    queuePeak: m.clientPendingPeak,
  };
}

async function collect(page) {
  const renders = await page.evaluate(() => window.__ALLPDF_DEBUG__.renders(true));
  const metrics = await page.evaluate(() => window.__ALLPDF_DEBUG__.metrics(true));
  const tile = Object.fromEntries(Object.entries(renders).filter(([k]) => k.startsWith('tile') || k.startsWith('sched')));
  const components = Object.fromEntries(Object.entries(renders).filter(([k]) => !k.startsWith('tile') && !k.startsWith('sched')));
  // H2a scheduler counters and tiles still missing on mounted pages (after H2a only)
  const sched = await page.evaluate(() => window.__ALLPDF_DEBUG__.tiles?.(true) ?? null);
  const scheduler = sched
    ? { ...sched.scheduler, missingTiles: sched.pages.reduce((n, p) => n + p.missing.length, 0) }
    : null;
  return { tiles: tileStats(metrics), counters: tile, components, scheduler };
}

/** Self time per trace event name and per JS function inside each long task of the main thread. */
function analyzeTrace(json) {
  const events = json.traceEvents ?? json;
  const threadNames = new Map();
  for (const e of events) {
    if (e.ph === 'M' && e.name === 'thread_name') threadNames.set(`${e.pid}:${e.tid}`, e.args.name);
  }
  // The renderer main thread with the most events is the page's
  const perThread = new Map();
  for (const e of events) {
    const k = `${e.pid}:${e.tid}`;
    if (threadNames.get(k) === 'CrRendererMain') perThread.set(k, (perThread.get(k) ?? 0) + 1);
  }
  const main = [...perThread.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const onMain = events.filter((e) => `${e.pid}:${e.tid}` === main);
  const complete = onMain.filter((e) => e.ph === 'X' && typeof e.dur === 'number').sort((a, b) => a.ts - b.ts || b.dur - a.dur);
  const longTasks = complete.filter((e) => e.name === 'RunTask' && e.dur > taskMs * 1000);

  // CPU profile samples of the main thread
  const samples = [];
  const nodes = new Map();
  const profileIds = new Set(onMain.filter((e) => e.name === 'Profile').map((e) => e.id));
  let time = null;
  for (const e of events) {
    if (e.name === 'Profile' && profileIds.has(e.id)) time = e.args.data.startTime;
    if (e.name !== 'ProfileChunk' || !profileIds.has(e.id)) continue;
    const cpu = e.args.data.cpuProfile ?? {};
    for (const n of cpu.nodes ?? []) nodes.set(n.id, n);
    const deltas = e.args.data.timeDeltas ?? [];
    (cpu.samples ?? []).forEach((id, i) => {
      time += deltas[i] ?? 0;
      samples.push({ ts: time, id });
    });
  }
  samples.sort((a, b) => a.ts - b.ts);
  const frameName = (n) => {
    const cf = n.callFrame;
    const file = (cf.url ?? '').split('/').pop() || '(native)';
    return `${cf.functionName || '(anonymous)'} ${file}:${cf.lineNumber + 1}`;
  };

  const longest = complete
    .filter((e) => e.name === 'RunTask')
    .map((e) => Math.round(e.dur / 100) / 10)
    .sort((a, b) => b - a)
    .slice(0, 5);
  const tasks = longTasks.map((task) => {
    const end = task.ts + task.dur;
    // Self time per event name (nested complete events inside the task)
    const inside = complete.filter((e) => e !== task && e.ts >= task.ts && e.ts + e.dur <= end);
    const self = new Map();
    const stack = [];
    for (const e of inside) {
      while (stack.length && stack[stack.length - 1].ts + stack[stack.length - 1].dur <= e.ts) stack.pop();
      const parent = stack[stack.length - 1];
      if (parent) self.set(parent, (self.get(parent) ?? parent.dur) - e.dur);
      if (!self.has(e)) self.set(e, e.dur);
      stack.push(e);
    }
    const byName = new Map();
    for (const [e, us] of self) {
      const label = e.name === 'FunctionCall' || e.name === 'EventDispatch' || e.name === 'TimerFire'
        ? `${e.name}(${e.args?.data?.type ?? e.args?.data?.functionName ?? ''})`
        : e.name;
      byName.set(label, (byName.get(label) ?? 0) + us);
    }
    // JS: self and inclusive sample time per function
    const inTask = samples.filter((s) => s.ts >= task.ts && s.ts <= end);
    const selfFn = new Map();
    const inclFn = new Map();
    for (let i = 0; i < inTask.length; i++) {
      const s = inTask[i];
      const dt = (inTask[i + 1]?.ts ?? Math.min(end, s.ts + 100)) - s.ts;
      const node = nodes.get(s.id);
      if (!node) continue;
      const name = frameName(node);
      selfFn.set(name, (selfFn.get(name) ?? 0) + dt);
      const seen = new Set();
      for (let n = node; n; n = n.parent ? nodes.get(n.parent) : undefined) {
        const fname = frameName(n);
        if (seen.has(fname)) continue;
        seen.add(fname);
        inclFn.set(fname, (inclFn.get(fname) ?? 0) + dt);
      }
    }
    const top = (m, k) =>
      [...m.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, k)
        .map(([name, us]) => [name, Math.round(us / 100) / 10]);
    const hasChange = inside.some((e) => e.name === 'EventDispatch' && e.args?.data?.type === 'change');
    return {
      ms: Math.round(task.dur / 100) / 10,
      containsInputChange: hasChange,
      events: top(byName, 12),
      jsSelf: top(selfFn, 15),
      jsInclusive: top(inclFn, 30).filter(([name]) => !name.startsWith('(root)') && !name.startsWith('(program)')),
    };
  });
  return { longestTasksMs: longest, longTasks: tasks };
}

for (let run = 1; run <= runs; run++) {
  const browser = await chromium.launch();
  const context = await browser.newContext({ ...devices['Desktop Chrome'], deviceScaleFactor: dpr });
  const page = await context.newPage();
  if (throttle > 1) await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: throttle });
  await page.addInitScript(() => {
    window.__probeLongTasks = [];
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__probeLongTasks.push({ startTime: e.startTime, duration: e.duration });
    }).observe({ type: 'longtask', buffered: true });
    window.__probeFrames = [];
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        window.__probeFrames.push({
          startTime: e.startTime,
          duration: e.duration,
          blocking: e.blockingDuration,
          styleAndLayout: e.startTime + e.duration - e.styleAndLayoutStart,
          render: e.startTime + e.duration - e.renderStart,
          scripts: e.scripts.map((s) => `${s.invoker} ${Math.round(s.duration)}`),
        });
      }
    }).observe({ type: 'long-animation-frame', buffered: true });
    document.addEventListener(
      'change',
      () => {
        window.__probeChangeAt ??= performance.now();
      },
      { capture: true }
    );
  });
  await page.goto(url);
  await page.getByTestId('file-input').waitFor({ state: 'attached' });
  await page.evaluate(() => window.__ALLPDF_DEBUG__.renders(true));

  const result = { run, pages, dpr, deliver, throttle };
  if (deliver === 'prebuilt') {
    await page.evaluate((b64) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      window.__probeFile = new File([bytes], 'probe.pdf', { type: 'application/pdf' });
    }, pdf.toString('base64'));
    await page.waitForTimeout(500);
  }
  if (trace) await browser.startTracing(page, { categories: TRACE_CATEGORIES });
  if (deliver === 'prebuilt') {
    await page.evaluate(() => {
      const input = document.querySelector('[data-testid="file-input"]');
      const dt = new DataTransfer();
      dt.items.add(window.__probeFile);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  } else {
    await page.getByTestId('file-input').setInputFiles({ name: `probe-${pages}.pdf`, mimeType: 'application/pdf', buffer: pdf });
  }
  await page.locator('[data-testid="page-container"][data-page-index="0"]').waitFor({ timeout: 60_000 });
  const openIdle = await waitIdle(page);
  const changeAt = await page.evaluate(() => window.__probeChangeAt ?? null);
  const longTasks = await page.evaluate(() => window.__probeLongTasks);
  const frames = await page.evaluate(() => window.__probeFrames);
  result.open = {
    idle: openIdle,
    longTasksAfterChange: longTasks
      .filter((t) => changeAt !== null && t.startTime > changeAt)
      .map((t) => Math.round(t.duration)),
    longTaskWithChange: longTasks
      .filter((t) => changeAt !== null && t.startTime <= changeAt && t.startTime + t.duration >= changeAt)
      .map((t) => Math.round(t.duration)),
    longFramesAfterChange: frames
      .filter((f) => changeAt !== null && f.startTime + f.duration > changeAt && f.duration > 50)
      .map((f) => ({
        ms: Math.round(f.duration),
        blocking: Math.round(f.blocking),
        styleAndLayout: Math.round(f.styleAndLayout),
        render: Math.round(f.render),
        scripts: f.scripts,
      })),
    ...(await collect(page)),
  };
  if (trace) {
    const buf = await browser.stopTracing();
    result.open.trace = analyzeTrace(JSON.parse(buf.toString('utf8')));
  }

  const container = page.getByTestId('viewer-container');
  const pageNow = () => page.evaluate(() => performance.now());
  const longTasksSince = (from) =>
    page.evaluate((f) => window.__probeLongTasks.filter((t) => t.startTime + t.duration >= f).map((t) => Math.round(t.duration)), from);
  if (phases.includes('scroll')) {
    const from = await pageNow();
    for (let i = 1; i <= 20; i++) {
      await container.evaluate((el, f) => {
        el.scrollTop = (el.scrollHeight - el.clientHeight) * f;
      }, i / 20);
      await page.waitForTimeout(100);
    }
    const t = Date.now();
    result.scroll = { idle: await waitIdle(page), drainMs: Date.now() - t, longTasks: await longTasksSince(from), ...(await collect(page)) };
    await container.evaluate((el) => (el.scrollTop = 0));
    await waitIdle(page);
    await collect(page);
  }
  if (phases.includes('zoom')) {
    const from = await pageNow();
    const display = page.getByTestId('zoom-display');
    for (let i = 0; i < 40 && parseInt(await display.innerText(), 10) < 400; i++) {
      await page.getByTestId('zoom-in-btn').click();
      await page.waitForTimeout(60);
    }
    const t = Date.now();
    result.zoom = {
      idle: await waitIdle(page, 240_000),
      drainMs: Date.now() - t,
      longTasks: await longTasksSince(from),
      ...(await collect(page)),
    };
  }
  console.log(`[H2A-PROBE] ${JSON.stringify(result)}`);
  await browser.close();
}
