/* global process, console, Buffer, fetch, WebSocket, setTimeout, URL */
// Phase 1H / H3: worker heap over open/close rounds (not a test).
//
// Opens the same synthetic file `--rounds` times in one tab. Opening a file ends the
// session before it, which closes its documents in the worker (DOC_CLOSE). After each
// open the worker's heap is read through the DevTools protocol: the byte length of
// every WebAssembly.Memory (MuPDF's heap; it only ever grows, so its size is the high
// water mark) and the JS heap. With documents freed at close the heap stays at the
// size one open file needs; without, it grows with every round until GC finalizers run.
//
// Usage: node tests/perf/h3-close-probe.mjs --dir dist [--pages 2000] [--rounds 10]
//          [--runs 3] [--label after] [--cdp-port 9341]
// Output: one `[H3-CLOSE-PROBE] {json}` line per run (MB after each round).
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
const dir = String(arg('dir', 'dist'));
const pages = Number(arg('pages', 2000));
const rounds = Number(arg('rounds', 10));
const runs = Number(arg('runs', 3));
const label = String(arg('label', ''));
const cdpPort = Number(arg('cdp-port', 9341));

const { createSyntheticPdf } = await import('../../src/dev/synthetic-pdf.ts');
// A4 portrait
const pdf = Buffer.from(
  createSyntheticPdf({
    pageCount: pages,
    content: true,
    width: 595,
    height: 842,
    label: `H3-${pages}`,
  })
);

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.wasm': 'application/wasm',
  '.css': 'text/css',
};
const server = createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let file = normalize(join(dir, path === '/' ? 'index.html' : path));
    if (!file.startsWith(normalize(dir))) throw new Error('outside');
    if (!(await stat(file).catch(() => null))?.isFile()) file = join(dir, 'index.html');
    res.writeHead(200, {
      'content-type': MIME[extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
    });
    res.end(await readFile(file));
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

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

async function attachPdfWorker(cdp) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  const pageTarget = targetInfos.find((t) => t.type === 'page' && t.url.startsWith(url));
  if (!pageTarget) throw new Error('page target not found');
  const { sessionId } = await cdp.send('Target.attachToTarget', {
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
    sessionId
  );
  return Promise.race([
    found,
    new Promise((_, rej) => setTimeout(() => rej(new Error('pdf worker not found')), 5000)),
  ]);
}

async function workerHeap(cdp, session) {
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
  return { js: heap.usedSize, wasm: r.result.value.reduce((a, b) => a + b, 0) };
}

const mb = (n) => Math.round((n / 1048576) * 10) / 10;
const browser = await chromium.launch({ args: [`--remote-debugging-port=${cdpPort}`] });
try {
  for (let run = 1; run <= runs; run++) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    await page.goto(url);
    await page.getByTestId('file-input').waitFor({ state: 'attached' });
    const cdp = await cdpConnect(cdpPort);
    let ws = null;
    const wasmMb = [];
    const jsMb = [];
    for (let round = 1; round <= rounds; round++) {
      await page
        .getByTestId('file-input')
        .setInputFiles({ name: `r${round}.pdf`, mimeType: 'application/pdf', buffer: pdf });
      await page
        .getByTestId('page-count')
        .filter({ hasText: `/ ${pages}` })
        .waitFor({ timeout: 60_000 });
      // First tiles and thumbnails of the new file, and the close of the old one
      await page.waitForTimeout(1200);
      ws ??= await attachPdfWorker(cdp);
      const h = await workerHeap(cdp, ws);
      wasmMb.push(mb(h.wasm));
      jsMb.push(mb(h.js));
    }
    console.log(
      `[H3-CLOSE-PROBE] ${JSON.stringify({ label, run, pages, fileMb: mb(pdf.length), rounds, wasmMb, jsMb })}`
    );
    cdp.close();
    await context.close();
  }
} finally {
  await browser.close();
  server.close();
}
