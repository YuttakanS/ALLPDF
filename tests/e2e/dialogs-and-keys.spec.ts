import { test, expect, type Page } from '@playwright/test';
import { openViaInput, openBlankPdf } from '../helpers/tile-checks';

/**
 * Phase 1H / H4: the split and help dialogs are modal for the keyboard (Escape, Tab
 * stays inside, focus returns), Delete/Backspace remove a page only while the focus is
 * in the pages or the thumbnails, and the error banner can be closed.
 */

async function openThreePages(page: Page): Promise<void> {
  await openBlankPdf(page, 3);
  await expect(page.locator('[data-testid="page-container"][data-page-index="0"]')).toBeVisible({
    timeout: 15000,
  });
  await expect(page.getByTestId('page-count')).toHaveText(/3\s*$/);
}

const twoFrames = (page: Page) =>
  page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

const focusedTestId = (page: Page) =>
  page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null);

for (const dialog of [
  { name: 'split', open: 'open-split-btn', id: 'split-dialog' },
  { name: 'help', open: 'help-btn', id: 'help-dialog' },
]) {
  test(`${dialog.name} dialog: focus moves in, Tab stays inside, Escape closes, focus returns`, async ({
    page,
  }) => {
    await openThreePages(page);
    const box = page.getByTestId(dialog.id);
    await page.getByTestId(dialog.open).focus();
    await page.keyboard.press('Enter');
    await expect(box).toBeVisible();

    const inside = () =>
      page.evaluate((id) => !!document.activeElement?.closest(`[data-testid="${id}"]`), dialog.id);
    expect(await inside(), 'focus is in the dialog when it opens').toBe(true);

    // More Tab presses than the dialog has controls, both ways: never outside
    for (const key of ['Tab', 'Shift+Tab']) {
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press(key);
        expect(await inside(), `${key} #${i + 1}`).toBe(true);
      }
    }

    await page.keyboard.press('Escape');
    await expect(box).not.toBeVisible();
    expect(await focusedTestId(page), 'focus is back on the button that opened it').toBe(
      dialog.open
    );
    await expect(page.getByTestId('page-count')).toHaveText(/3\s*$/);
  });
}

test('Delete and Backspace remove a page only while the focus is in the pages or the thumbnails', async ({
  page,
}) => {
  await openThreePages(page);
  const count = page.getByTestId('page-count');

  // Focus on a toolbar button: nothing is deleted
  await page.getByTestId('zoom-in-btn').focus();
  await page.keyboard.press('Delete');
  await page.keyboard.press('Backspace');
  await twoFrames(page);
  await expect(count).toHaveText(/3\s*$/);

  // Focus nowhere (the document body): nothing is deleted
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('Delete');
  await twoFrames(page);
  await expect(count).toHaveText(/3\s*$/);

  // A click on a thumbnail puts the focus in the sidebar: Delete removes the page
  await page.getByTestId('thumbnail-item').nth(2).click();
  await page.keyboard.press('Delete');
  await expect(count).toHaveText(/2\s*$/);

  // A click on a page puts the focus in the pages: Backspace removes the page
  await page.locator('[data-testid="page-container"][data-page-index="0"]').click();
  await page.keyboard.press('Backspace');
  await expect(count).toHaveText(/1\s*$/);
});

test('the error banner of a file that cannot be opened has a close button', async ({ page }) => {
  await page.goto('/');
  await openViaInput(
    page,
    new TextEncoder().encode('%PDF-1.7 not really a pdf').buffer as ArrayBuffer,
    'broken.pdf'
  );
  const banner = page.getByTestId('error-toast');
  await expect(banner).toBeVisible({ timeout: 15_000 });
  await expect(banner).toHaveAttribute('role', 'alert');
  await page.getByTestId('error-toast-close').click();
  await expect(banner).toHaveCount(0);
});
