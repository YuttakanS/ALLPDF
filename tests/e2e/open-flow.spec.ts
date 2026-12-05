import { test, expect, type Page } from '@playwright/test';
import { th } from '../../src/app/i18n/th';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';

/**
 * Phase 1H / H1b: opening files from the start screen — drop zone, password dialog,
 * error messages. The protected PDF is generated here with MuPDF (no binary fixture).
 * Runs against the production build; the UI language is Thai by default.
 */
const PASSWORD = 'รหัส-Open-2026';
const lockedPdf = () => createSyntheticPdf({ pageCount: 2, content: true, seed: 41, password: PASSWORD });
const plainPdf = (pageCount: number, seed: number) => createSyntheticPdf({ pageCount, content: true, seed });

async function chooseFile(page: Page, name: string, bytes: ArrayBuffer | Uint8Array, mimeType = 'application/pdf') {
  await page.getByTestId('file-input').setInputFiles({ name, mimeType, buffer: Buffer.from(bytes as ArrayBuffer) });
}

/** Dispatches a file drop on `selector`; returns whether the drop's default action was cancelled. */
async function dropFiles(
  page: Page,
  selector: string,
  files: Array<{ name: string; type: string; bytes: ArrayBuffer | Uint8Array }>
): Promise<boolean> {
  const payload = files.map((f) => ({
    name: f.name,
    type: f.type,
    b64: Buffer.from(f.bytes as ArrayBuffer).toString('base64'),
  }));
  return page.evaluate(
    ({ selector, payload }) => {
      const dt = new DataTransfer();
      for (const f of payload) {
        const bytes = Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0));
        dt.items.add(new File([bytes], f.name, { type: f.type }));
      }
      const target = document.querySelector(selector)!;
      for (const type of ['dragenter', 'dragover']) {
        target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
      }
      const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
      target.dispatchEvent(drop);
      return drop.defaultPrevented;
    },
    { selector, payload }
  );
}

const pageCount = (page: Page) => page.getByTestId('page-count');
const dialog = (page: Page) => page.getByRole('dialog', { name: th['password.title'] });

