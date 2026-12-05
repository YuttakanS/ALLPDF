import { test, expect, type Page } from '@playwright/test';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';
import { getTileDebug, waitForWorkerIdle, whiteSamplesInVisiblePart, zoomTo } from '../helpers/perf-probe';

/**
 * Phase 1H / H2b: pages turned 90/180/270 degrees at 400 % (bug d, ADR-002 part 2).
 * The worker renders turned tiles, so the visible part must be fully drawn, and the
 * turned page must look like the 0-degree page turned as an image.
 *
 * Image comparison (same zoom, DPR 1, viewport large enough for the whole page): the
 * pixels of the 0-degree page as drawn (its canvases; DPR 1, so 1:1 with the screen)
 * are turned by exact quarter turns (pixel for pixel) and compared with the pixels of
 * the turned page. MuPDF rasterizes the turned
 * page itself, so anti-aliased edges of text and lines may differ slightly; the
 * thresholds are in MATCH below and in ADR-002 part 2.
 */

/**
 * Measured on the three documents below (Chromium, Windows): mean difference 0.02-0.22,
 * share of pixels off by more than 64 at most 0.00052 (about 4,200 of 8 million pixels,
 * single edge pixels of glyphs and lines), no white pixel. The limits leave about 4x
 * room for other machines; a page drawn in the wrong place or wrong way round gives a
 * mean difference of tens and a share of several percent.
 */
const MATCH = {
  /** Mean of the largest channel difference over all pixels (0..255) */
  meanDiffMax: 1,
  /** Share of pixels whose largest channel difference is above `bigDiff` */
  bigDiff: 64,
  bigShareMax: 0.002,
};

const DOCS = [
  { name: 'portrait', make: () => createSyntheticPdf({ pageCount: 1, content: true, label: 'ROT-P', seed: 11 }) },
  {
    name: 'landscape',
    make: () => createSyntheticPdf({ pageCount: 1, content: true, label: 'ROT-L', seed: 12, width: 842, height: 595 }),
  },
  {
    name: 'file-rotate-90',
    make: () => createSyntheticPdf({ pageCount: 1, content: true, label: 'ROT-F', seed: 13, rotate: 90 }),
  },
] as const;

async function open(page: Page, bytes: ArrayBuffer, name: string, pages: number) {
  await page.goto('/');
  await page.getByTestId('file-input').setInputFiles({ name, mimeType: 'application/pdf', buffer: Buffer.from(bytes) });
  await expect(page.getByTestId('page-count')).toHaveText(`/ ${pages}`, { timeout: 15_000 });
}

/** Worker idle and every wanted tile of every mounted page drawn. */
async function settled(page: Page) {
  expect((await waitForWorkerIdle(page, 60_000)).idle).toBe(true);
  await expect
    .poll(async () => (await getTileDebug(page)).pages.flatMap((p) => p.missing), { timeout: 10_000 })
    .toEqual([]);
}

async function rotateFirstPageTo(page: Page, degrees: number) {
  const first = page.locator('[data-testid="page-container"][data-page-index="0"]');
  for (let i = 0; i < 4 && (await first.getAttribute('data-rotation')) !== String(degrees); i++) {
    await page.getByTestId('rotate-cw-btn').click();
  }
  await expect(first).toHaveAttribute('data-rotation', String(degrees));
}

/**
 * Stores the pixels of page 0 as drawn (all its canvases, at their place on the page)
 * under `slot` in the page.
 */
async function capturePage(page: Page, slot: string) {
  return page.evaluate((name) => {
    const pageEl = document.querySelector('[data-testid="page-container"][data-page-index="0"]') as HTMLElement;
    const dpr = window.devicePixelRatio;
    const r = pageEl.getBoundingClientRect();
    const w = Math.round(r.width * dpr);
    const h = Math.round(r.height * dpr);
    const out = new OffscreenCanvas(w, h);
    const ctx = out.getContext('2d') as OffscreenCanvasRenderingContext2D;
    ctx.fillStyle = '#ffffff'; // a part without canvas counts as white (not drawn)
    ctx.fillRect(0, 0, w, h);
    for (const cv of Array.from(pageEl.querySelectorAll('canvas'))) {
      const b = cv.getBoundingClientRect();
      ctx.drawImage(cv, Math.round((b.left - r.left) * dpr), Math.round((b.top - r.top) * dpr));
    }
    (window as unknown as Record<string, OffscreenCanvas>)[name] = out;
    return { width: w, height: h };
  }, slot);
}

