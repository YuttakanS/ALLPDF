import { test, expect, type Page } from '@playwright/test';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';
import {
  chooseFileLikeBrowser,
  failNextTiles,
  fileChangeAt,
  getMetrics,
  getTileDebug,
  installLongTaskObserver,
  longTasksBetween,
  now,
  tileStats,
  visiblePageIndices,
  waitForPageDrawn,
  waitForWorkerIdle,
  whiteSamplesInVisiblePart,
  zoomTo,
  type TileStats,
} from '../helpers/perf-probe';

/**
 * Phase 1H / H0: one test per suspected Phase 1 bug. Each test asserts the
 * CORRECT behaviour, so it fails while the bug exists and is marked as an
 * expected failure with `test.fail()`. The task that fixes a bug removes its
 * marker (H1–H4). Runs in the `metrics` project (needs window.__ALLPDF_DEBUG__).
 *
 * Set H0_UNMARKED=1 to run without the expected-failure markers and see the
 * raw assertion failures.
 */
const MARK = !process.env.H0_UNMARKED;

const toolbarPageCount = (page: Page) => page.getByTestId('page-count');

async function openViaInput(page: Page, buffer: ArrayBuffer, name: string) {
  await page.getByTestId('file-input').setInputFiles({
    name,
    mimeType: 'application/pdf',
    buffer: Buffer.from(buffer),
  });
}

const docA = () => createSyntheticPdf({ pageCount: 3, content: true, label: 'DOC-A', seed: 1 });
const docB = () => createSyntheticPdf({ pageCount: 5, content: true, label: 'DOC-B', seed: 2 });

