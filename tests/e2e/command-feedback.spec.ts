import { test, expect } from '@playwright/test';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';
import { openViaInput } from '../helpers/tile-checks';

/** Phase 1H / H4: failures are shown to the user, and the export name follows the file. */

const a4 = (pageCount: number, seed: number) =>
  Buffer.from(createSyntheticPdf({ pageCount, content: true, seed, width: 595, height: 842 }));

test('merging a broken file shows an error toast with its name; a good file in the same choice still merges', async ({
  page,
}) => {
  await page.goto('/');
  await openViaInput(
    page,
    createSyntheticPdf({ pageCount: 3, content: true, seed: 91, width: 842, height: 595 }),
    'a.pdf'
  );
  await expect(page.getByTestId('page-count')).toHaveText('/ 3');

  await page.getByTestId('file-merge-input').setInputFiles([
    {
      name: 'เสีย.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.7 not really a pdf'),
    },
    { name: 'ดี.pdf', mimeType: 'application/pdf', buffer: a4(2, 92) },
  ]);

  const error = page.locator('[data-testid="toast-message"][data-toast-type="error"]');
  await expect(error).toBeVisible();
  await expect(error).toContainText('เสีย.pdf');
  await expect(error).toHaveAttribute('role', 'alert');
  await expect(page.getByTestId('page-count')).toHaveText('/ 5');
});

test('export of "รายงาน.pdf" is offered as "รายงาน_แก้ไข.pdf"', async ({ page }) => {
  await page.addInitScript(() => {
    delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });
  await page.goto('/');
  await openViaInput(
    page,
    createSyntheticPdf({ pageCount: 2, content: true, seed: 93, width: 595, height: 842 }),
    'รายงาน.pdf'
  );
  await expect(page.getByTestId('page-count')).toHaveText('/ 2');

  const download = page.waitForEvent('download');
  await page.getByTestId('export-pdf-btn').click();
  expect((await download).suggestedFilename()).toBe('รายงาน_แก้ไข.pdf');
});

test('export with every page deleted says there is nothing to export', async ({ page }) => {
  await page.goto('/');
  await openViaInput(
    page,
    createSyntheticPdf({ pageCount: 1, content: true, seed: 94, width: 595, height: 842 }),
    'one.pdf'
  );
  await expect(page.getByTestId('page-count')).toHaveText('/ 1');
  await page.getByTestId('thumbnail-item').first().click();
  await page.getByTestId('delete-page-btn').click();
  await page.getByTestId('export-pdf-btn').click();
  await expect(
    page.locator('[data-testid="toast-message"][data-toast-type="warning"]')
  ).toBeVisible();
});

test('export of a file with bookmarks: the warning names the file, not an internal id', async ({
  page,
}) => {
  await page.addInitScript(() => {
    delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });
  await page.goto('/');
  await openViaInput(
    page,
    createSyntheticPdf({
      pageCount: 2,
      content: true,
      seed: 95,
      width: 842,
      height: 595,
      outline: 'บทที่ 1',
    }),
    'คู่มือ.pdf'
  );
  await expect(page.getByTestId('page-count')).toHaveText('/ 2');

  const download = page.waitForEvent('download');
  await page.getByTestId('export-pdf-btn').click();
  await download;
  const banner = page.getByTestId('export-warnings-banner');
  await expect(banner).toContainText('คู่มือ.pdf');
  await expect(banner).not.toContainText('doc_');
});
