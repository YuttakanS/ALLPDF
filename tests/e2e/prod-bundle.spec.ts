import { test, expect } from '@playwright/test';

/**
 * Phase 1H / H0: the dev/test worker counters must not ship in the production bundle.
 * Runs in the `chromium` project, which serves the production build from `dist`.
 */
// H2a.1: the tile scheduler's counters are metrics-only too
const METRICS_MARKERS = [
  'DEBUG_METRICS',
  '__ALLPDF_DEBUG__',
  'tileRenderCounts',
  'workerInFlight',
  'storedWithoutListener',
  'cancelledBeforeSend',
  'discardedAfterDispose',
  'thumbnailCacheBytes',
];

test('production bundle contains no metrics instrumentation', async ({ request }) => {
  const html = await (await request.get('/')).text();
  const entryPaths = [...html.matchAll(/src="(\/assets\/[^"]+\.js)"/g)].map((m) => m[1] as string);
  expect(entryPaths.length).toBeGreaterThan(0);

  const checked = new Set<string>();
  const queue = [...entryPaths];
  while (queue.length > 0) {
    const path = queue.shift() as string;
    if (checked.has(path)) continue;
    checked.add(path);
    const body = await (await request.get(path)).text();
    for (const marker of METRICS_MARKERS) {
      expect(body, `${path} contains ${marker}`).not.toContain(marker);
    }
    // Follow references to other JS chunks (worker, lazy chunks)
    for (const m of body.matchAll(/(?:\/|\.\/|")(?:assets\/)?([\w.-]+-[\w-]{8}\.js)/g)) {
      queue.push(`/assets/${m[1]}`);
    }
  }
  expect([...checked].some((p) => p.includes('pdf.worker'))).toBe(true);
});

/**
 * Phase 1H / H5: the demo button and the test PDF generator exist in the dev server
 * only. Until H5 the production build shipped the generator (92 kB, imported from
 * `tests/`) and opened a generated file for `?synthetic=N`.
 */
test('production build has no demo button, no test PDF generator and ignores ?synthetic', async ({
  page,
  request,
}) => {
  const html = await (await request.get('/')).text();
  const entryPaths = [...html.matchAll(/src="(\/assets\/[^"]+\.js)"/g)].map((m) => m[1] as string);
  const checked = new Set<string>();
  const queue = [...entryPaths];
  while (queue.length > 0) {
    const path = queue.shift() as string;
    if (checked.has(path)) continue;
    checked.add(path);
    const body = await (await request.get(path)).text();
    for (const marker of [
      'load-synthetic-100-btn',
      'synthetic.worker',
      'synthetic-pdf',
      // Review of H5: the button's label was left in the translations
      '100-page demo',
      'PDFObject.Null',
    ]) {
      expect(body.includes(marker), `${path} contains ${marker}`).toBe(false);
    }
    for (const m of body.matchAll(/(?:\/|\.\/|")(?:assets\/)?([\w.-]+-[\w-]{8}\.js)/g)) {
      queue.push(`/assets/${m[1]}`);
    }
  }
  expect([...checked].filter((p) => /synthetic/i.test(p))).toEqual([]);

  await page.goto('/?synthetic=3');
  await expect(page.getByTestId('drop-zone')).toBeVisible();
  await expect(page.getByTestId('load-synthetic-100-btn')).toHaveCount(0);
  await page.waitForTimeout(1500);
  await expect(page.getByTestId('drop-zone')).toBeVisible();
  await expect(page.getByTestId('page-container')).toHaveCount(0);
});
