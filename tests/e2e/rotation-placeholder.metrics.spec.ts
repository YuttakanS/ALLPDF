import { test, expect, type Page } from '@playwright/test';
import { createMixedSizePdf, createSyntheticPdf } from '../helpers/synthetic-pdf';
import { waitForWorkerIdle, zoomTo } from '../helpers/perf-probe';
import { openViaInput } from '../helpers/tile-checks';

/**
 * Phase 1H / H3: while the tiles of a turned page are on their way, the page shows its
 * old picture turned (the old canvases under a CSS transform; nothing is copied), and
 * the old canvases go when the new tiles are drawn. The test holds the worker's tile
 * answers back, so what is on screen in between is the placeholder alone.
 */

declare global {
  interface Window {
    __holdTiles: boolean;
    __heldTiles: Array<() => void>;
    __releaseTiles: () => void;
  }
}

/** Tile answers of the worker wait while `window.__holdTiles` is true. */
function holdTileAnswers() {
  const Native = window.Worker;
  window.__holdTiles = false;
  window.__heldTiles = [];
  window.__releaseTiles = () => {
    window.__holdTiles = false;
    for (const run of window.__heldTiles.splice(0)) run();
  };
  window.Worker = class extends Native {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      let handler: ((ev: MessageEvent) => void) | null = null;
      Object.defineProperty(this, 'onmessage', {
        get: () => handler,
        set: (fn: ((ev: MessageEvent) => void) | null) => {
          handler = fn;
        },
      });
      Native.prototype.addEventListener.call(this, 'message', ((ev: MessageEvent) => {
        const run = () => handler?.call(this, ev);
        if (window.__holdTiles && ev.data?.action === 'PAGE_RENDER_TILE')
          window.__heldTiles.push(run);
        else run();
      }) as EventListener);
    }
  };
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

async function geometry(page: Page): Promise<{ page0: Box; view: Box; toasts: Box[] }> {
  return page.evaluate(() => {
    const box = (r: DOMRect) => ({ x: r.left, y: r.top, w: r.width, h: r.height });
    const p = document.querySelector(
      '[data-testid="page-container"][data-page-index="0"]'
    ) as HTMLElement;
    const c = document.querySelector('[data-testid="viewer-container"]') as HTMLElement;
    const cr = c.getBoundingClientRect();
    const toasts = Array.from(document.querySelectorAll('[data-testid="toast-message"]')).map(
      (el) => box(el.getBoundingClientRect())
    );
    return {
      page0: box(p.getBoundingClientRect()),
      view: {
        x: cr.left + c.clientLeft,
        y: cr.top + c.clientTop,
        w: c.clientWidth,
        h: c.clientHeight,
      },
      toasts,
    };
  });
}

/**
 * Page 1 is the page that is turned. Review of H3: the transform depends on the old
 * width and height, so portrait alone would not show a mix-up of the two.
 */
const CASES = [
  {
    name: 'A4 portrait',
    turn: 90,
    doc: () =>
      createSyntheticPdf({ pageCount: 2, content: true, seed: 61, width: 595, height: 842 }),
  },
  {
    name: 'A4 portrait',
    turn: 270,
    doc: () =>
      createSyntheticPdf({ pageCount: 2, content: true, seed: 61, width: 595, height: 842 }),
  },
  {
    name: 'A4 portrait',
    turn: 180,
    doc: () =>
      createSyntheticPdf({ pageCount: 2, content: true, seed: 61, width: 595, height: 842 }),
  },
  {
    name: 'A4 landscape',
    turn: 90,
    doc: () =>
      createSyntheticPdf({ pageCount: 2, content: true, seed: 63, width: 842, height: 595 }),
  },
  {
    name: 'A4 landscape',
    turn: 270,
    doc: () =>
      createSyntheticPdf({ pageCount: 2, content: true, seed: 63, width: 842, height: 595 }),
  },
  {
    name: 'A4 landscape',
    turn: 180,
    doc: () =>
      createSyntheticPdf({ pageCount: 2, content: true, seed: 63, width: 842, height: 595 }),
  },
  {
    name: 'mixed sizes (A5 before A4 landscape)',
    turn: 90,
    doc: () =>
      createMixedSizePdf([
        { pageCount: 1, content: true, seed: 64, width: 420, height: 595 },
        { pageCount: 2, content: true, seed: 65, width: 842, height: 595 },
      ]),
  },
] as const;

