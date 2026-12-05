import { test, expect, type Page } from '@playwright/test';
import { createSyntheticPdf } from './synthetic-pdf';
import {
  getMetrics,
  getTileDebug,
  tileStats,
  visiblePageIndices,
  waitForPageDrawn,
  waitForWorkerIdle,
  whiteSamplesInVisiblePart,
  zoomTo,
  type TileStats,
} from './perf-probe';

/**
 * Tile checks shared by the metrics specs (moved out of h0-bugs.metrics.spec.ts in
 * Phase 1H / H2b.1). Need the metrics build (`window.__ALLPDF_DEBUG__`).
 */

export async function openViaInput(page: Page, buffer: ArrayBuffer, name: string): Promise<void> {
  await page.getByTestId('file-input').setInputFiles({
    name,
    mimeType: 'application/pdf',
    buffer: Buffer.from(buffer),
  });
}

/**
 * H5: opens a file of `pageCount` blank Letter pages through the file input, as a user
 * does. It replaces `page.goto('/?synthetic=N')`, which exists in the dev server only
 * since H5; the file is the one `?synthetic=N` made (same generator, same options).
 */
export async function openBlankPdf(
  page: Page,
  pageCount: number,
  name = 'synthetic.pdf'
): Promise<void> {
  await page.goto('/');
  await openViaInput(page, createSyntheticPdf({ pageCount, width: 612, height: 792 }), name);
}

/** H2a: every tile in each mounted page's viewport window is drawn at `zoom`, and no visible part is white. */
export async function expectSharpAt(page: Page, zoom: number) {
  const debug = await getTileDebug(page);
  expect(debug.pages.length).toBeGreaterThan(0);
  for (const p of debug.pages) {
    expect({ pageIndex: p.pageIndex, zoom: p.zoom }).toEqual({ pageIndex: p.pageIndex, zoom });
    expect({ pageIndex: p.pageIndex, missing: p.missing }).toEqual({
      pageIndex: p.pageIndex,
      missing: [],
    });
  }
  const visible = await visiblePageIndices(page);
  expect(visible.length).toBeGreaterThan(0);
  for (const index of visible) {
    const s = await whiteSamplesInVisiblePart(page, index, 0);
    expect({ index, ...s }).toMatchObject({ index, white: 0 });
  }
}

/** Page size of the synthetic file (points); Letter when not given */
export interface PageSizeOption {
  width?: number;
  height?: number;
}

/**
 * H2a: open `pageCount` pages, jump-scroll through the first half, zoom to 250 %:
 * each phase renders every tile about once (<= 1.1, max 2) and leaves it sharp.
 * H2b.1: also for other page sizes (A4, A4 landscape, A5; Letter hid bug S1).
 * Returns the stats of each phase.
 */
export async function expectRendersOncePerTile(
  page: Page,
  pageCount: number,
  size: PageSizeOption = {}
): Promise<Record<string, TileStats>> {
  test.setTimeout(240_000);
  await page.goto('/');
  await openViaInput(
    page,
    createSyntheticPdf({ pageCount, content: true, seed: 7, ...size }),
    'h2a.pdf'
  );
  await waitForPageDrawn(page, 0, 30_000);
  expect((await waitForWorkerIdle(page, 60_000)).idle).toBe(true);
  const phases: Record<string, TileStats> = {};
  phases.open = tileStats(await getMetrics(page, true));
  await expectSharpAt(page, 1);

  // Jump through the first half of the document, then stop
  const container = page.getByTestId('viewer-container');
  for (let i = 1; i <= 10; i++) {
    await container.evaluate((el, f) => {
      el.scrollTop = (el.scrollHeight - el.clientHeight) * f;
    }, i / 20);
    await page.waitForTimeout(80);
  }
  expect((await waitForWorkerIdle(page, 60_000)).idle).toBe(true);
  phases.scroll = tileStats(await getMetrics(page, true));
  await expectSharpAt(page, 1);

  // Zoom in step by step to 250 %, then stop
  await zoomTo(page, 250);
  await expect(page.getByTestId('zoom-display')).toHaveText('250%');
  expect((await waitForWorkerIdle(page, 120_000)).idle).toBe(true);
  phases.zoom = tileStats(await getMetrics(page, true));
  await expectSharpAt(page, 2.5);

  test.info().annotations.push({
    type: 'tile-stats',
    description: JSON.stringify({ pageCount, ...size, ...phases }),
  });
  for (const [phase, stats] of Object.entries(phases)) {
    expect(stats.uniqueTiles, phase).toBeGreaterThan(0);
    expect(stats.rendersPerTile, phase).toBeLessThanOrEqual(1.1);
    expect(stats.maxRendersOneTile, phase).toBeLessThanOrEqual(2);
  }
  return phases;
}

/** All canvases of page `index` put together at their place, as raw RGBA (base64). */
export async function capturePageRgba(
  page: Page,
  index: number
): Promise<{ width: number; height: number; rgba: Uint8Array }> {
  const shot = await page.evaluate((i) => {
    const pageEl = document.querySelector(
      `[data-testid="page-container"][data-page-index="${i}"]`
    ) as HTMLElement;
    const dpr = window.devicePixelRatio;
    const r = pageEl.getBoundingClientRect();
    const w = Math.round(r.width * dpr);
    const h = Math.round(r.height * dpr);
    const out = new OffscreenCanvas(w, h);
    const ctx = out.getContext('2d') as OffscreenCanvasRenderingContext2D;
    ctx.fillStyle = '#ffffff'; // a part without canvas counts as not drawn
    ctx.fillRect(0, 0, w, h);
    for (const cv of Array.from(pageEl.querySelectorAll('canvas'))) {
      const b = cv.getBoundingClientRect();
      ctx.drawImage(cv, Math.round((b.left - r.left) * dpr), Math.round((b.top - r.top) * dpr));
    }
    const data = ctx.getImageData(0, 0, w, h).data;
    let bin = '';
    for (let k = 0; k < data.length; k += 0x8000)
      bin += String.fromCharCode(...data.subarray(k, k + 0x8000));
    return { width: w, height: h, base64: btoa(bin) };
  }, index);
  return {
    width: shot.width,
    height: shot.height,
    rgba: new Uint8Array(Buffer.from(shot.base64, 'base64')),
  };
}
