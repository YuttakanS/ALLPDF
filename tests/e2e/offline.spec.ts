import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { createMixedSizePdf } from '../helpers/synthetic-pdf';
import { startStaticServer } from '../helpers/static-server';
import { openViaInput } from '../helpers/tile-checks';

/**
 * Phase 1H / H5: after one visit in which a PDF was opened, the app works with no
 * network: the page loads again, a PDF opens, is drawn and can be exported.
 *
 * The test serves the production build (`dist`) from its own server and stops that
 * server to cut the network. That is stricter than the browser's offline switch: no
 * request of the page, its workers or its service worker can be answered.
 */

const DIST = join(process.cwd(), 'dist');

/** A4 portrait, A4 landscape and A5 in one file */
const mixed = (seed: number) =>
  createMixedSizePdf([
    { pageCount: 1, content: true, seed, width: 595, height: 842 },
    { pageCount: 1, content: true, seed: seed + 1, width: 842, height: 595 },
    { pageCount: 1, content: true, seed: seed + 2, width: 420, height: 595 },
  ]);

async function openAndDraw(page: Page, seed: number, name: string) {
  await openViaInput(page, mixed(seed), name);
  await expect(page.getByTestId('page-count')).toHaveText('/ 3', { timeout: 30_000 });
  // A drawn tile: the first canvas of page 1 has a pixel that is not white
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const cv = document.querySelector(
            '[data-testid="page-container"][data-page-index="0"] canvas'
          ) as HTMLCanvasElement | null;
          if (!cv || cv.width === 0) return false;
          const d = cv
            .getContext('2d')!
            .getImageData(0, 0, cv.width, Math.min(cv.height, 200)).data;
          for (let i = 0; i < d.length; i += 4)
            if (d[i]! < 250 || d[i + 1]! < 250 || d[i + 2]! < 250) return true;
          return false;
        }),
      { timeout: 30_000 }
    )
    .toBe(true);
}

test('first visit, then no network: the app loads, opens a PDF and exports it', async ({
  page,
}) => {
  const server = await startStaticServer(DIST);
  try {
    await page.addInitScript(() => {
      delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    });
    await page.goto(server.url);
    // The service worker is installed and controls the page
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise((r) =>
          navigator.serviceWorker.addEventListener('controllerchange', r, { once: true })
        );
      }
    });
    // The WASM is not fetched at install: 10 MB that a visitor who opens nothing never needs
    expect(server.requests.filter((p) => p.endsWith('.wasm'))).toEqual([]);

    // First use: a PDF is opened (the engine's WASM is fetched now) ...
    await openAndDraw(page, 101, 'ครั้งแรก.pdf');
    // ... and kept for later visits
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            for (const name of await caches.keys()) {
              const keys = await (await caches.open(name)).keys();
              if (keys.some((r) => r.url.endsWith('.wasm'))) return true;
            }
            return false;
          }),
        { timeout: 30_000 }
      )
      .toBe(true);

    // The network goes away
    await server.stop();
    const failed: string[] = [];
    page.on('requestfailed', (r) => failed.push(r.url()));

    await page.reload();
    await expect(page.getByTestId('drop-zone')).toBeVisible({ timeout: 15_000 });
    await openAndDraw(page, 201, 'ออฟไลน์.pdf');

    const download = page.waitForEvent('download');
    await page.getByTestId('export-pdf-btn').click();
    const saved = await download;
    expect(saved.suggestedFilename()).toBe('ออฟไลน์_แก้ไข.pdf');
    const stream = await saved.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    const bytes = Buffer.concat(chunks);
    expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(bytes.byteLength).toBeGreaterThan(1000);
    // Nothing the app needed was missing (the service worker's own update check may fail)
    expect(failed.filter((u) => !u.endsWith('/sw.js'))).toEqual([]);
  } finally {
    await server.stop().catch(() => undefined);
  }
});

test('a PDF opened before the service worker controls the page is still kept for offline use', async ({
  page,
}) => {
  const server = await startStaticServer(DIST);
  try {
    // The service worker's script is held back, so it cannot be ready when the file opens
    const releaseSw = server.hold('/sw.js');
    await page.goto(server.url);
    expect(await page.evaluate(() => navigator.serviceWorker.controller === null)).toBe(true);
    await openAndDraw(page, 301, 'ก่อน.pdf');
    expect(await page.evaluate(() => navigator.serviceWorker.controller === null)).toBe(true);
    expect(server.requests.filter((p) => p.endsWith('.wasm')).length).toBeGreaterThan(0);

    // Now the service worker installs and takes the page
    releaseSw();
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise((r) =>
          navigator.serviceWorker.addEventListener('controllerchange', r, { once: true })
        );
      }
    });
    await expect
      .poll(
        () =>
          page.evaluate(async () =>
            (await (await caches.open('allpdf-wasm')).keys()).map((r) => r.url.split('/').pop())
          ),
        {
          timeout: 30_000,
        }
      )
      .toEqual([expect.stringMatching(/\.wasm$/)]);

    await server.stop();
    await page.reload();
    await expect(page.getByTestId('drop-zone')).toBeVisible({ timeout: 15_000 });
    await openAndDraw(page, 401, 'หลัง.pdf');
  } finally {
    await server.stop().catch(() => undefined);
  }
});
