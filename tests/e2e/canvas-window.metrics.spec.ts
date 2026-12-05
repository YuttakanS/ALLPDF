import { test, expect, type Page } from '@playwright/test';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';
import {
  canvasBytes,
  getMetrics,
  getTileDebug,
  tileStats,
  waitForWorkerIdle,
  whiteSamplesInVisiblePart,
  zoomTo,
} from '../helpers/perf-probe';

/**
 * Phase 1H / H2b: a page canvas covers only the rows of the page in the viewport
 * window (plus two rows above and below), not the whole page (ADR-002 part 2).
 * Before H2b, 400 % at DPR 2 needed 118 MB per page and 237 MB at a page border.
 */

const MiB = 1024 * 1024;

async function open(page: Page, bytes: ArrayBuffer, name: string, pages: number) {
  await page.goto('/');
  await page
    .getByTestId('file-input')
    .setInputFiles({ name, mimeType: 'application/pdf', buffer: Buffer.from(bytes) });
  await expect(page.getByTestId('page-count')).toHaveText(`/ ${pages}`, { timeout: 15_000 });
}

/** Worker idle and every wanted tile of every mounted page drawn. */
async function settled(page: Page) {
  expect((await waitForWorkerIdle(page, 60_000)).idle).toBe(true);
  await expect
    .poll(async () => (await getTileDebug(page)).pages.flatMap((p) => p.missing), {
      timeout: 10_000,
    })
    .toEqual([]);
}

async function frames(page: Page, n = 3) {
  await page.evaluate(
    (count) =>
      new Promise<void>((resolve) => {
        let left = count;
        const next = () => (--left <= 0 ? resolve() : requestAnimationFrame(next));
        requestAnimationFrame(next);
      }),
    n
  );
}

async function scrollTo(page: Page, top: number) {
  await page.getByTestId('viewer-container').evaluate((el, t) => {
    el.scrollTop = t;
  }, top);
}

/** Pages with a part on screen */
async function onScreenPages(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const c = (
      document.querySelector('[data-testid="viewer-container"]') as HTMLElement
    ).getBoundingClientRect();
    return Array.from(document.querySelectorAll('[data-testid="page-container"]'))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.bottom > c.top && r.top < c.bottom;
      })
      .map((el) => Number((el as HTMLElement).dataset.pageIndex));
  });
}

async function expectNoWhiteOnScreen(page: Page, what: string) {
  for (const idx of await onScreenPages(page)) {
    const s = await whiteSamplesInVisiblePart(page, idx, 0);
    expect(s.samples, `${what}: page ${idx} sampled`).toBeGreaterThan(0);
    expect(s.white, `${what}: page ${idx} white samples`).toBe(0);
  }
}

