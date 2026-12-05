/* global process, console, Buffer, window, document, performance, PerformanceObserver, atob, File, DataTransfer, Event, requestAnimationFrame, WebSocket, fetch, setTimeout, URL */
// Phase 1H / H2b: before/after measurements of the worker render pipeline (not a test).
//
// Works the same on any metrics build (before and after H2b): main <-> worker messages
// are counted by wrapping `Worker` in the page, and the worker heap is read through
// the DevTools protocol (JS heap and the byte length of every WebAssembly.Memory, i.e.
// MuPDF's heap), so the app needs no extra instrumentation.
//
// Scenarios (one fresh browser context per run):
//   open    open --pages N like a browser; first tile / first page complete, messages
//           by action until idle, long tasks after the change event (--throttle k)
//   scroll  open 500 pages, then scroll page 1 -> last in --scroll-frames frames; time
//           from the last scroll until the worker queue is empty (no request
//           outstanding) and the scheduler stays quiet
//   heap    open 500 pages, worker heap, then jump through the document until >= 500
//           tiles were rendered, worker heap again, and after a forced GC
//   zoom    open 100 pages, zoom to 400 % (--dpr), canvas backing store
//
// Usage: node tests/perf/h2b-probe.mjs (--dir <built dir> | --url <url>) --scenario open
//          [--pages 500] [--runs 3] [--dpr 1] [--throttle 6] [--label before]
// Output: one `[H2B-PROBE] {json}` line per run.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { chromium } from '@playwright/test';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next === undefined || next.startsWith('--') ? true : next;
}

const dir = arg('dir', null);
let url = arg('url', null);
const scenario = String(arg('scenario', 'open'));
const pages = Number(arg('pages', scenario === 'zoom' ? 100 : 500));
const runs = Number(arg('runs', 1));
const dpr = Number(arg('dpr', 1));
const throttle = Number(arg('throttle', 1));
const label = String(arg('label', ''));
const scrollFrames = Number(arg('scroll-frames', 30));
const cdpPort = Number(arg('cdp-port', 9339));

const { createSyntheticPdf } = await import('../../src/dev/synthetic-pdf.ts');
const pdf = Buffer.from(
  createSyntheticPdf({ pageCount: pages, content: true, label: `PERF-${pages}` })
);

