import { test, expect, type Page } from '@playwright/test';
import { createMixedSizePdf, createSyntheticPdf } from '../helpers/synthetic-pdf';
import { getTileDebug, waitForWorkerIdle } from '../helpers/perf-probe';
import { compareRgba, renderReferencePage } from '../helpers/reference-tiles';
import { expectRendersOncePerTile, openViaInput } from '../helpers/tile-checks';

/**
 * Phase 1H / H2b.1: page sizes other than Letter (PLAN: test files are not Letter
 * only; A4 is the size Thai users have most).
 *
 * Renders per tile (Reviewer S1): tiles were asked for with the default Letter size
 * before the real page size arrived, so A4 and other sizes rendered edge tiles twice
 * (1.08-1.30 renders per tile on open) while the Letter-only tests saw 1.00. Renders
 * are counted per tile actually needed (page, tile origin, zoom x DPR, rotation), not
 * per worker key with the tile size in it.
 *
 * Picture (Reviewer S2): from H2a (becf4f7) until H2b, edge tiles asked for with the
 * default size were cached under the key of the real size and drawn stretched on
 * every page that is not Letter. The canvases of the first pages right after opening
 * must equal, pixel for pixel, the page put together from MuPDF tiles in Node
 * (tests/helpers/reference-tiles.ts).
 */
const SIZES = [
  { name: 'A4 portrait', width: 595, height: 842 },
  { name: 'A4 landscape', width: 842, height: 595 },
];

for (const dpr of [1, 2]) {
  test.describe(`DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const size of SIZES) {
      test(`${size.name}, 100 pages: each tile is rendered about once on open, scroll and zoom`, async ({ page }) => {
        await expectRendersOncePerTile(page, 100, { width: size.width, height: size.height });
      });
    }
  });
}

const PICTURE_DOCS = [
  { name: 'A4 portrait', pages: 2, make: () => createSyntheticPdf({ pageCount: 6, content: true, seed: 21, width: 595, height: 842 }) },
  { name: 'A4 landscape', pages: 2, make: () => createSyntheticPdf({ pageCount: 6, content: true, seed: 22, width: 842, height: 595 }) },
  { name: 'A5', pages: 3, make: () => createSyntheticPdf({ pageCount: 6, content: true, seed: 23, width: 420, height: 595 }) },
  {
    name: 'mixed sizes and /Rotate',
    pages: 4,
    make: () =>
      createMixedSizePdf([
        { pageCount: 1, content: true, seed: 24, width: 595, height: 842 },
        { pageCount: 1, content: true, seed: 25, rotate: 90 },
        { pageCount: 1, content: true, seed: 26, width: 842, height: 595 },
        { pageCount: 1, content: true, seed: 27, width: 420, height: 595, rotate: 270 },
        { pageCount: 2, content: true, seed: 28 },
      ]),
  },
] as const;

/** All canvases of page `index` put together at their place, as raw RGBA (base64). */
async function capturePageRgba(page: Page, index: number) {
  return page.evaluate((i) => {
    const pageEl = document.querySelector(`[data-testid="page-container"][data-page-index="${i}"]`) as HTMLElement;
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
    for (let k = 0; k < data.length; k += 0x8000) bin += String.fromCharCode(...data.subarray(k, k + 0x8000));
    return { width: w, height: h, base64: btoa(bin) };
  }, index);
}

for (const dpr of [1, 2]) {
  test.describe(`picture right after opening, DPR ${dpr}`, () => {
    // Tall enough that the first pages are wholly inside the viewport window at 100 %
    test.use({ deviceScaleFactor: dpr, viewport: { width: 1280, height: 1800 } });

    for (const doc of PICTURE_DOCS) {
      test(`${doc.name}: the first ${doc.pages} pages equal MuPDF tiles pixel for pixel`, async ({ page }) => {
        test.setTimeout(120_000);
        const bytes = doc.make();
        await page.goto('/');
        await openViaInput(page, bytes, 'sizes.pdf');
        await expect(page.locator('[data-testid="page-container"][data-page-index="0"] canvas')).toBeAttached({
          timeout: 15_000,
        });
        expect((await waitForWorkerIdle(page, 60_000)).idle).toBe(true);
        await expect
          .poll(async () => (await getTileDebug(page)).pages.flatMap((p) => p.missing), { timeout: 10_000 })
          .toEqual([]);
        await expect(page.getByTestId('zoom-display')).toHaveText('100%');

        const results: Record<number, unknown> = {};
        for (let i = 0; i < doc.pages; i++) {
          const shot = await capturePageRgba(page, i);
          const ref = renderReferencePage(bytes, i, 1, dpr);
          expect({ page: i, width: shot.width, height: shot.height }).toEqual({
            page: i,
            width: ref.width,
            height: ref.height,
          });
          const diff = compareRgba(new Uint8Array(Buffer.from(shot.base64, 'base64')), ref.rgba, ref.width);
          results[i] = diff;
          expect({ page: i, ...diff }).toEqual({ page: i, differing: 0, maxDiff: 0, first: null });
        }
        test.info().annotations.push({ type: 'picture', description: JSON.stringify(results) });
      });
    }
  });
}
