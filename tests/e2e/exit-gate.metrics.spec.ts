import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import {
  canvasBytes,
  fileChangeAt,
  getMetrics,
  getTileDebug,
  installLongTaskObserver,
  longTasksBetween,
  now,
  tileStats,
  waitForWorkerIdle,
  zoomTo,
  type TileStats,
} from '../helpers/perf-probe';
import { openViaInput } from '../helpers/tile-checks';

/**
 * Phase 1H exit gate: the shared performance targets of PLAN section 2, measured on
 * files of the test corpus that have content (Thai text in an embedded font, 2,000
 * pages, mixed page sizes), not on generated blank pages.
 *
 * | first page of a 100-page file | within 2 s                       |
 * | long task while scrolling and zooming | none over 50 ms          |
 * | renders per visible tile      | at most 1.1                      |
 * | canvas backing store          | at most 256 MB at every zoom     |
 */
/**
 * Time (page clock) at which every tile the first page wants is on screen. The corpus
 * pages are white paper with text, so "no white sample left" (waitForPageDrawn) cannot
 * tell a drawn page from an empty one; the viewer's own list of missing tiles can.
 */
async function firstPageComplete(page: Page, timeoutMs: number): Promise<number | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const at = await page.evaluate(() => performance.now());
    const first = (await getTileDebug(page)).pages.find((p) => p.pageIndex === 0);
    if (first && first.wanted > 0 && first.missing.length === 0) return at;
    await page.waitForTimeout(10);
  }
  return null;
}

const CORPUS = join(process.cwd(), 'test-corpus/public');
const MB = 1024 * 1024;

for (const file of ['thai-100-pages.pdf', 'pages-2000.pdf', 'mixed-sizes.pdf']) {
  test(`exit gate: ${file} opens within 2 s, scrolls and zooms without a long task, renders each tile once`, async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await installLongTaskObserver(page);
    await page.goto('/');
    const bytes = readFileSync(join(CORPUS, file));
    await openViaInput(
      page,
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      file
    );
    const completeAt = await firstPageComplete(page, 30_000);
    const changedAt = await fileChangeAt(page);
    expect(completeAt).not.toBeNull();
    expect(changedAt).not.toBeNull();
    const firstPageMs = completeAt! - changedAt!;
    expect((await waitForWorkerIdle(page, 120_000)).idle).toBe(true);

    const phases: Record<string, TileStats> = {};
    phases.open = tileStats(await getMetrics(page, true));

    const from = await now(page);
    const container = page.getByTestId('viewer-container');
    for (let i = 1; i <= 10; i++) {
      await container.evaluate((el, f) => {
        el.scrollTop = (el.scrollHeight - el.clientHeight) * f;
      }, i / 20);
      await page.waitForTimeout(80);
    }
    expect((await waitForWorkerIdle(page, 120_000)).idle).toBe(true);
    phases.scroll = tileStats(await getMetrics(page, true));

    await zoomTo(page, 250);
    await expect(page.getByTestId('zoom-display')).toHaveText('250%');
    expect((await waitForWorkerIdle(page, 120_000)).idle).toBe(true);
    phases.zoom = tileStats(await getMetrics(page, true));
    const canvasAt250 = await canvasBytes(page);

    // To the largest zoom the toolbar gives
    await zoomTo(page, 10_000);
    expect((await waitForWorkerIdle(page, 120_000)).idle).toBe(true);
    const maxZoom = (await page.getByTestId('zoom-display').innerText()).trim();
    const canvasAtMax = await canvasBytes(page);
    const to = await now(page);
    const longTasks = await longTasksBetween(page, from, to);

    const result = {
      file,
      firstPageMs: Math.round(firstPageMs),
      longTasks: longTasks.map((t) => Math.round(t.duration)),
      phases,
      canvasMbAt250: Math.round(canvasAt250.allBytes / MB),
      maxZoom,
      canvasMbAtMax: Math.round(canvasAtMax.allBytes / MB),
    };
    console.log(`[EXIT-GATE] ${JSON.stringify(result)}`);
    test.info().annotations.push({ type: 'exit-gate', description: JSON.stringify(result) });

    expect(firstPageMs, 'first page').toBeLessThan(2000);
    expect(result.longTasks, 'long tasks while scrolling and zooming').toEqual([]);
    for (const [phase, stats] of Object.entries(phases)) {
      expect(stats.uniqueTiles, phase).toBeGreaterThan(0);
      expect(stats.rendersPerTile, phase).toBeLessThanOrEqual(1.1);
    }
    expect(canvasAt250.allBytes).toBeLessThanOrEqual(256 * MB);
    expect(canvasAtMax.allBytes).toBeLessThanOrEqual(256 * MB);
  });
}