// ---- static server for a built folder ------------------------------------------
const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};
let server = null;
if (dir) {
  server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      let file = normalize(join(dir, path === '/' ? 'index.html' : path));
      if (!file.startsWith(normalize(dir))) throw new Error('outside');
      if (!(await stat(file).catch(() => null))?.isFile()) file = join(dir, 'index.html');
      res.writeHead(200, {
        'content-type': MIME[extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      res.end(await readFile(file));
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}/`;
}
if (!url) throw new Error('--dir or --url is required');

// ---- raw DevTools protocol client (worker targets) --------------------------------
async function cdpConnect(port) {
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let id = 0;
  const waiting = new Map();
  const listeners = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) w.rej(new Error(JSON.stringify(m.error)));
      else w.res(m.result);
    } else if (m.method) {
      for (const l of listeners) l(m);
    }
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
      const i = ++id;
      waiting.set(i, { res, rej });
      ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  return { send, on: (l) => listeners.push(l), close: () => ws.close() };
}

/** Session id of the app's pdf worker, through auto-attach on the page target. */
async function attachPdfWorker(cdp) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  const pageTarget = targetInfos.find((t) => t.type === 'page' && t.url.startsWith(url));
  if (!pageTarget) throw new Error('page target not found');
  const { sessionId: pageSession } = await cdp.send('Target.attachToTarget', {
    targetId: pageTarget.targetId,
    flatten: true,
  });
  const found = new Promise((resolve) => {
    cdp.on((m) => {
      if (m.method === 'Target.attachedToTarget' && m.params.targetInfo.url.includes('pdf.worker'))
        resolve(m.params.sessionId);
    });
  });
  await cdp.send(
    'Target.setAutoAttach',
    { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
    pageSession
  );
  return Promise.race([
    found,
    new Promise((_, rej) => setTimeout(() => rej(new Error('pdf worker not found')), 5000)),
  ]);
}

async function workerHeap(cdp, session, gc = false) {
  if (gc) {
    await cdp.send('HeapProfiler.collectGarbage', {}, session);
    await new Promise((r) => setTimeout(r, 1000)); // FinalizationRegistry callbacks run after GC
    await cdp.send('HeapProfiler.collectGarbage', {}, session);
  }
  const heap = await cdp.send('Runtime.getHeapUsage', {}, session);
  const proto = await cdp.send(
    'Runtime.evaluate',
    { expression: 'WebAssembly.Memory.prototype' },
    session
  );
  const q = await cdp.send(
    'Runtime.queryObjects',
    { prototypeObjectId: proto.result.objectId },
    session
  );
  const r = await cdp.send(
    'Runtime.callFunctionOn',
    {
      objectId: q.objects.objectId,
      functionDeclaration: 'function(){ return this.map((m) => m.buffer.byteLength); }',
      returnByValue: true,
    },
    session
  );
  const wasm = r.result.value;
  return {
    jsUsedBytes: heap.usedSize,
    jsTotalBytes: heap.totalSize,
    wasmBytes: wasm.reduce((a, b) => a + b, 0),
    wasmMemories: wasm.length,
  };
}

// ---- in-page helpers ---------------------------------------------------------------
function initScript() {
  const w = window;
  w.__h2bLongTasks = [];
  new PerformanceObserver((list) => {
    for (const e of list.getEntries())
      w.__h2bLongTasks.push({ startTime: e.startTime, duration: e.duration });
  }).observe({ type: 'longtask', buffered: true });
  document.addEventListener('change', () => (w.__h2bFileChangeAt ??= performance.now()), true);
  // Count main <-> worker messages (the metrics poll itself is not counted)
  const m = (w.__h2bMsgs = {
    sent: {},
    sentTotal: 0,
    recv: 0,
    outstanding: 0,
    lastSentAt: 0,
    lastRecvAt: 0,
  });
  const Base = w.Worker;
  w.Worker = class extends Base {
    constructor(...a) {
      super(...a);
      this.addEventListener('message', (e) => {
        if (e.data?.action === 'DEBUG_METRICS') return;
        m.recv++;
        m.outstanding--;
        m.lastRecvAt = performance.now();
      });
    }
    postMessage(msg, t) {
      if (msg?.action !== 'DEBUG_METRICS') {
        m.sent[msg?.action] = (m.sent[msg?.action] ?? 0) + 1;
        m.sentTotal++;
        m.outstanding++;
        m.lastSentAt = performance.now();
      }
      return super.postMessage(msg, t);
    }
  };
}

/** Resolves when no worker request is outstanding and nothing was sent for quietMs. */
async function waitQuiet(page, timeoutMs = 180_000, quietMs = 600) {
  return page.evaluate(
    ([timeout, quiet]) =>
      new Promise((resolve) => {
        const m = window.__h2bMsgs;
        const start = performance.now();
        const tick = () => {
          const t = performance.now();
          const last = Math.max(m.lastSentAt, m.lastRecvAt);
          if (m.outstanding === 0 && t - last >= quiet)
            return resolve({ idle: true, lastActivityAt: last });
          if (t - start > timeout) return resolve({ idle: false, outstanding: m.outstanding });
          setTimeout(tick, 20);
        };
        tick();
      }),
    [timeoutMs, quietMs]
  );
}

/** White samples over the visible part of a page container (no canvas there = white). */
async function pageWhite(page, pageIndex, grid = 8) {
  return page.evaluate(
    ([idx, n]) => {
      const container = document.querySelector('[data-testid="viewer-container"]');
      const pc = document.querySelector(`[data-testid="page-container"][data-page-index="${idx}"]`);
      if (!container || !pc) return { samples: 0, white: -1 };
      const c = container.getBoundingClientRect();
      const r = pc.getBoundingClientRect();
      const left = Math.max(c.left, r.left);
      const right = Math.min(c.right, r.right);
      const top = Math.max(c.top, r.top);
      const bottom = Math.min(c.bottom, r.bottom);
      if (right <= left || bottom <= top) return { samples: 0, white: -1 };
      const canvases = Array.from(pc.querySelectorAll('canvas'));
      let samples = 0;
      let white = 0;
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          const x = left + ((right - left) * (i + 0.5)) / n;
          const y = top + ((bottom - top) * (j + 0.5)) / n;
          samples++;
          const cv = canvases.find((cv) => {
            const b = cv.getBoundingClientRect();
            return x >= b.left && x < b.right && y >= b.top && y < b.bottom;
          });
          if (!cv) {
            white++;
            continue;
          }
          const b = cv.getBoundingClientRect();
          const d = cv
            .getContext('2d')
            .getImageData(
              Math.floor(((x - b.left) * cv.width) / b.width),
              Math.floor(((y - b.top) * cv.height) / b.height),
              1,
              1
            ).data;
          if (d[0] === 255 && d[1] === 255 && d[2] === 255) white++;
        }
      }
      return { samples, white };
    },
    [pageIndex, grid]
  );
}

async function openLikeBrowser(page) {
  await page.evaluate(
    ([b64]) => {
      const bin = atob(b64);
      const data = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
      window.__h2bFile = new File([data], 'probe.pdf', { type: 'application/pdf' });
    },
    [pdf.toString('base64')]
  );
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const input = document.querySelector('[data-testid="file-input"]');
    const dt = new DataTransfer();
    dt.items.add(window.__h2bFile);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function openAndMeasure(page) {
  await openLikeBrowser(page);
  let firstTileAt = null;
  let completeAt = null;
  const start = Date.now();
  while (Date.now() - start < 120_000) {
    const s = await pageWhite(page, 0);
    const t = await page.evaluate(() => performance.now());
    if (s.samples > 0 && s.white < s.samples && firstTileAt === null) firstTileAt = t;
    if (s.samples > 0 && s.white === 0) {
      completeAt = t;
      firstTileAt ??= t;
      break;
    }
    await page.waitForTimeout(10);
  }
  const quiet = await waitQuiet(page);
  const state = await page.evaluate(() => ({
    t0: window.__h2bFileChangeAt,
    msgs: { ...window.__h2bMsgs },
    longTasks: window.__h2bLongTasks.map((t) => ({
      start: t.startTime,
      ms: Math.round(t.duration),
    })),
  }));
  const t0 = state.t0;
  return {
    firstTileMs: firstTileAt === null ? null : Math.round(firstTileAt - t0),
    firstPageCompleteMs: completeAt === null ? null : Math.round(completeAt - t0),
    idleAfterMs: quiet.idle ? Math.round(quiet.lastActivityAt - t0) : null,
    messagesSent: state.msgs.sent,
    messagesSentTotal: state.msgs.sentTotal,
    messagesReceived: state.msgs.recv,
    longTasksAfterChange: state.longTasks.filter((t) => t.start > t0).map((t) => t.ms),
    longTaskAtChange: state.longTasks
      .filter((t) => t.start <= t0 && t.start + t.ms >= t0)
      .map((t) => t.ms),
  };
}

async function workerMetrics(page, reset = false) {
  return page.evaluate((r) => window.__ALLPDF_DEBUG__.metrics(r), reset);
}

function tileStats(m) {
  const counts = Object.values(m.tileRenderCounts);
  return {
    tileRenders: m.tileRenders,
    uniqueTiles: counts.length,
    rendersPerTile: counts.length ? Math.round((m.tileRenders / counts.length) * 100) / 100 : 0,
    maxRendersOneTile: counts.length ? Math.max(...counts) : 0,
  };
}

// ---- runs -------------------------------------------------------------------------
const browser = await chromium.launch({ args: [`--remote-debugging-port=${cdpPort}`] });
try {
  for (let run = 1; run <= runs; run++) {
    const context = await browser.newContext({
      deviceScaleFactor: dpr,
      viewport: { width: 1280, height: 720 },
    });
    const page = await context.newPage();
    await page.addInitScript(initScript);
    await page.goto(url);
    await page.getByTestId('file-input').waitFor({ state: 'attached' });
    const out = { label, scenario, run, pages, dpr, throttle };

    if (scenario === 'open') {
      let session = null;
      if (throttle > 1) {
        session = await context.newCDPSession(page);
        await session.send('Emulation.setCPUThrottlingRate', { rate: throttle });
      }
      Object.assign(out, await openAndMeasure(page));
      out.tiles = tileStats(await workerMetrics(page));
      if (session) await session.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    } else if (scenario === 'scroll') {
      out.open = await openAndMeasure(page);
      await workerMetrics(page, true);
      const r = await page.evaluate(
        (frames) =>
          new Promise((resolve) => {
            const el = document.querySelector('[data-testid="viewer-container"]');
            const m = window.__h2bMsgs;
            const sentBefore = m.sentTotal;
            let i = 0;
            const step = () => {
              i++;
              el.scrollTop = ((el.scrollHeight - el.clientHeight) * i) / frames;
              if (i < frames) return requestAnimationFrame(step);
              const stopAt = performance.now();
              // Queue empty: nothing outstanding and nothing sent or answered for 500 ms
              const check = () => {
                const t = performance.now();
                const last = Math.max(m.lastSentAt, m.lastRecvAt, stopAt);
                if (m.outstanding === 0 && t - last >= 500) {
                  resolve({
                    stopAt,
                    drainMs: Math.round(last - stopAt),
                    outstandingAtStop,
                    sentDuringScrollAndDrain: m.sentTotal - sentBefore,
                  });
                } else setTimeout(check, 5);
              };
              const outstandingAtStop = m.outstanding;
              check();
            };
            requestAnimationFrame(step);
          }),
        scrollFrames
      );
      Object.assign(out, { scrollFrames, ...r });
      out.tiles = tileStats(await workerMetrics(page, true));
      out.lastPageWhite = await pageWhite(page, pages - 1);
    } else if (scenario === 'heap') {
      out.open = await openAndMeasure(page);
      const cdp = await cdpConnect(cdpPort);
      try {
        const ws = await attachPdfWorker(cdp);
        await workerMetrics(page, true);
        out.heapBefore = await workerHeap(cdp, ws);
        let rendered = 0;
        let positions = 0;
        for (let k = 1; k <= 200 && rendered < 500; k++) {
          await page.evaluate(
            (f) => {
              const el = document.querySelector('[data-testid="viewer-container"]');
              el.scrollTop = (el.scrollHeight - el.clientHeight) * f;
            },
            (k * 0.0137) % 1
          );
          positions++;
          await waitQuiet(page, 60_000, 300);
          rendered = (await workerMetrics(page)).tileRenders;
        }
        out.positions = positions;
        out.tilesRendered = rendered;
        out.heapAfter = await workerHeap(cdp, ws);
        out.heapAfterGc = await workerHeap(cdp, ws, true);
      } finally {
        cdp.close();
      }
    } else if (scenario === 'zoom') {
      out.open = await openAndMeasure(page);
      const display = page.getByTestId('zoom-display');
      for (let i = 0; i < 40 && parseInt(await display.innerText(), 10) < 400; i++) {
        await page.getByTestId('zoom-in-btn').click();
        await page.waitForTimeout(60);
      }
      out.zoomDisplay = await display.innerText();
      await waitQuiet(page);
      out.canvas = await page.evaluate(() => {
        const all = Array.from(document.querySelectorAll('canvas'));
        const pagesC = Array.from(
          document.querySelectorAll('[data-testid="page-container"] canvas')
        );
        const bytes = (cs) => cs.reduce((s, c) => s + c.width * c.height * 4, 0);
        return {
          pageCanvases: pagesC.length,
          pageMB: +(bytes(pagesC) / 2 ** 20).toFixed(1),
          allMB: +(bytes(all) / 2 ** 20).toFixed(1),
        };
      });
      out.visibleWhite = await pageWhite(page, 0, 12);
      // Worst case for whole-page canvases: the window spans two pages (page 1/2 border mid-screen)
      await page.evaluate(() => {
        const el = document.querySelector('[data-testid="viewer-container"]');
        const second = document.querySelector(
          '[data-testid="page-container"][data-page-index="1"]'
        );
        const first = document.querySelector('[data-testid="page-container"][data-page-index="0"]');
        const border =
          first.getBoundingClientRect().bottom - el.getBoundingClientRect().top + el.scrollTop;
        el.scrollTop = border - el.clientHeight / 2;
        return Boolean(second);
      });
      await waitQuiet(page);
      out.canvasAtPageBorder = await page.evaluate(() => {
        const pagesC = Array.from(
          document.querySelectorAll('[data-testid="page-container"] canvas')
        );
        const all = Array.from(document.querySelectorAll('canvas'));
        const bytes = (cs) => cs.reduce((s, c) => s + c.width * c.height * 4, 0);
        return {
          pageCanvases: pagesC.length,
          pageMB: +(bytes(pagesC) / 2 ** 20).toFixed(1),
          allMB: +(bytes(all) / 2 ** 20).toFixed(1),
        };
      });
      out.borderWhite = [await pageWhite(page, 0, 12), await pageWhite(page, 1, 12)];
    }
    console.log(`[H2B-PROBE] ${JSON.stringify(out)}`);
    await context.close();
  }
} finally {
  await browser.close();
  server?.close();
}
