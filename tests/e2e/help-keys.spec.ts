import { test, expect, type Page } from '@playwright/test';
import { openBlankPdf } from '../helpers/tile-checks';

/**
 * Phase 1H / H2a.1: F1 and `?` toggle the Help dialog both ways. H1b.1 blocked every
 * shortcut while a dialog is open, which also stopped F1/`?` from closing Help again.
 * Other shortcuts (e.g. Delete) must stay blocked while Help is open.
 */

async function openThreePages(page: Page): Promise<void> {
  await openBlankPdf(page, 3);
  await expect(page.locator('[data-testid="page-container"][data-page-index="0"]')).toBeVisible({
    timeout: 15000,
  });
  await expect(page.getByTestId('page-count')).toHaveText(/3\s*$/);
}

test.describe('H2a.1: Help dialog keys', () => {
  test('F1 opens Help and F1 closes it', async ({ page }) => {
    await openThreePages(page);
    const help = page.getByTestId('help-dialog');
    await page.keyboard.press('F1');
    await expect(help).toBeVisible();
    await page.keyboard.press('F1');
    await expect(help).not.toBeVisible();
  });

  test('? opens Help and ? closes it', async ({ page }) => {
    await openThreePages(page);
    const help = page.getByTestId('help-dialog');
    await page.keyboard.press('?');
    await expect(help).toBeVisible();
    await page.keyboard.press('?');
    await expect(help).not.toBeVisible();
  });

  test('Delete while Help is open does not delete a page', async ({ page }) => {
    await openThreePages(page);
    const help = page.getByTestId('help-dialog');
    const count = page.getByTestId('page-count');
    // H4: Delete works only with the focus in the pages or the thumbnails, so the
    // focus is put there first; it comes back there when Help closes
    await page.locator('[data-testid="page-container"][data-page-index="0"]').click();
    await page.keyboard.press('F1');
    await expect(help).toBeVisible();
    await page.keyboard.press('Delete');
    await page.keyboard.press('Backspace');
    // Give a (wrong) delete time to show up before asserting nothing changed
    await page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    );
    await expect(count).toHaveText(/3\s*$/);
    await expect(help).toBeVisible();

    // The same key does delete once Help is closed (so the check above is meaningful)
    await page.keyboard.press('F1');
    await expect(help).not.toBeVisible();
    await page.keyboard.press('Delete');
    await expect(count).toHaveText(/2\s*$/);
  });
});
