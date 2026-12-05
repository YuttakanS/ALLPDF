import { test, expect } from '@playwright/test';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';
import { openViaInput } from '../helpers/tile-checks';

/**
 * Phase 1H / H3: the thumbnail bitmaps of a session stay under a ceiling. Before, every
 * thumbnail ever shown was kept until the session ended (2,000 pages: about 110 MB).
 */

interface DebugWindow {
  __ALLPDF_DEBUG__: {
    caches: () => {
      thumbnailCacheBytes: number;
      thumbnailCount: number;
      thumbnailMaxBytes: number;
    };
    metrics: () => Promise<{ clientPending: number; requestsByAction: Record<string, number> }>;
  };
}

test('2,000 pages (A4): scrolling the whole sidebar keeps the thumbnail cache under its ceiling', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.goto('/');
  await openViaInput(
    page,
    createSyntheticPdf({ pageCount: 2000, content: true, seed: 7, width: 595, height: 842 }),
    'big.pdf'
  );
  await expect(page.getByTestId('page-count')).toHaveText('/ 2000', { timeout: 30_000 });
  await expect(page.getByTestId('thumbnail-item').first()).toBeVisible();

  const result = await page.evaluate(async () => {
    const hook = (window as unknown as DebugWindow).__ALLPDF_DEBUG__;
    const box = document.querySelector('[data-testid="thumbnail-container"]') as HTMLElement;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const settle = async () => {
      // Thumbnails are asked for in idle time: wait, then until the worker has answered
      await sleep(150);
      for (let quiet = 0; quiet < 2;) {
        quiet = (await hook.metrics()).clientPending === 0 ? quiet + 1 : 0;
        await sleep(40);
      }
    };
    let maxBytes = 0;
    let maxCount = 0;
    const note = () => {
      const c = hook.caches();
      maxBytes = Math.max(maxBytes, c.thumbnailCacheBytes);
      maxCount = Math.max(maxCount, c.thumbnailCount);
    };
    const steps = 60;
    for (let i = 0; i <= steps; i++) {
      box.scrollTop = ((box.scrollHeight - box.clientHeight) * i) / steps;
      await settle();
      note();
    }
    const atEnd = (await hook.metrics()).requestsByAction.PAGE_RENDER_THUMBNAIL ?? 0;
    // Back to the top: thumbnails that left the cache are rendered again
    box.scrollTop = 0;
    await settle();
    note();
    const afterReturn = (await hook.metrics()).requestsByAction.PAGE_RENDER_THUMBNAIL ?? 0;
    return { maxBytes, maxCount, atEnd, afterReturn, ceiling: hook.caches().thumbnailMaxBytes };
  });

  console.log(`[H3] thumbnail cache: ${JSON.stringify(result)}`);
  // Enough thumbnails were shown to go over the ceiling if nothing were dropped
  expect(result.atEnd * 99 * 140 * 4).toBeGreaterThan(result.ceiling);
  expect(result.maxBytes).toBeLessThanOrEqual(result.ceiling);
  expect(result.maxCount).toBeLessThan(result.atEnd);
  expect(result.afterReturn).toBeGreaterThan(result.atEnd);
  // The first thumbnails are drawn again (not blank placeholders)
  const drawn = await page
    .getByTestId('thumbnail-item')
    .first()
    .locator('canvas')
    .evaluate((c: HTMLCanvasElement) => {
      const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
      const first = [d[0], d[1], d[2]].join();
      for (let i = 0; i < d.length; i += 4)
        if ([d[i], d[i + 1], d[i + 2]].join() !== first) return true;
      return false;
    });
  expect(drawn).toBe(true);
});
