/* global process, console, Buffer, window, performance */
// Phase 1H / H2b.1: renders per tile on open by page size (not a test).
//
// Opens a synthetic content file of each size, waits until the worker queue is empty,
// and counts renders per tile actually needed: the worker's metric key without the
// tile pixel size (builds before H2b.1 had the size in the key, which counted an edge
// tile rendered at two sizes as two tiles). Also reports the time from the file input
// until every tile of page 1 in the viewport window is drawn.
//
// Usage (a metrics build served at --url):
//   node tests/perf/page-size-probe.mjs --url http://127.0.0.1:4194/ [--sizes letter,a4,a4l,a5]
//     [--pages 100,500] [--dprs 1,2] [--runs 3] [--label after]
// Output: one `[PAGE-SIZE-PROBE] {json}` line per size, page count and DPR (median of runs).
import { chromium, devices } from '@playwright/test';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next === undefined || next.startsWith('--') ? true : next;
}

const SIZES = {
  letter: { width: 612, height: 792 },
  a4: { width: 595, height: 842 },
  a4l: { width: 842, height: 595 },
  a5: { width: 420, height: 595 },
};
const url = String(arg('url', 'http://127.0.0.1:4194/'));
const sizes = String(arg('sizes', 'letter,a4,a4l,a5')).split(',');
const pageCounts = String(arg('pages', '100,500')).split(',').map(Number);
const dprs = String(arg('dprs', '1,2')).split(',').map(Number);
const runs = Number(arg('runs', 3));
const label = String(arg('label', ''));

const { createSyntheticPdf } = await import('../../src/dev/synthetic-pdf.ts');
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function waitIdle(page, timeoutMs = 120_000, quietMs = 600) {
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

const browser = await chromium.launch();
for (const sizeName of sizes) {
  for (const pages of pageCounts) {
    const pdf = Buffer.from(
      createSyntheticPdf({ pageCount: pages, content: true, seed: 7, ...SIZES[sizeName] })
    );
    for (const dpr of dprs) {
      const results = [];
      for (let run = 0; run < runs; run++) {
        const context = await browser.newContext({
          ...devices['Desktop Chrome'],
          deviceScaleFactor: dpr,
        });
        const page = await context.newPage();
        await page.goto(url);
        await page.getByTestId('file-input').waitFor({ state: 'attached' });
        const t0 = await page.evaluate(() => performance.now());
        await page
          .getByTestId('file-input')
          .setInputFiles({ name: 'p.pdf', mimeType: 'application/pdf', buffer: pdf });
        // First page complete: page 0 mounted with every wanted tile drawn
        let firstPageMs = null;
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          const done = await page.evaluate(() => {
            const t = window.__ALLPDF_DEBUG__.tiles();
            const p0 = t.pages.find((p) => p.pageIndex === 0);
            return p0 && p0.wanted > 0 && p0.missing.length === 0 ? performance.now() : null;
          });
          if (done !== null) {
            firstPageMs = Math.round(done - t0);
            break;
          }
          await page.waitForTimeout(10);
        }
        const idle = await waitIdle(page);
        const m = await page.evaluate(() => window.__ALLPDF_DEBUG__.metrics());
        const perTile = new Map();
        for (const [key, n] of Object.entries(m.tileRenderCounts)) {
          const tile = key.replace(/\|\d+x\d+$/, '');
          perTile.set(tile, (perTile.get(tile) ?? 0) + n);
        }
        const renders = [...perTile.values()].reduce((a, b) => a + b, 0);
        results.push({
          idle,
          renders,
          tiles: perTile.size,
          perTile: perTile.size === 0 ? 0 : renders / perTile.size,
          max: Math.max(0, ...perTile.values()),
          firstPageMs,
        });
        await context.close();
      }
      console.log(
        `[PAGE-SIZE-PROBE] ${JSON.stringify({
          label,
          size: sizeName,
          pages,
          dpr,
          runs,
          renders: median(results.map((r) => r.renders)),
          tiles: median(results.map((r) => r.tiles)),
          rendersPerTile: Math.round(median(results.map((r) => r.perTile)) * 100) / 100,
          maxOneTile: Math.max(...results.map((r) => r.max)),
          firstPageMs: median(results.map((r) => r.firstPageMs ?? Infinity)),
          allIdle: results.every((r) => r.idle),
        })}`
      );
    }
  }
}
await browser.close();