for (const { name, turn, doc } of CASES) {
  test(`${name} turned by ${turn}: the old picture, turned, shows until the new tiles are drawn`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1400, height: 1000 });
    await page.addInitScript(holdTileAnswers);
    await page.goto('/');
    await openViaInput(page, doc(), 'turn.pdf');
    await expect(page.getByTestId('page-count')).toHaveText(/\/ [23]$/);
    await zoomTo(page, 130);
    await waitForWorkerIdle(page, 30_000);

    const before = await geometry(page);
    const shotBefore = (await page.screenshot()).toString('base64');

    await page.evaluate(() => (window.__holdTiles = true));
    const button =
      turn === 90 ? 'rotate-cw-btn' : turn === 270 ? 'rotate-ccw-btn' : 'rotate-180-btn';
    await page.getByTestId(button).click();
    await page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    );

    const ghostCanvases = page.locator(
      '[data-testid="page-container"][data-page-index="0"] > div canvas'
    );
    expect(await ghostCanvases.count()).toBeGreaterThan(0);
    const during = await geometry(page);
    const shotDuring = (await page.screenshot()).toString('base64');

    // Each point of the turned page on screen must show the pixel the old page had there
    const result = await page.evaluate(
      async ({ a, b, before, during, turn }) => {
        const decode = async (b64: string) => {
          const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
          const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
          const cv = new OffscreenCanvas(bmp.width, bmp.height);
          const ctx = cv.getContext('2d')!;
          ctx.drawImage(bmp, 0, 0);
          return ctx.getImageData(0, 0, bmp.width, bmp.height);
        };
        const A = await decode(a);
        const B = await decode(b);
        const inBox = (
          x: number,
          y: number,
          r: { x: number; y: number; w: number; h: number },
          pad = 0
        ) => x >= r.x - pad && x < r.x + r.w + pad && y >= r.y - pad && y < r.y + r.h + pad;
        const oldW = Math.round(before.page0.w);
        const oldH = Math.round(before.page0.h);
        let compared = 0;
        let different = 0;
        let ink = 0;
        let first: unknown = null;
        for (let v = 2; v < during.page0.h - 2; v += 3) {
          for (let u = 2; u < during.page0.w - 2; u += 3) {
            // Old page coordinates of the point (u, v) of the turned page
            const ox = turn === 90 ? v : turn === 270 ? oldW - 1 - v : oldW - 1 - u;
            const oy = turn === 90 ? oldH - 1 - u : turn === 270 ? u : oldH - 1 - v;
            const bx = Math.round(during.page0.x) + u;
            const by = Math.round(during.page0.y) + v;
            const ax = Math.round(before.page0.x) + ox;
            const ay = Math.round(before.page0.y) + oy;
            if (!inBox(bx, by, during.view) || !inBox(ax, ay, before.view)) continue;
            if (bx >= B.width || by >= B.height || ax >= A.width || ay >= A.height) continue; // below the window
            // The toast and its shadow lie over the page
            if (
              during.toasts.some((t) => inBox(bx, by, t, 32)) ||
              before.toasts.some((t) => inBox(ax, ay, t, 32))
            )
              continue;
            const ia = (ay * A.width + ax) * 4;
            const ib = (by * B.width + bx) * 4;
            compared++;
            if (A.data[ia]! < 200) ink++;
            if (
              A.data[ia] !== B.data[ib] ||
              A.data[ia + 1] !== B.data[ib + 1] ||
              A.data[ia + 2] !== B.data[ib + 2]
            ) {
              different++;
              first ??= {
                u,
                v,
                was: [A.data[ia], A.data[ia + 1], A.data[ia + 2]],
                is: [B.data[ib], B.data[ib + 1], B.data[ib + 2]],
              };
            }
          }
        }
        return { compared, different, ink, first };
      },
      { a: shotBefore, b: shotDuring, before, during, turn }
    );
    console.log(`[H3] placeholder ${name} turn ${turn}: ${JSON.stringify(result)}`);
    expect(result.compared).toBeGreaterThan(20_000);
    expect(result.ink, 'the compared part holds page content, not only white').toBeGreaterThan(500);
    expect(result.different, JSON.stringify(result.first)).toBe(0);

    // The tiles arrive: the old canvases are removed
    await page.evaluate(() => window.__releaseTiles());
    await waitForWorkerIdle(page, 30_000);
    await expect(ghostCanvases).toHaveCount(0);
    await expect(
      page.locator('[data-testid="page-container"][data-page-index="0"] > div')
    ).toHaveCount(0);
  });
}

