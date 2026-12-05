import { test, expect, type Page } from '@playwright/test';
import { createMixedSizePdf } from '../helpers/synthetic-pdf';
import { openViaInput } from '../helpers/tile-checks';

/**
 * Phase 1H / H2b.1 (Reviewer S5): a page wider than the viewer can be scrolled to
 * both of its edges, a page narrower than the viewer stays centred, and zooming keeps
 * the part of the document in view. Before, pages were centred with left: 50% and
 * translateX(-50%) in a box as wide as the viewer: the left part of a wide page was
 * outside the scroll range (at 400 % 679 of 2,448 px, 28 %, could not be seen).
 */

/** A4 portrait, A4 landscape (the widest), A5, then A4 portrait again */
const doc = () =>
  createMixedSizePdf([
    { pageCount: 1, content: true, seed: 31, width: 595, height: 842 },
    { pageCount: 1, content: true, seed: 32, width: 842, height: 595 },
    { pageCount: 1, content: true, seed: 33, width: 420, height: 595 },
    { pageCount: 3, content: true, seed: 34, width: 595, height: 842 },
  ]);

async function open(page: Page) {
  await page.goto('/');
  await openViaInput(page, doc(), 'wide.pdf');
  await expect(page.getByTestId('page-count')).toHaveText('/ 6', { timeout: 15_000 });
}

/** Zoom steps are 15 %: zooms in or out until the zoom has passed `percent`; returns the zoom. */
async function zoomPast(page: Page, percent: number): Promise<number> {
  const display = page.getByTestId('zoom-display');
  const now = async () => parseInt(await display.innerText(), 10);
  const up = (await now()) < percent;
  for (let i = 0; i < 60 && (up ? (await now()) < percent : (await now()) > percent); i++) {
    await page.getByTestId(up ? 'zoom-in-btn' : 'zoom-out-btn').click();
  }
  return now();
}

/** Page box and the viewer's visible box (without scroll bars), in CSS px of the window */
async function boxes(page: Page, index: number) {
  return page.evaluate((i) => {
    const c = document.querySelector('[data-testid="viewer-container"]') as HTMLElement;
    const p = document.querySelector(
      `[data-testid="page-container"][data-page-index="${i}"]`
    ) as HTMLElement;
    const cr = c.getBoundingClientRect();
    const pr = p.getBoundingClientRect();
    return {
      viewLeft: cr.left + c.clientLeft,
      viewRight: cr.left + c.clientLeft + c.clientWidth,
      pageLeft: pr.left,
      pageRight: pr.right,
      scrollLeft: c.scrollLeft,
      scrollWidth: c.scrollWidth,
      clientWidth: c.clientWidth,
    };
  }, index);
}

/** Goes to page `index` (0-based) with the page number box, as a user does */
async function scrollToPage(page: Page, index: number) {
  const input = page.getByTestId('page-number-input');
  await input.fill(String(index + 1));
  await input.press('Enter');
  await expect(
    page.locator(`[data-testid="page-container"][data-page-index="${index}"]`)
  ).toBeVisible();
  await settleScroll(page);
}

/** Waits until the (smooth) scroll has stopped: scrollTop the same for 5 frames. */
async function settleScroll(page: Page) {
  await page.getByTestId('viewer-container').evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        let last = -1;
        let same = 0;
        const tick = () => {
          same = el.scrollTop === last ? same + 1 : 0;
          last = el.scrollTop;
          if (same >= 5) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      })
  );
}

async function scrollLeftTo(page: Page, where: 'start' | 'end') {
  await page.getByTestId('viewer-container').evaluate((el, w) => {
    el.scrollLeft = w === 'start' ? 0 : el.scrollWidth;
  }, where);
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  );
}

test.describe('S5: pages wider than the viewer', () => {
  for (const zoom of [200, 400]) {
    test(`zoom ${zoom} %: the widest page can be scrolled to its left and right edge`, async ({
      page,
    }) => {
      await open(page);
      await zoomPast(page, zoom);
      await scrollToPage(page, 1);
      await expect(
        page.locator('[data-testid="page-container"][data-page-index="1"]')
      ).toBeVisible();

      await scrollLeftTo(page, 'start');
      const start = await boxes(page, 1);
      expect(start.pageRight - start.pageLeft).toBeGreaterThan(start.clientWidth);
      expect(start.pageLeft, 'left edge of the page reachable').toBeGreaterThanOrEqual(
        start.viewLeft
      );

      await scrollLeftTo(page, 'end');
      const end = await boxes(page, 1);
      expect(end.pageRight, 'right edge of the page reachable').toBeLessThanOrEqual(end.viewRight);
    });
  }

  test('zoom 100 %: a page narrower than the viewer is centred and nothing scrolls sideways', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByTestId('zoom-display')).toHaveText('100%');
    for (const index of [0, 1, 2]) {
      await scrollToPage(page, index);
      const b = await boxes(page, index);
      expect(b.scrollWidth, 'no horizontal scroll range').toBeLessThanOrEqual(b.clientWidth);
      const pageMid = (b.pageLeft + b.pageRight) / 2;
      const viewMid = (b.viewLeft + b.viewRight) / 2;
      expect(Math.abs(pageMid - viewMid), `page ${index} centred`).toBeLessThanOrEqual(1);
    }
  });

  test('zoom 400 %: narrower pages stay centred in the widened scroll area', async ({ page }) => {
    await open(page);
    await zoomPast(page, 400);
    // Page 2 (A5) is narrower than page 1 (A4 landscape): both share one centre line
    await scrollToPage(page, 1);
    await scrollLeftTo(page, 'start');
    const wide = await boxes(page, 1);
    await scrollToPage(page, 2);
    const narrow = await boxes(page, 2);
    expect(
      Math.abs((narrow.pageLeft + narrow.pageRight) / 2 - (wide.pageLeft + wide.pageRight) / 2)
    ).toBeLessThanOrEqual(1);
  });

  test('zooming keeps the page in view (no vertical jump)', async ({ page }) => {
    await open(page);
    await zoomPast(page, 200);
    await scrollToPage(page, 3);
    const input = page.getByTestId('page-number-input');
    await expect(input).toHaveValue('4');
    for (const target of [250, 400, 150]) {
      const zoom = await zoomPast(page, target);
      await settleScroll(page);
      await expect(input, `current page after zoom to ${zoom} %`).toHaveValue('4');
      const top = await page.evaluate(() => {
        const c = document.querySelector('[data-testid="viewer-container"]') as HTMLElement;
        const p = document.querySelector(
          '[data-testid="page-container"][data-page-index="3"]'
        ) as HTMLElement;
        return p.getBoundingClientRect().top - c.getBoundingClientRect().top;
      });
      // The top of page 4 stays near the top of the view (within one tenth of the view)
      expect(Math.abs(top - 24), `top of page 4 after zoom to ${zoom} %`).toBeLessThanOrEqual(72);
    }
  });
});
