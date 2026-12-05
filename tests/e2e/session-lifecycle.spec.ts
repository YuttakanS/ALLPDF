import { test, expect, type Page } from '@playwright/test';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';

/**
 * Phase 1H / H1a: opening a file starts a new session. The sidebar shows the real
 * file name, and edits, selection and undo history of the previous file are gone.
 */
async function openViaInput(page: Page, pageCount: number, name: string, seed: number) {
  await page.getByTestId('file-input').setInputFiles({
    name,
    mimeType: 'application/pdf',
    buffer: Buffer.from(createSyntheticPdf({ pageCount, content: true, seed })),
  });
}

const primaryDocName = (page: Page) =>
  page.getByTestId('doc-manager').locator('[data-testid^="doc-item-"]').first();

test('H1a: a newly opened file starts a fresh session named after the file', async ({ page }) => {
  await page.goto('/');
  await openViaInput(page, 3, 'รายงาน-ก.pdf', 1);
  await expect(page.getByTestId('page-count')).toHaveText('/ 3', { timeout: 15_000 });
  await expect(primaryDocName(page)).toContainText('รายงาน-ก.pdf');

  // Edit the first file: delete the current page, so undo becomes available
  await page.getByTestId('delete-page-btn').click();
  await expect(page.getByTestId('page-count')).toHaveText('/ 2');
  await expect(page.getByTestId('undo-btn')).toBeEnabled();
  const defaultZoom = await page.getByTestId('zoom-display').textContent();
  await page.getByTestId('zoom-in-btn').click();
  await expect(page.getByTestId('zoom-display')).not.toHaveText(defaultZoom ?? '');

  await openViaInput(page, 5, 'second.pdf', 2);
  await expect(page.getByTestId('page-count')).toHaveText('/ 5', { timeout: 15_000 });
  await expect(primaryDocName(page)).toContainText('second.pdf');
  await expect(page.getByTestId('doc-manager').locator('[data-testid^="doc-item-"]')).toHaveCount(
    1
  );
  await expect(page.getByTestId('undo-btn')).toBeDisabled();
  await expect(page.getByTestId('redo-btn')).toBeDisabled();
  await expect(page.getByTestId('page-number-input')).toHaveValue('1');
  await expect(page.getByTestId('zoom-display')).toHaveText(defaultZoom ?? '');
});