/**
 * Phase 1H / H3: the page is on whole device pixels. Centred with translateX(-50%) it
 * sat on a half pixel when the free width was odd (e.g. x = 416.5), and the browser
 * drew the canvas resampled: text on screen was softer than the tiles.
 */
test('A4 at 130 %: the page on screen equals the canvas pixel for pixel (not resampled)', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1400, height: 1000 });
  await page.goto('/');
  await openViaInput(
    page,
    createSyntheticPdf({ pageCount: 2, content: true, seed: 62, width: 595, height: 842 }),
    'sharp.pdf'
  );
  await expect(page.getByTestId('page-count')).toHaveText('/ 2');
  await zoomTo(page, 130);
  await waitForWorkerIdle(page, 30_000);
  // The free width beside the page must be odd, or the test would not test anything
  const g = await geometry(page);
  expect((g.view.w - Math.round(g.page0.w)) % 2).toBe(1);

  const shot = (await page.screenshot()).toString('base64');
  const result = await page.evaluate(
    async ({ b64, view }) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const sc = new OffscreenCanvas(bmp.width, bmp.height);
      const sctx = sc.getContext('2d')!;
      sctx.drawImage(bmp, 0, 0);
      const S = sctx.getImageData(0, 0, bmp.width, bmp.height);
      const pageEl = document.querySelector(
        '[data-testid="page-container"][data-page-index="0"]'
      ) as HTMLElement;
      const r = pageEl.getBoundingClientRect();
      let compared = 0;
      let different = 0;
      let maxDiff = 0;
      let ink = 0;
      for (const cv of Array.from(pageEl.querySelectorAll('canvas'))) {
        const b = cv.getBoundingClientRect();
        const data = cv.getContext('2d')!.getImageData(0, 0, cv.width, cv.height).data;
        const x0 = Math.round(b.left);
        const y0 = Math.round(b.top);
        for (let y = 0; y < cv.height; y++) {
          for (let x = 0; x < cv.width; x++) {
            const sx = x0 + x;
            const sy = y0 + y;
            if (sx < view.x || sx >= view.x + view.w || sy < view.y || sy >= view.y + view.h)
              continue;
            if (sx >= S.width || sy >= S.height) continue;
            const i = (y * cv.width + x) * 4;
            const j = (sy * S.width + sx) * 4;
            compared++;
            if (data[i]! < 200) ink++;
            const d = Math.max(
              Math.abs(data[i]! - S.data[j]!),
              Math.abs(data[i + 1]! - S.data[j + 1]!),
              Math.abs(data[i + 2]! - S.data[j + 2]!)
            );
            if (d > 0) different++;
            if (d > maxDiff) maxDiff = d;
          }
        }
      }
      return { pageX: r.left, compared, different, maxDiff, ink };
    },
    { b64: shot, view: g.view }
  );
  console.log(`[H3] page on screen vs canvas: ${JSON.stringify(result)}`);
  expect(result.compared).toBeGreaterThan(300_000);
  expect(result.ink).toBeGreaterThan(5_000);
  expect(result.different).toBe(0);
});