test.describe('H1b: open flow', () => {
  test('protected file: wrong password -> message and retry, right password -> opens', async ({ page }) => {
    const consoleText: string[] = [];
    page.on('console', (m) => consoleText.push(m.text()));
    const chunkRequests: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('PasswordDialog')) chunkRequests.push(r.url());
    });

    await page.goto('/');
    await page.getByTestId('drop-zone').waitFor();
    expect(chunkRequests).toHaveLength(0); // the dialog is not loaded up front

    await chooseFile(page, 'ล็อก.pdf', lockedPdf());
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });
    expect(chunkRequests.length).toBe(1);
    const input = page.getByTestId('password-input');
    await expect(input).toBeFocused();
    await expect(page.getByLabel(th['password.label'], { exact: true })).toBeFocused();
    await expect(dialog(page)).toContainText('ล็อก.pdf');

    await input.fill('wrong password');
    await input.press('Enter');
    await expect(page.getByTestId('password-error')).toHaveText(th['error.WrongPassword']);
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    await expect(input).toHaveValue('');
    await expect(input).toBeFocused();

    await input.fill(PASSWORD);
    await input.press('Enter');
    await expect(pageCount(page)).toHaveText('/ 2', { timeout: 15_000 });
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.getByTestId('doc-manager')).toContainText('ล็อก.pdf');

    // The password is not shown, stored or logged anywhere the page can read
    expect(await page.content()).not.toContain(PASSWORD);
    const storage = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
    expect(storage).not.toContain(PASSWORD);
    expect(consoleText.join('\n')).not.toContain(PASSWORD);
  });

  test('protected file: Escape cancels back to the empty start screen', async ({ page }) => {
    await page.goto('/');
    await chooseFile(page, 'locked.pdf', lockedPdf());
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });

    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.getByTestId('drop-zone')).toBeVisible();
    await expect(page.getByTestId('error-toast')).toHaveCount(0);
  });

  test('protected file while a document is open: Cancel keeps the open document', async ({ page }) => {
    await page.goto('/');
    await chooseFile(page, 'open.pdf', plainPdf(3, 42));
    await expect(pageCount(page)).toHaveText('/ 3', { timeout: 15_000 });

    await chooseFile(page, 'locked.pdf', lockedPdf());
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('password-cancel').click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(pageCount(page)).toHaveText('/ 3');
    await expect(page.getByTestId('doc-manager')).toContainText('open.pdf');
  });

  test('a file dropped while the password dialog is open wins', async ({ page }) => {
    await page.goto('/');
    await chooseFile(page, 'locked.pdf', lockedPdf());
    await expect(dialog(page)).toBeVisible({ timeout: 15_000 });

    // The dialog covers the start screen; the drop goes to the drop zone underneath
    await dropFiles(page, '[data-testid="drop-zone"]', [
      { name: 'dropped.pdf', type: 'application/pdf', bytes: plainPdf(4, 43) },
    ]);
    await expect(pageCount(page)).toHaveText('/ 4', { timeout: 15_000 });
    await expect(dialog(page)).toHaveCount(0);
  });

  test('dropping a file that is not a PDF shows a message and keeps the page', async ({ page }) => {
    await page.goto('/');
    const url = page.url();
    const handled = await dropFiles(page, '[data-testid="drop-zone"]', [
      { name: 'notes.txt', type: 'text/plain', bytes: new TextEncoder().encode('hello') },
    ]);
    expect(handled).toBe(true);
    await expect(page.getByTestId('open-notice')).toHaveText(new RegExp(th['open.notPdf']));
    await expect(page.getByTestId('drop-zone')).toBeVisible();
    expect(page.url()).toBe(url);
  });

  test('a file dropped outside a drop target is blocked, so the browser does not open it', async ({ page }) => {
    await page.goto('/');
    const url = page.url();
    const blocked = await dropFiles(page, 'header', [{ name: 'x.pdf', type: 'application/pdf', bytes: plainPdf(1, 44) }]);
    expect(blocked).toBe(true);
    await expect(page.getByTestId('drop-zone')).toBeVisible();
    expect(page.url()).toBe(url);

    // Same with a document open (drop on the toolbar, which is not a drop target)
    await chooseFile(page, 'open.pdf', plainPdf(2, 45));
    await expect(pageCount(page)).toHaveText('/ 2', { timeout: 15_000 });
    expect(
      await dropFiles(page, 'header', [{ name: 'y.pdf', type: 'application/pdf', bytes: plainPdf(1, 46) }])
    ).toBe(true);
    await expect(pageCount(page)).toHaveText('/ 2');
    expect(page.url()).toBe(url);
  });

  test('several files dropped: the first PDF opens and the others are named in a notice', async ({ page }) => {
    await page.goto('/');
    await dropFiles(page, '[data-testid="drop-zone"]', [
      { name: 'readme.txt', type: 'text/plain', bytes: new TextEncoder().encode('x') },
      { name: 'first.pdf', type: 'application/pdf', bytes: plainPdf(3, 47) },
      { name: 'second.pdf', type: 'application/pdf', bytes: plainPdf(5, 48) },
    ]);
    await expect(pageCount(page)).toHaveText('/ 3', { timeout: 15_000 });
    await expect(page.getByTestId('doc-manager')).toContainText('first.pdf');
    await expect(page.getByTestId('open-notice')).toContainText(
      th['open.extraFilesIgnored'].replace('{name}', 'first.pdf').replace('{count}', '2')
    );
  });

  test('a broken file shows a localized error and keeps the open document', async ({ page }) => {
    await page.goto('/');
    await chooseFile(page, 'good.pdf', plainPdf(3, 49));
    await expect(pageCount(page)).toHaveText('/ 3', { timeout: 15_000 });

    await chooseFile(page, 'broken.pdf', new TextEncoder().encode('this file is not a pdf at all'));
    await expect(page.getByTestId('error-toast')).toHaveText(th['error.CorruptFile'], { timeout: 15_000 });
    await expect(pageCount(page)).toHaveText('/ 3');
  });
});
