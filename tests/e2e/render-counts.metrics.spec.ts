import { test, expect } from '@playwright/test';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';
import { getRenderCounts, waitForPageDrawn, waitForWorkerIdle } from '../helpers/perf-probe';

/**
 * Phase 1H / H1a performance criterion: while the user scrolls, the toolbar and the
 * thumbnail sidebar re-render only when the current page changes, not on every
 * scroll event or tile render. Uses the render counters of the metrics build.
 */
test('H1a: toolbar and sidebar re-render only when the current page changes during scroll', async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.fail(true, 'Before the H1a refactor the toolbar and sidebar re-render on every scroll event');
  await page.goto('/');
  await page.getByTestId('file-input').setInputFiles({
    name: 'scroll.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(createSyntheticPdf({ pageCount: 100, content: true })),
  });
  await expect(page.locator('[data-testid="page-container"][data-page-index="0"]')).toBeVisible({
    timeout: 15_000,
  });
  await waitForPageDrawn(page, 0, 15_000);
  expect((await waitForWorkerIdle(page, 60_000)).idle).toBe(true);

  const container = page.getByTestId('viewer-container');
  const pageInput = page.getByTestId('page-number-input');
  await container.evaluate((el) => {
    (window as unknown as { __h1aScrollEvents: number }).__h1aScrollEvents = 0;
    el.addEventListener('scroll', () => {
      (window as unknown as { __h1aScrollEvents: number }).__h1aScrollEvents++;
    });
  });
  await getRenderCounts(page, true);

  // 60 small steps of 50 px (about 3.7 pages at 100% zoom); one step never skips a page
  let lastPage = await pageInput.inputValue();
  let pageChanges = 0;
  for (let i = 0; i < 60; i++) {
    await container.evaluate((el) => {
      el.scrollTop += 50;
    });
    await page.waitForTimeout(40);
    const current = await pageInput.inputValue();
    if (current !== lastPage) {
      pageChanges++;
      lastPage = current;
    }
  }
  await waitForWorkerIdle(page, 60_000);
  const renders = await getRenderCounts(page);
  const scrollEvents = await page.evaluate(
    () => (window as unknown as { __h1aScrollEvents: number }).__h1aScrollEvents
  );
  const result = {
    scrollEvents,
    pageChanges,
    toolbar: renders.toolbar ?? 0,
    sidebar: renders.sidebar ?? 0,
    viewport: renders.viewport ?? null,
  };
  console.log(`[H1A-RENDERS] ${JSON.stringify(result)}`);
  test.info().annotations.push({ type: 'renders', description: JSON.stringify(result) });

  expect(pageChanges).toBeGreaterThanOrEqual(3);
  expect(scrollEvents).toBeGreaterThanOrEqual(60);
  expect(result.toolbar).toBeLessThanOrEqual(pageChanges + 1);
  expect(result.sidebar).toBeLessThanOrEqual(pageChanges + 1);
});