test.describe('H0 bug confirmation (expected failures)', () => {
  test('a) opening a second file with Open shows the new file [H1]', async ({ page }) => {
    await page.goto('/');
    await openViaInput(page, docA(), 'a.pdf');
    await expect(toolbarPageCount(page)).toHaveText('/ 3', { timeout: 15_000 });

    await openViaInput(page, docB(), 'b.pdf');
    // B has 5 pages; the viewer must switch to it
    await expect(toolbarPageCount(page)).toHaveText('/ 5', { timeout: 5_000 });
  });

  test('b-control) the synthetic drop event works where a drop handler exists (merge)', async ({ page }) => {
    // Control for b): must pass, proves dispatching a file drop reaches React handlers
    await page.goto('/');
    await openViaInput(page, docA(), 'b0.pdf');
    await expect(toolbarPageCount(page)).toHaveText('/ 3', { timeout: 15_000 });
    const base64 = Buffer.from(docB()).toString('base64');
    const dataTransfer = await page.evaluateHandle((b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'dropped-b.pdf', { type: 'application/pdf' }));
      return dt;
    }, base64);
    const target = page.getByTestId('pdf-viewer');
    await target.dispatchEvent('dragover', { dataTransfer });
    await target.dispatchEvent('drop', { dataTransfer });
    await expect(toolbarPageCount(page)).toHaveText('/ 8', { timeout: 5_000 });
  });

  test('b) dropping a PDF on the empty start screen opens it [H1]', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByText('Drag and drop a PDF file here', { exact: false })).toBeVisible();

    const base64 = Buffer.from(docA()).toString('base64');
    const dataTransfer = await page.evaluateHandle((b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'dropped.pdf', { type: 'application/pdf' }));
      return dt;
    }, base64);
    const target = page.locator('main').first();
    await target.dispatchEvent('dragenter', { dataTransfer });
    await target.dispatchEvent('dragover', { dataTransfer });
    await target.dispatchEvent('drop', { dataTransfer });

    await expect(page.locator('[data-testid="page-container"][data-page-index="0"]')).toBeVisible({
      timeout: 5_000,
    });
  });

  test('c) each visible tile is rendered at most ~once on a static view [H2]', async ({ page }) => {
    // H2a: fixed by the tile scheduler (ADR-002); the expected-failure marker is removed
    await page.goto('/');
    await openViaInput(page, createSyntheticPdf({ pageCount: 100, content: true }), 'c.pdf');
    await expect(page.locator('[data-testid="page-container"][data-page-index="0"]')).toBeVisible({
      timeout: 15_000,
    });
    // No scroll, no zoom: the view never changes after opening
    expect((await waitForWorkerIdle(page, 60_000)).idle).toBe(true);
    const stats = tileStats(await getMetrics(page));
    test.info().annotations.push({ type: 'tile-stats', description: JSON.stringify(stats) });
    expect(stats.uniqueTiles).toBeGreaterThan(0);
    // PLAN target: <= 1.1 renders per visible tile
    expect(stats.rendersPerTile).toBeLessThanOrEqual(1.1);
  });

  test('d-control) page at 0 degrees, zoom 400%: visible part fully drawn', async ({ page }) => {
    // Control for d): must pass, proves the white-pixel probe works at 400%
    await page.goto('/');
    await openViaInput(page, docA(), 'd0.pdf');
    await expect(toolbarPageCount(page)).toHaveText('/ 3', { timeout: 15_000 });
    await zoomTo(page, 400);
    await expect(page.getByTestId('zoom-display')).toHaveText('400%');
    await page.getByTestId('viewer-container').evaluate((el) => (el.scrollTop = 0));
    expect((await waitForWorkerIdle(page, 120_000)).idle).toBe(true);
    const s = await whiteSamplesInVisiblePart(page, 0, 0);
    expect(s.samples).toBeGreaterThan(0);
    expect(s.white).toBe(0);
  });

  test('d) page rotated 180 degrees, zoom 400%: visible part fully drawn [H2]', async ({ page }) => {
    // H2b: fixed: the worker renders turned tiles and culling uses displayed coordinates (ADR-002 part 2)
    await page.goto('/');
    await openViaInput(page, docA(), 'd180.pdf');
    await expect(toolbarPageCount(page)).toHaveText('/ 3', { timeout: 15_000 });
    // No selection: rotate acts on the current page (page 1)
    await page.getByTestId('rotate-180-btn').click();
    await expect(page.locator('[data-testid="page-container"][data-page-index="0"]')).toHaveAttribute(
      'data-rotation',
      '180'
    );
    await zoomTo(page, 400);
    await expect(page.getByTestId('zoom-display')).toHaveText('400%');
    await page.getByTestId('viewer-container').evaluate((el) => (el.scrollTop = 0));
    await page.waitForTimeout(300); // CSS rotate transition is 0.2 s
    expect((await waitForWorkerIdle(page, 120_000)).idle).toBe(true);
    const s = await whiteSamplesInVisiblePart(page, 0, 180);
    test.info().annotations.push({ type: 'white-samples', description: JSON.stringify(s) });
    expect(s.samples).toBeGreaterThan(0);
    expect(s.white).toBe(0);
  });

  test('e) merging a broken file shows an error message to the user [H4]', async ({ page }) => {
    test.fail(MARK, 'H0 confirmed bug e: merge failure only goes to console.error (PdfViewer.tsx:369)');
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    await page.goto('/');
    await openViaInput(page, docA(), 'e.pdf');
    await expect(toolbarPageCount(page)).toHaveText('/ 3', { timeout: 15_000 });
    await expect(page.getByTestId('toast-message')).toHaveCount(0);

    await page.getByTestId('file-merge-input').setInputFiles({
      name: 'broken.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
    });
    await expect.poll(() => consoleErrors.join('\n'), { timeout: 5_000 }).toContain('Failed to open PDF for merge');
    test.info().annotations.push({ type: 'console-error', description: consoleErrors.join(' | ') });
    await expect(toolbarPageCount(page)).toHaveText('/ 3');
    // The user must see a message (toast or error banner)
    await expect(page.getByTestId('toast-message').or(page.getByTestId('error-toast')).first()).toBeVisible({
      timeout: 3_000,
    });
  });

  test('f) opening a new file closes the previous document in the worker [H1/H3]', async ({ page }) => {
    await page.goto('/');
    await openViaInput(page, docA(), 'f1.pdf');
    await expect(toolbarPageCount(page)).toHaveText('/ 3', { timeout: 15_000 });
    await waitForPageDrawn(page, 0, 15_000);
    const first = await getMetrics(page);
    expect(first.docOpens).toBe(1);
    expect(first.activeDocCount).toBe(1);

    await openViaInput(page, docB(), 'f2.pdf');
    // Wait until the second DOC_OPEN has completed in the worker
    await expect.poll(async () => (await getMetrics(page)).docOpens, { timeout: 10_000 }).toBe(2);
    await waitForWorkerIdle(page, 30_000);
    const after = await getMetrics(page);
    test.info().annotations.push({ type: 'activeDocCount', description: String(after.activeDocCount) });
    expect(after.activeDocCount).toBe(1);
  });
});

/** H2a: every tile in each mounted page's viewport window is drawn at `zoom`, and no visible part is white. */
async function expectSharpAt(page: Page, zoom: number) {
  const debug = await getTileDebug(page);
  expect(debug.pages.length).toBeGreaterThan(0);
  for (const p of debug.pages) {
    expect({ pageIndex: p.pageIndex, zoom: p.zoom }).toEqual({ pageIndex: p.pageIndex, zoom });
    expect({ pageIndex: p.pageIndex, missing: p.missing }).toEqual({ pageIndex: p.pageIndex, missing: [] });
  }
  const visible = await visiblePageIndices(page);
  expect(visible.length).toBeGreaterThan(0);
  for (const index of visible) {
    const s = await whiteSamplesInVisiblePart(page, index, 0);
    expect({ index, ...s }).toMatchObject({ index, white: 0 });
  }
}

/**
 * H2a: open `pageCount` pages, jump-scroll through the first half, zoom to 250 %:
 * each phase renders every tile about once (<= 1.1, max 2) and leaves it sharp.
 */
