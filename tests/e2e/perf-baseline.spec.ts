import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';
import {
  canvasBytes,
  chooseFileLikeBrowser,
  fileChangeAt,
  getMetrics,
  installLongTaskObserver,
  jsHeapBytes,
  longTasksBetween,
  now,
  tileStats,
  waitForPageDrawn,
  waitForWorkerIdle,
  zoomTo,
  type LongTaskEntry,
} from '../helpers/perf-probe';

/**
 * Phase 1H / H0 performance baseline. Measures only, asserts nothing about the
 * targets (H2 fixes them). Runs in the `perf` Playwright project against the
 * metrics build, after the other projects, one test at a time.
 *
 * Output: one `[H0-PERF]` JSON line per test on stdout and a JSON attachment.
 */
test.describe.configure({ mode: 'serial' });

const IDLE_TIMEOUT_MS = 120_000;

function summarizeLongTasks(tasks: LongTaskEntry[]) {
  return {
    count: tasks.length,
    maxMs: tasks.length ? Math.round(Math.max(...tasks.map((t) => t.duration))) : 0,
    totalBlockingMs: Math.round(tasks.reduce((s, t) => s + Math.max(0, t.duration - 50), 0)),
  };
}

async function report(testInfo: TestInfo, name: string, data: unknown) {
  const json = JSON.stringify({ name, ...((data as object) ?? {}) });
  console.log(`[H0-PERF] ${json}`);
  await testInfo.attach(`${name}.json`, { body: json, contentType: 'application/json' });
}

async function openViaInput(page: Page, buffer: ArrayBuffer, name: string) {
  await page.getByTestId('file-input').setInputFiles({
    name,
    mimeType: 'application/pdf',
    buffer: Buffer.from(buffer),
  });
}

for (const pageCount of [100, 500]) {
  test(`baseline: ${pageCount}-page content PDF (open, scroll, zoom to 400%)`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(600_000);

    const genStart = Date.now();
    const pdf = createSyntheticPdf({ pageCount, content: true, label: `PERF-${pageCount}` });
    const generateMs = Date.now() - genStart;

    await installLongTaskObserver(page);
    await page.goto('/');
    await expect(page.getByTestId('file-input')).toBeAttached();
    await getMetrics(page, true).catch(() => undefined); // worker may not exist yet

    // --- Phase 1: open -> first page --------------------------------------
    await openViaInput(page, pdf, `perf-${pageCount}.pdf`);
    await expect(page.locator('[data-testid="page-container"][data-page-index="0"]')).toBeVisible({
      timeout: 30_000,
    });
    const drawn = await waitForPageDrawn(page, 0, 60_000);
    const t0 = await fileChangeAt(page);
    const openIdle = await waitForWorkerIdle(page, IDLE_TIMEOUT_MS);
    const openEnd = await now(page);
    const openMetrics = await getMetrics(page, true);
    const open = {
      // Long tasks that contain the file <input> change event. Playwright's
      // setInputFiles decodes the file inside the page in that task: harness cost,
      // measured in ADR-002 (97-101 ms of 137-140 ms for 500 pages; app code ~2 ms).
      // The app's own open is in the `open-app-*` results below.
      longTasksAtFileInput: summarizeLongTasks(
        (await longTasksBetween(page, 0, openEnd)).filter(
          (t) => t0 !== null && t.startTime <= t0 && t.startTime + t.duration >= t0
        )
      ),
      // Long tasks that start after the change event, until the worker is idle
      longTasks: summarizeLongTasks(
        (await longTasksBetween(page, t0 ?? 0, openEnd)).filter((t) => t.startTime > (t0 ?? 0))
      ),
      firstTileMs:
        t0 !== null && drawn.firstTileAt !== null ? Math.round(drawn.firstTileAt - t0) : null,
      firstPageCompleteMs:
        t0 !== null && drawn.completeAt !== null ? Math.round(drawn.completeAt - t0) : null,
      idle: openIdle,
      tiles: tileStats(openMetrics),
      activeDocCount: openMetrics.activeDocCount,
    };

    // --- Phase 2: scroll through the whole document ------------------------
    const container = page.getByTestId('viewer-container');
    const scrollStart = await now(page);
    const steps = 20;
    for (let i = 1; i <= steps; i++) {
      await container.evaluate((el, f) => {
        el.scrollTop = (el.scrollHeight - el.clientHeight) * f;
      }, i / steps);
      await page.waitForTimeout(100);
    }
    const scrollInputEnd = await now(page);
    const scrollIdle = await waitForWorkerIdle(page, IDLE_TIMEOUT_MS);
    const scrollEnd = await now(page);
    const scrollMetrics = await getMetrics(page, true);
    const scroll = {
      steps,
      inputMs: Math.round(scrollInputEnd - scrollStart),
      idle: scrollIdle,
      longTasks: summarizeLongTasks(await longTasksBetween(page, scrollStart, scrollEnd)),
      tiles: tileStats(scrollMetrics),
    };

    // --- Phase 3: back to top, then zoom 100% -> 400% ----------------------
    await container.evaluate((el) => {
      el.scrollTop = 0;
    });
    await waitForWorkerIdle(page, IDLE_TIMEOUT_MS);
    await getMetrics(page, true);
    const zoomStart = await now(page);
    const clicks = await zoomTo(page, 400);
    const zoomInputEnd = await now(page);
    const zoomIdle = await waitForWorkerIdle(page, IDLE_TIMEOUT_MS * 2);
    const zoomEnd = await now(page);
    const zoomMetrics = await getMetrics(page, true);
    const canvas = await canvasBytes(page);
    // Toolbar counter "<rendered tiles>: N | <cached>: M" (labels are localized)
    const counterNums = (
      (await page.getByTestId('live-tile-count').innerText()).match(/\d+/g) ?? []
    ).map(Number);
    const zoom = {
      clicks,
      display: await page.getByTestId('zoom-display').innerText(),
      inputMs: Math.round(zoomInputEnd - zoomStart),
      idle: zoomIdle,
      longTasks: summarizeLongTasks(await longTasksBetween(page, zoomStart, zoomEnd)),
      tiles: tileStats(zoomMetrics),
      canvasAt400: canvas,
      toolbarTilesDrawn: counterNums[0] ?? null,
      tileCacheEntries: counterNums[1] ?? null,
      jsHeapBytes: await jsHeapBytes(page),
    };

    await report(testInfo, `baseline-${pageCount}`, {
      pageCount,
      fileBytes: pdf.byteLength,
      generateMs,
      dpr: await page.evaluate(() => window.devicePixelRatio),
      open,
      scroll,
      zoom,
    });

    // Sanity only: the measurement ran on a real document
    expect(open.firstPageCompleteMs).not.toBeNull();
    expect(zoom.display).toBe('400%');
  });
}

