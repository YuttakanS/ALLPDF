/* global process, console, Buffer, window, document, Image, URL, requestAnimationFrame */
// Phase 1H / H2b: screen images of the viewer before and after H2b (not a test).
//
//   capture: node tests/perf/h2b-pixels.mjs capture --dir <built metrics dir> --out <folder>
//            screenshots of the page area in fixed scenarios (unrotated pages: zoom 100 /
//            250 / 400 %, scrolled, page border; DPR 1 and 2; a landscape document and
//            a document whose pages carry /Rotate 90 in the file)
//   compare: node tests/perf/h2b-pixels.mjs compare --a <folder> --b <folder>
//            pixel by pixel; prints the differing pixels and the largest channel
//            difference per scenario
// Output: `[H2B-PIXELS] {json}` lines.
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { chromium } from '@playwright/test';

const mode = process.argv[2];
function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const { createSyntheticPdf } = await import('../../src/dev/synthetic-pdf.ts');

const DOCS = {
  portrait: () => createSyntheticPdf({ pageCount: 100, content: true, label: 'PIX', seed: 3 }),
  landscape: () =>
    createSyntheticPdf({
      pageCount: 6,
      content: true,
      label: 'LAND',
      seed: 4,
      width: 842,
      height: 595,
    }),
  rotate90: () =>
    createSyntheticPdf({ pageCount: 6, content: true, label: 'ROT90', seed: 5, rotate: 90 }),
};

const SCENARIOS = [];
for (const dpr of [1, 2]) {
  SCENARIOS.push(
    { name: `portrait-z100-top-dpr${dpr}`, doc: 'portrait', dpr, zoom: 100, at: 'top' },
    { name: `portrait-z100-mid-dpr${dpr}`, doc: 'portrait', dpr, zoom: 100, at: 0.37 },
    { name: `portrait-z250-top-dpr${dpr}`, doc: 'portrait', dpr, zoom: 250, at: 'top' },
    { name: `portrait-z400-top-dpr${dpr}`, doc: 'portrait', dpr, zoom: 400, at: 'top' },
    { name: `portrait-z400-border-dpr${dpr}`, doc: 'portrait', dpr, zoom: 400, at: 'border' }
  );
}
SCENARIOS.push(
  { name: 'landscape-z100-top-dpr1', doc: 'landscape', dpr: 1, zoom: 100, at: 'top' },
  { name: 'landscape-z400-top-dpr1', doc: 'landscape', dpr: 1, zoom: 400, at: 'top' },
  { name: 'rotate90-z100-top-dpr1', doc: 'rotate90', dpr: 1, zoom: 100, at: 'top' },
  { name: 'rotate90-z400-border-dpr1', doc: 'rotate90', dpr: 1, zoom: 400, at: 'border' }
);

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
async function serve(dir) {
  const server = createServer(async (req, res) => {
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
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

async function idle(page) {
  // No worker request outstanding for 600 ms (metrics build), then two frames
  const start = Date.now();
  let quiet = null;
  while (Date.now() - start < 120_000) {
    const pending = await page.evaluate(
      async () => (await window.__ALLPDF_DEBUG__.metrics()).clientPending
    );
    if (pending <= 1) {
      quiet ??= Date.now();
      if (Date.now() - quiet >= 600) break;
    } else quiet = null;
    await page.waitForTimeout(100);
  }
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  );
}

async function capture() {
  const dir = arg('dir');
  const out = arg('out');
  await mkdir(out, { recursive: true });
  const { server, url } = await serve(dir);
  const browser = await chromium.launch();
  try {
    for (const sc of SCENARIOS) {
      const context = await browser.newContext({
        deviceScaleFactor: sc.dpr,
        viewport: { width: 1280, height: 720 },
      });
      const page = await context.newPage();
      await page.goto(url);
      await page.getByTestId('file-input').setInputFiles({
        name: `${sc.doc}.pdf`,
        mimeType: 'application/pdf',
        buffer: Buffer.from(DOCS[sc.doc]()),
      });
      await page.locator('[data-testid="page-container"][data-page-index="0"]').waitFor();
      await idle(page);
      const display = page.getByTestId('zoom-display');
      for (let i = 0; i < 40 && parseInt(await display.innerText(), 10) < sc.zoom; i++) {
        await page.getByTestId('zoom-in-btn').click();
        await page.waitForTimeout(40);
      }
      await idle(page);
      await page.evaluate((at) => {
        const el = document.querySelector('[data-testid="viewer-container"]');
        if (at === 'top') el.scrollTop = 0;
        else if (at === 'border') {
          const first = document.querySelector(
            '[data-testid="page-container"][data-page-index="0"]'
          );
          el.scrollTop =
            first.getBoundingClientRect().bottom -
            el.getBoundingClientRect().top +
            el.scrollTop -
            el.clientHeight / 2;
        } else el.scrollTop = (el.scrollHeight - el.clientHeight) * at;
      }, sc.at);
      await idle(page);
      const png = await page.getByTestId('viewer-container').screenshot({ animations: 'disabled' });
      await writeFile(join(out, `${sc.name}.png`), png);
      console.log(
        `[H2B-PIXELS] ${JSON.stringify({ captured: sc.name, zoom: await display.innerText(), bytes: png.length })}`
      );
      await context.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
}

async function compare() {
  const a = arg('a');
  const b = arg('b');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent('<html><body></body></html>');
  try {
    for (const file of (await readdir(a)).filter((f) => f.endsWith('.png'))) {
      const pa = (await readFile(join(a, file))).toString('base64');
      const pb = await readFile(join(b, file))
        .then((x) => x.toString('base64'))
        .catch(() => null);
      if (!pb) {
        console.log(`[H2B-PIXELS] ${JSON.stringify({ file, missingIn: b })}`);
        continue;
      }
      const r = await page.evaluate(
        async ([x, y]) => {
          const load = (s) =>
            new Promise((res, rej) => {
              const img = new Image();
              img.onload = () => res(img);
              img.onerror = rej;
              img.src = `data:image/png;base64,${s}`;
            });
          const [ia, ib] = await Promise.all([load(x), load(y)]);
          if (ia.width !== ib.width || ia.height !== ib.height)
            return { sizeA: [ia.width, ia.height], sizeB: [ib.width, ib.height] };
          const data = (img) => {
            const c = document.createElement('canvas');
            c.width = img.width;
            c.height = img.height;
            const ctx = c.getContext('2d');
            ctx.drawImage(img, 0, 0);
            return ctx.getImageData(0, 0, c.width, c.height).data;
          };
          const da = data(ia);
          const db = data(ib);
          let differing = 0;
          let maxDiff = 0;
          for (let i = 0; i < da.length; i += 4) {
            const d = Math.max(
              Math.abs(da[i] - db[i]),
              Math.abs(da[i + 1] - db[i + 1]),
              Math.abs(da[i + 2] - db[i + 2])
            );
            if (d > 0) differing++;
            if (d > maxDiff) maxDiff = d;
          }
          return { width: ia.width, height: ia.height, pixels: da.length / 4, differing, maxDiff };
        },
        [pa, pb]
      );
      console.log(`[H2B-PIXELS] ${JSON.stringify({ file, ...r })}`);
    }
  } finally {
    await browser.close();
  }
}

if (mode === 'capture') await capture();
else if (mode === 'compare') await compare();
else throw new Error('usage: h2b-pixels.mjs capture|compare ...');