/** Compares the image in `turnedSlot` with the one in `uprightSlot` turned clockwise by `degrees`. */
async function compareTurned(page: Page, uprightSlot: string, turnedSlot: string, degrees: number) {
  return page.evaluate(
    ([a, b, deg]) => {
      const w0 = window as unknown as Record<string, OffscreenCanvas>;
      const up = w0[a as string] as OffscreenCanvas;
      const tu = w0[b as string] as OffscreenCanvas;
      const quarter = deg === 90 || deg === 270;
      const w = quarter ? up.height : up.width;
      const h = quarter ? up.width : up.height;
      if (tu.width !== w || tu.height !== h) return { sizeMismatch: [w, h, tu.width, tu.height] };
      // Exact quarter turn of the upright image (pixel for pixel, no smoothing)
      const c1 = new OffscreenCanvas(w, h);
      const x1 = c1.getContext('2d') as OffscreenCanvasRenderingContext2D;
      x1.imageSmoothingEnabled = false;
      if (deg === 90) x1.setTransform(0, 1, -1, 0, up.height, 0);
      else if (deg === 180) x1.setTransform(-1, 0, 0, -1, up.width, up.height);
      else if (deg === 270) x1.setTransform(0, -1, 1, 0, 0, up.width);
      x1.drawImage(up, 0, 0);
      const da = x1.getImageData(0, 0, w, h).data;
      const db = (tu.getContext('2d') as OffscreenCanvasRenderingContext2D).getImageData(0, 0, w, h).data;
      let sum = 0;
      let big = 0;
      let max = 0;
      let white = 0;
      let uprightWhite = 0;
      for (let i = 0; i < da.length; i += 4) {
        const d = Math.max(
          Math.abs((da[i] as number) - (db[i] as number)),
          Math.abs((da[i + 1] as number) - (db[i + 1] as number)),
          Math.abs((da[i + 2] as number) - (db[i + 2] as number))
        );
        sum += d;
        if (d > 64) big++;
        if (d > max) max = d;
        if (db[i] === 255 && db[i + 1] === 255 && db[i + 2] === 255) white++;
        if (da[i] === 255 && da[i + 1] === 255 && da[i + 2] === 255) uprightWhite++;
      }
      const pixels = da.length / 4;
      return { width: w, height: h, meanDiff: sum / pixels, bigShare: big / pixels, maxDiff: max, white, uprightWhite };
    },
    [uprightSlot, turnedSlot, degrees] as const
  );
}

test.describe('H2b turned pages at 400 %', () => {
  for (const degrees of [90, 180, 270] as const) {
    test(`page turned ${degrees} degrees, zoom 400%: visible part fully drawn`, async ({ page }) => {
      await open(page, createSyntheticPdf({ pageCount: 3, content: true, label: 'DOC-A', seed: 1 }), `d${degrees}.pdf`, 3);
      await rotateFirstPageTo(page, degrees);
      await zoomTo(page, 400);
      await expect(page.getByTestId('zoom-display')).toHaveText('400%');
      await page.getByTestId('viewer-container').evaluate((el) => (el.scrollTop = 0));
      await settled(page);
      const s = await whiteSamplesInVisiblePart(page, 0, degrees);
      test.info().annotations.push({ type: 'white-samples', description: JSON.stringify(s) });
      expect(s.samples).toBeGreaterThan(0);
      expect(s.white).toBe(0);
    });
  }

  test.describe('image of the turned page matches the turned 0-degree image', () => {
    // The whole page at 400 % fits on screen, so all its tiles are drawn and can be compared
    test.use({ viewport: { width: 4000, height: 3600 }, deviceScaleFactor: 1 });

    for (const doc of DOCS) {
      test(`${doc.name}: 90, 180 and 270 degrees`, async ({ page }) => {
        test.setTimeout(240_000);
        await open(page, doc.make(), `${doc.name}.pdf`, 1);
        await zoomTo(page, 400);
        await expect(page.getByTestId('zoom-display')).toHaveText('400%');
        const first = page.locator('[data-testid="page-container"][data-page-index="0"]');
        await settled(page);
        await expect(first).toBeInViewport({ ratio: 1 });
        await capturePage(page, '__upright');

        const results: Record<string, unknown> = {};
        for (const degrees of [90, 180, 270] as const) {
          await rotateFirstPageTo(page, degrees);
          await settled(page);
          await expect(first).toBeInViewport({ ratio: 1 });
          await capturePage(page, '__turned');
          const r = await compareTurned(page, '__upright', '__turned', degrees);
          results[degrees] = r;
          expect(r, `${doc.name} ${degrees}`).not.toHaveProperty('sizeMismatch');
          const m = r as { meanDiff: number; bigShare: number; white: number; uprightWhite: number };
          expect(m.uprightWhite, `${doc.name}: white pixels at 0 degrees`).toBe(0);
          expect(m.white, `${doc.name} ${degrees}: white pixels`).toBe(0);
          expect(m.meanDiff, `${doc.name} ${degrees}: mean difference`).toBeLessThanOrEqual(MATCH.meanDiffMax);
          expect(m.bigShare, `${doc.name} ${degrees}: share of pixels off by > ${MATCH.bigDiff}`).toBeLessThanOrEqual(
            MATCH.bigShareMax
          );
        }
        test.info().annotations.push({ type: 'image-diff', description: JSON.stringify(results) });
        console.log(`[H2B-ROTATION] ${JSON.stringify({ doc: doc.name, results })}`);
      });
    }
  });
});