test.describe('H2b canvas covers only the viewport window', () => {
  test.describe('DPR 2', () => {
    test.use({ deviceScaleFactor: 2 });

    test('400 %: page canvases at most 256 MB at the top and at a page border, none covers a whole page', async ({
      page,
    }) => {
      test.setTimeout(240_000);
      await open(
        page,
        createSyntheticPdf({ pageCount: 100, content: true, label: 'WIN', seed: 21 }),
        'win.pdf',
        100
      );
      await zoomTo(page, 400);
      await expect(page.getByTestId('zoom-display')).toHaveText('400%');
      await scrollTo(page, 0);
      await settled(page);
      // A whole 612 x 792 pt page at 400 % and DPR 2, RGBA
      const wholePage = 612 * 4 * 2 * (792 * 4 * 2) * 4;

      const top = await canvasBytes(page);
      await expectNoWhiteOnScreen(page, 'top');

      await page.getByTestId('viewer-container').evaluate((el) => {
        const first = document.querySelector(
          '[data-testid="page-container"][data-page-index="0"]'
        ) as HTMLElement;
        el.scrollTop =
          first.getBoundingClientRect().bottom -
          el.getBoundingClientRect().top +
          el.scrollTop -
          el.clientHeight / 2;
      });
      await settled(page);
      const border = await canvasBytes(page);
      expect(await onScreenPages(page)).toEqual([0, 1]);
      await expectNoWhiteOnScreen(page, 'border');

      test.info().annotations.push({
        type: 'canvas-bytes',
        description: JSON.stringify({ top, border, wholePage }),
      });
      console.log(`[H2B-CANVAS] ${JSON.stringify({ top, border, wholePage })}`);
      for (const [where, b] of [
        ['top', top],
        ['border', border],
      ] as const) {
        expect(b.pageBytes, `${where}: all page canvases`).toBeLessThanOrEqual(256 * MiB);
        expect(b.largestBytes, `${where}: largest page canvas`).toBeLessThan(wholePage);
      }
      // Before H2b the border needed two whole pages
      expect(border.pageBytes).toBeLessThan(wholePage * 1.5);
    });
  });

  test('400 %: scrolling a page in steps moves the canvas, the picture stays in place', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    // Tall pages (8000 CSS px at 400 %) so that the canvas moves many times inside one page
    const pdf = createSyntheticPdf({
      pageCount: 3,
      content: true,
      label: 'STEP',
      seed: 22,
      height: 2000,
    });
    await open(page, pdf, 'step.pdf', 3);
    await zoomTo(page, 400);
    await expect(page.getByTestId('zoom-display')).toHaveText('400%');
    await scrollTo(page, 0);
    await settled(page);
    await getMetrics(page, true);

    // H2b.1: the page is a stack of canvas strips; the set of strips changes as it scrolls
    const canvasTop = () =>
      page.locator('[data-testid="page-container"][data-page-index="0"]').evaluate((el) =>
        Array.from(el.querySelectorAll('canvas'))
          .map((c) => (c as HTMLCanvasElement).style.top)
          .join(',')
      );
    const tops = new Set<string>();
    const STEP = 240;
    const STEPS = 24;

    const shot = () => page.getByTestId('viewer-container').screenshot({ animations: 'disabled' });
    const down: Buffer[] = [];

    // Down: let every step finish, the picture must be whole at each one
    for (let i = 1; i <= STEPS; i++) {
      await scrollTo(page, i * STEP);
      await settled(page);
      tops.add(await canvasTop());
      await expectNoWhiteOnScreen(page, `down ${i}`);
      down[i] = await shot();
    }
    // The canvas really moved several times (else this test checks nothing)
    expect(tops.size).toBeGreaterThan(4);
    const here = down[STEPS] as Buffer;

    // Up: strips above are made again. Without waiting for the worker their rows come
    // from the tile cache in the same frame: nothing on screen may be white. Then the picture must be the one seen going down.
    for (let i = STEPS - 1; i >= 1; i--) {
      await scrollTo(page, i * STEP);
      await frames(page);
      await expectNoWhiteOnScreen(page, `up ${i}`);
      await settled(page);
      expect(
        (await shot()).equals(down[i] as Buffer),
        `same picture at step ${i} going down and up`
      ).toBe(true);
    }

    // Back to the same place on a new canvas (page 0 leaves the window and comes back):
    // the picture is the same as after the canvas moved step by step
    await scrollTo(page, 8000 + 16 + 2000);
    await settled(page);
    await expect(page.locator('[data-testid="page-container"][data-page-index="0"]')).toHaveCount(
      0
    );
    await scrollTo(page, STEPS * STEP);
    await settled(page);
    const again = await shot();
    expect(again.equals(here), 'same picture after moving the canvas and on a new canvas').toBe(
      true
    );

    const tiles = tileStats(await getMetrics(page));
    test
      .info()
      .annotations.push({ type: 'tiles', description: JSON.stringify({ tiles, tops: [...tops] }) });
    expect(tiles.rendersPerTile).toBeLessThanOrEqual(1.1);
  });
});