async function expectRendersOncePerTile(page: Page, pageCount: number) {
  test.setTimeout(240_000);
  await page.goto('/');
  await openViaInput(page, createSyntheticPdf({ pageCount, content: true, seed: 7 }), 'h2a.pdf');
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

  test.info().annotations.push({ type: 'tile-stats', description: JSON.stringify({ pageCount, ...phases }) });
  for (const [phase, stats] of Object.entries(phases)) {
    expect(stats.uniqueTiles, phase).toBeGreaterThan(0);
    expect(stats.rendersPerTile, phase).toBeLessThanOrEqual(1.1);
    expect(stats.maxRendersOneTile, phase).toBeLessThanOrEqual(2);
  }
}

test.describe('H2a render pipeline', () => {
  for (const dpr of [1, 2]) {
    test.describe(`DPR ${dpr}`, () => {
      test.use({ deviceScaleFactor: dpr });

      test('each tile is rendered about once, never more than twice, and is sharp after scroll and zoom', async ({
        page,
      }) => {
        await expectRendersOncePerTile(page, 100);
      });
    });
  }

  test('500 pages: each tile is rendered about once, never more than twice, and is sharp after scroll and zoom', async ({
    page,
  }) => {
    // H2a.1: the same check as above with the 500-page file (DPR 1)
    await expectRendersOncePerTile(page, 500);
  });

  test('a tile whose render fails once is drawn without scrolling or zooming [H2a.1]', async ({ page }) => {
    await page.goto('/');
    await openViaInput(page, docA(), 'retry.pdf');
    await expect(toolbarPageCount(page)).toHaveText('/ 3', { timeout: 15_000 });
    expect((await waitForWorkerIdle(page, 30_000)).idle).toBe(true);
    await expectSharpAt(page, 1);
    // One zoom step; its first two tile requests fail (as a worker error would), after
    // the view has settled. Nothing scrolls or zooms afterwards.
    await failNextTiles(page, 2);
    await page.getByTestId('zoom-in-btn').click();
    await expect(page.getByTestId('zoom-display')).not.toHaveText('100%');
    const zoom = Number((await page.getByTestId('zoom-display').textContent())?.replace('%', '')) / 100;
    expect((await waitForWorkerIdle(page, 30_000)).idle).toBe(true);
    await expect
      .poll(async () => (await getTileDebug(page)).pages.flatMap((p) => p.missing), { timeout: 10_000 })
      .toEqual([]);
    await expectSharpAt(page, zoom);
    const scheduler = (await getTileDebug(page)).scheduler;
    test.info().annotations.push({ type: 'scheduler', description: JSON.stringify(scheduler) });
  });

  test('g) opening a 500-page file: no long task over 50 ms [H2]', async ({ page }) => {
    // The file is handed over like a browser does after the user picks it. With
    // Playwright's setInputFiles the change event's task also decodes the whole file
    // inside the page (~100 ms for this file): harness cost, measured in ADR-002.
    test.setTimeout(240_000);
    await installLongTaskObserver(page);
    await page.goto('/');
    await expect(page.getByTestId('file-input')).toBeAttached();
    await chooseFileLikeBrowser(page, createSyntheticPdf({ pageCount: 500, content: true, label: 'G500' }), 'g500.pdf');
    await expect(toolbarPageCount(page)).toHaveText('/ 500', { timeout: 60_000 });
    await waitForPageDrawn(page, 0, 60_000);
    expect((await waitForWorkerIdle(page, 120_000)).idle).toBe(true);
    const t0 = await fileChangeAt(page);
    expect(t0).not.toBeNull();
    const tasks = await longTasksBetween(page, t0!, await now(page));
    const durations = tasks.map((t) => Math.round(t.duration));
    test.info().annotations.push({ type: 'long-tasks-ms', description: JSON.stringify(durations) });
    expect(durations).toEqual([]);
  });
});

test.describe('H2b worker pipeline', () => {
  test('opening a 500-page file sends one page-size request; merging a file sends one more', async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto('/');
    await openViaInput(page, createSyntheticPdf({ pageCount: 500, label: 'SIZES' }), 'sizes.pdf');
    await expect(toolbarPageCount(page)).toHaveText('/ 500', { timeout: 30_000 });
    expect((await waitForWorkerIdle(page, 60_000)).idle).toBe(true);
    const opened = await getMetrics(page);
    test.info().annotations.push({ type: 'requests', description: JSON.stringify(opened.requestsByAction) });
    expect(opened.requestsByAction.DOC_PAGE_SIZES).toBe(1);
    expect(opened.requestsByAction.DOC_PAGE_SIZE).toBeUndefined();

    await page.getByTestId('file-merge-input').setInputFiles({
      name: 'more.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from(docB()),
    });
    await expect(toolbarPageCount(page)).toHaveText('/ 505', { timeout: 30_000 });
    expect((await waitForWorkerIdle(page, 60_000)).idle).toBe(true);
    const merged = await getMetrics(page);
    expect(merged.requestsByAction.DOC_PAGE_SIZES).toBe(2);
    expect(merged.requestsByAction.DOC_PAGE_SIZE).toBeUndefined();
  });
});