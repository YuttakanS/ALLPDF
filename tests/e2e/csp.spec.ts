import { test, expect, type Page } from '@playwright/test';
import { createMixedSizePdf, createSyntheticPdf } from '../helpers/synthetic-pdf';
import { openViaInput } from '../helpers/tile-checks';

/**
 * Phase 1H / H5: a whole session (open, zoom, rotate, merge, help, split, export) runs
 * under the Content-Security-Policy of `public/_headers` without a violation, and no
 * request leaves the app's own origin.
 */

const mixed = () =>
  createMixedSizePdf([
    { pageCount: 2, content: true, seed: 111, width: 595, height: 842 },
    { pageCount: 1, content: true, seed: 112, width: 842, height: 595 },
    { pageCount: 1, content: true, seed: 113, width: 420, height: 595 },
  ]);

async function watch(page: Page) {
  const requests: string[] = [];
  page.context().on('request', (r) => requests.push(r.url()));
  const consoleErrors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  await page.addInitScript(() => {
    (window as unknown as { __csp: string[] }).__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      (window as unknown as { __csp: string[] }).__csp.push(
        `${e.violatedDirective} ${e.blockedURI}`
      );
    });
  });
  return { requests, consoleErrors };
}

test('the page is served with the Content-Security-Policy of public/_headers', async ({
  request,
}) => {
  const response = await request.get('/');
  const csp = response.headers()['content-security-policy'] ?? '';
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("connect-src 'self'");
  expect(csp).toContain("object-src 'none'");
  expect(response.headers()['cross-origin-embedder-policy']).toBe('require-corp');
});

test('a whole session: no policy violation and no request to another origin', async ({
  page,
  baseURL,
}) => {
  const { requests, consoleErrors } = await watch(page);
  await page.addInitScript(() => {
    delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });
  await page.goto('/');
  await openViaInput(page, mixed(), 'ผสม.pdf');
  await expect(page.getByTestId('page-count')).toHaveText('/ 4', { timeout: 15_000 });
  await expect(page.getByTestId('cross-origin-isolated-status')).toHaveText('true');

  await page.getByTestId('zoom-in-btn').click();
  await page.getByTestId('rotate-cw-btn').click();
  await page.getByTestId('file-merge-input').setInputFiles({
    name: 'เพิ่ม.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(
      createSyntheticPdf({ pageCount: 2, content: true, seed: 114, width: 842, height: 595 })
    ),
  });
  await expect(page.getByTestId('page-count')).toHaveText('/ 6');

  await page.getByTestId('help-btn').click();
  await expect(page.getByTestId('help-dialog')).toBeVisible();
  await page.keyboard.press('Escape');

  // Split into two files: a zip download
  await page.getByTestId('open-split-btn').click();
  await page.getByTestId('split-range-input').fill('1-3, 4-6');
  const zip = page.waitForEvent('download');
  await page.getByTestId('confirm-split-btn').click();
  expect((await zip).suggestedFilename()).toMatch(/\.zip$/);

  const pdf = page.waitForEvent('download');
  await page.getByTestId('export-pdf-btn').click();
  expect((await pdf).suggestedFilename()).toBe('ผสม_แก้ไข.pdf');
  // The service worker has had time to install and fetch its files
  await page.evaluate(() => navigator.serviceWorker.ready);

  expect(await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).toEqual([]);
  expect(consoleErrors.filter((t) => /Content Security Policy|Refused to/i.test(t))).toEqual([]);

  const origin = new URL(baseURL!).origin;
  const elsewhere = requests.filter(
    (u) => !u.startsWith('blob:') && !u.startsWith('data:') && new URL(u).origin !== origin
  );
  expect(elsewhere).toEqual([]);
  // The check saw the app's real requests (script, worker, WASM)
  expect(requests.some((u) => u.endsWith('.wasm'))).toBe(true);
  expect(requests.length).toBeGreaterThan(5);
});