test.describe('DPR 2', () => {
  test.use({ deviceScaleFactor: 2 });

  test('baseline: canvas backing store at 400% zoom, DPR 2 (100 pages)', async ({
    page,
  }, testInfo) => {
    test.setTimeout(600_000);
    const pdf = createSyntheticPdf({ pageCount: 100, content: true, label: 'PERF-DPR2' });
    await installLongTaskObserver(page);
    await page.goto('/');
    await openViaInput(page, pdf, 'perf-dpr2.pdf');
    await expect(page.locator('[data-testid="page-container"][data-page-index="0"]')).toBeVisible({
      timeout: 30_000,
    });
    const drawn = await waitForPageDrawn(page, 0, 60_000);
    const t0 = await fileChangeAt(page);
    await waitForWorkerIdle(page, IDLE_TIMEOUT_MS);
    const openTiles = tileStats(await getMetrics(page, true));

    // H2a: scroll through the document as in the DPR 1 test, then back to the top
    const container = page.getByTestId('viewer-container');
    const scrollStart = await now(page);
    for (let i = 1; i <= 20; i++) {
      await container.evaluate((el, f) => {
        el.scrollTop = (el.scrollHeight - el.clientHeight) * f;
      }, i / 20);
      await page.waitForTimeout(100);
    }
    const scrollIdle = await waitForWorkerIdle(page, IDLE_TIMEOUT_MS);
    const scrollEnd = await now(page);
    const scroll = {
      idle: scrollIdle,
      longTasks: summarizeLongTasks(await longTasksBetween(page, scrollStart, scrollEnd)),
      tiles: tileStats(await getMetrics(page, true)),
    };
    await container.evaluate((el) => {
      el.scrollTop = 0;
    });
    await waitForWorkerIdle(page, IDLE_TIMEOUT_MS);
    await getMetrics(page, true);

    const zoomStart = await now(page);
    await zoomTo(page, 400);
    // Canvas backing stores are allocated on mount, no need to wait for tiles
    await page.waitForTimeout(500);
    const canvas = await canvasBytes(page);
    const zoomIdle = await waitForWorkerIdle(page, IDLE_TIMEOUT_MS * 2);
    const zoomEnd = await now(page);
    const zoomMetrics = await getMetrics(page, true);

    await report(testInfo, 'baseline-100-dpr2', {
      pageCount: 100,
      dpr: await page.evaluate(() => window.devicePixelRatio),
      firstPageCompleteMs:
        t0 !== null && drawn.completeAt !== null ? Math.round(drawn.completeAt - t0) : null,
      open: { tiles: openTiles },
      scroll,
      zoom: {
        display: await page.getByTestId('zoom-display').innerText(),
        idle: zoomIdle,
        longTasks: summarizeLongTasks(await longTasksBetween(page, zoomStart, zoomEnd)),
        tiles: tileStats(zoomMetrics),
        canvasAt400: canvas,
        jsHeapBytes: await jsHeapBytes(page),
      },
    });
    expect(await page.getByTestId('zoom-display').innerText()).toBe('400%');
  });
});

// H2a: the app's own open, without Playwright's in-page file decoding (ADR-002)
for (const pageCount of [100, 500]) {
  test(`open-app: ${pageCount} pages, file handed over like a browser`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(300_000);
    const pdf = createSyntheticPdf({ pageCount, content: true, label: `PERF-${pageCount}` });
    await installLongTaskObserver(page);
    await page.goto('/');
    await expect(page.getByTestId('file-input')).toBeAttached();
    await chooseFileLikeBrowser(page, pdf, `perf-app-${pageCount}.pdf`);
    await expect(page.locator('[data-testid="page-container"][data-page-index="0"]')).toBeVisible({
      timeout: 30_000,
    });
    const drawn = await waitForPageDrawn(page, 0, 60_000);
    const t0 = await fileChangeAt(page);
    const idle = await waitForWorkerIdle(page, IDLE_TIMEOUT_MS);
    const end = await now(page);
    await report(testInfo, `open-app-${pageCount}`, {
      pageCount,
      longTasks: summarizeLongTasks(await longTasksBetween(page, t0 ?? 0, end)),
      firstPageCompleteMs:
        t0 !== null && drawn.completeAt !== null ? Math.round(drawn.completeAt - t0) : null,
      idle,
      tiles: tileStats(await getMetrics(page, true)),
    });
    expect(drawn.completeAt).not.toBeNull();
  });
}
