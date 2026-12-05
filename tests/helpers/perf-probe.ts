import type { Page } from '@playwright/test';
import type { ClientMetricsSnapshot } from '../../src/shared/protocol';

/**
 * Phase 1H / H0 e2e measurement helpers. They need the metrics build
 * (`window.__ALLPDF_DEBUG__`), i.e. the Playwright `metrics`/`perf` projects.
 */

export interface LongTaskEntry {
  startTime: number;
  duration: number;
}

type ProbeWindow = Window & {
  __ALLPDF_DEBUG__?: {
    metrics: (reset?: boolean) => Promise<ClientMetricsSnapshot>;
    renders?: (reset?: boolean) => Record<string, number>;
    tiles?: (reset?: boolean) => TileDebugSnapshot;
    failNextTiles?: (n: number) => void;
  };
  __h0LongTasks?: LongTaskEntry[];
  __h0FileChangeAt?: number;
};

/** Call before `page.goto`: records every long task (> 50 ms) from page start. */
export async function installLongTaskObserver(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as ProbeWindow;
    w.__h0LongTasks = [];
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        w.__h0LongTasks?.push({ startTime: e.startTime, duration: e.duration });
      }
    }).observe({ type: 'longtask', buffered: true });
    // Timestamp of the first file <input> change (start of "open file")
    document.addEventListener(
      'change',
      () => {
        if (w.__h0FileChangeAt === undefined) w.__h0FileChangeAt = performance.now();
      },
      { capture: true }
    );
  });
}

export async function now(page: Page): Promise<number> {
  return page.evaluate(() => performance.now());
}

export async function getMetrics(page: Page, reset = false): Promise<ClientMetricsSnapshot> {
  return page.evaluate(async (r) => {
    const hook = (window as ProbeWindow).__ALLPDF_DEBUG__;
    if (!hook) throw new Error('window.__ALLPDF_DEBUG__ missing: not a metrics build');
    return hook.metrics(r);
  }, reset);
}

/** Component render counts (H1a counters in the metrics build). */
export async function getRenderCounts(page: Page, reset = false): Promise<Record<string, number>> {
  return page.evaluate((r) => {
    const hook = (window as ProbeWindow).__ALLPDF_DEBUG__?.renders;
    if (!hook) throw new Error('window.__ALLPDF_DEBUG__.renders missing: not a metrics build');
    return hook(r);
  }, reset);
}

export interface IdleResult {
  idle: boolean;
  waitedMs: number;
  pendingAtEnd: number;
}

/**
 * Waits until the main-thread worker queue stays empty for `quietMs`.
 * Returns idle=false (does not throw) when `timeoutMs` passes first.
 */
export async function waitForWorkerIdle(
  page: Page,
  timeoutMs: number,
  quietMs = 600
): Promise<IdleResult> {
  const start = Date.now();
  let quietSince: number | null = null;
  let pending = -1;
  while (Date.now() - start < timeoutMs) {
    const m = await getMetrics(page);
    pending = m.clientPending;
    // The DEBUG_METRICS request itself is counted as pending on the client side
    if (pending <= 1) {
      quietSince ??= Date.now();
      if (Date.now() - quietSince >= quietMs) {
        return { idle: true, waitedMs: Date.now() - start, pendingAtEnd: pending };
      }
    } else {
      quietSince = null;
    }
    await page.waitForTimeout(150);
  }
  return { idle: false, waitedMs: Date.now() - start, pendingAtEnd: pending };
}

export async function longTasksBetween(
  page: Page,
  from: number,
  to: number
): Promise<LongTaskEntry[]> {
  return page.evaluate(
    ([a, b]) =>
      ((window as ProbeWindow).__h0LongTasks ?? []).filter(
        (t) => t.startTime + t.duration >= (a as number) && t.startTime <= (b as number)
      ),
    [from, to]
  );
}

export interface TileStats {
  tileRenders: number;
  uniqueTiles: number;
  rendersPerTile: number;
  maxRendersOneTile: number;
  avgRenderMs: number;
  maxRenderMs: number;
  queuePeak: number;
}

export function tileStats(m: ClientMetricsSnapshot): TileStats {
  const counts = Object.values(m.tileRenderCounts);
  const unique = counts.length;
  return {
    tileRenders: m.tileRenders,
    uniqueTiles: unique,
    rendersPerTile: unique === 0 ? 0 : Math.round((m.tileRenders / unique) * 100) / 100,
    maxRendersOneTile: counts.length === 0 ? 0 : Math.max(...counts),
    avgRenderMs:
      m.tileRenders === 0 ? 0 : Math.round((m.tileRenderMsTotal / m.tileRenders) * 10) / 10,
    maxRenderMs: m.tileRenderMsMax,
    queuePeak: m.clientPendingPeak,
  };
}

/**
 * Samples a grid over the on-screen part of a page and counts pure white pixels.
 * Content-mode synthetic pages never contain pure white, so a white sample means
 * "that part of the page has not been drawn". A sample with no canvas under it
 * counts as white (H2b: a page canvas may cover only part of the page).
 * `rotation` is the page rotation; until H2b the canvas was turned with CSS
 * (0 or 180 supported then), since H2b the canvas shows the turned page itself.
 */
export async function whiteSamplesInVisiblePart(
  page: Page,
  pageIndex: number,
  rotation: 0 | 90 | 180 | 270,
  grid = 12
): Promise<{ samples: number; white: number }> {
  return page.evaluate(
    ([idx, rot, n]) => {
      const container = document.querySelector('[data-testid="viewer-container"]') as HTMLElement;
      const pageEl = document.querySelector(
        `[data-testid="page-container"][data-page-index="${idx}"]`
      ) as HTMLElement | null;
      if (!container || !pageEl) return { samples: 0, white: -1 };
      const canvases = Array.from(pageEl.querySelectorAll('canvas'));
      if (canvases.length === 0) return { samples: 0, white: -1 };
      const c = container.getBoundingClientRect();
      const r = pageEl.getBoundingClientRect();
      const left = Math.max(c.left, r.left);
      const right = Math.min(c.right, r.right);
      const top = Math.max(c.top, r.top);
      const bottom = Math.min(c.bottom, r.bottom);
      if (right <= left || bottom <= top) return { samples: 0, white: -1 };
      let white = 0;
      let samples = 0;
      for (let i = 0; i < (n as number); i++) {
        for (let j = 0; j < (n as number); j++) {
          const x = left + ((right - left) * (i + 0.5)) / (n as number);
          const y = top + ((bottom - top) * (j + 0.5)) / (n as number);
          samples++;
          const canvas = canvases.find((cv) => {
            const b = cv.getBoundingClientRect();
            return x >= b.left && x < b.right && y >= b.top && y < b.bottom;
          });
          if (!canvas) {
            white++;
            continue;
          }
          const b = canvas.getBoundingClientRect();
          let cx = ((x - b.left) * canvas.width) / b.width;
          let cy = ((y - b.top) * canvas.height) / b.height;
          // Before H2b: a canvas turned 180 degrees with CSS
          if (rot === 180 && getComputedStyle(canvas).transform !== 'none') {
            cx = canvas.width - cx;
            cy = canvas.height - cy;
          }
          const ctx = canvas.getContext('2d');
          if (!ctx) return { samples: 0, white: -1 };
          const d = ctx.getImageData(Math.floor(cx), Math.floor(cy), 1, 1).data;
          if (d[0] === 255 && d[1] === 255 && d[2] === 255) white++;
        }
      }
      return { samples, white };
    },
    [pageIndex, rotation, grid] as const
  );
}
/** Backing-store bytes of all canvases (RGBA, 4 bytes per pixel). */
export async function canvasBytes(
  page: Page
): Promise<{ pageCanvases: number; pageBytes: number; allBytes: number; largestBytes: number }> {
  return page.evaluate(() => {
    const all = Array.from(document.querySelectorAll('canvas'));
    const pages = Array.from(
      document.querySelectorAll('[data-testid="page-container"] canvas')
    ) as HTMLCanvasElement[];
    const bytes = (cs: HTMLCanvasElement[]) => cs.reduce((s, c) => s + c.width * c.height * 4, 0);
    return {
      pageCanvases: pages.length,
      pageBytes: bytes(pages),
      allBytes: bytes(all),
      largestBytes: pages.reduce((m, c) => Math.max(m, c.width * c.height * 4), 0),
    };
  });
}

export async function jsHeapBytes(page: Page): Promise<number | null> {
  return page.evaluate(() => {
    const mem = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
    return mem ? mem.usedJSHeapSize : null;
  });
}

/** Clicks zoom-in until the zoom display shows `targetPercent`. */
export async function zoomTo(
  page: Page,
  targetPercent: number,
  clickDelayMs = 60
): Promise<number> {
  const display = page.getByTestId('zoom-display');
  let clicks = 0;
  for (let i = 0; i < 40; i++) {
    const text = (await display.innerText()).trim();
    if (parseInt(text, 10) >= targetPercent) break;
    await page.getByTestId('zoom-in-btn').click();
    clicks++;
    if (clickDelayMs > 0) await page.waitForTimeout(clickDelayMs);
  }
  return clicks;
}

/** Waits for the first drawn tile and for the visible part of a page to be fully drawn. */
export async function waitForPageDrawn(
  page: Page,
  pageIndex: number,
  timeoutMs: number
): Promise<{ firstTileAt: number | null; completeAt: number | null }> {
  const start = Date.now();
  let firstTileAt: number | null = null;
  while (Date.now() - start < timeoutMs) {
    const s = await whiteSamplesInVisiblePart(page, pageIndex, 0, 8);
    const t = await now(page);
    if (s.samples > 0 && s.white < s.samples && firstTileAt === null) firstTileAt = t;
    if (s.samples > 0 && s.white === 0) {
      return { firstTileAt: firstTileAt ?? t, completeAt: t };
    }
    await page.waitForTimeout(20);
  }
  return { firstTileAt, completeAt: null };
}

export async function fileChangeAt(page: Page): Promise<number | null> {
  return page.evaluate(() => (window as ProbeWindow).__h0FileChangeAt ?? null);
}

/** H2a: `window.__ALLPDF_DEBUG__.tiles()` of the metrics build */
export interface TileDebugSnapshot {
  scheduler: Record<string, number> | null;
  pages: Array<{ pageIndex: number; zoom: number; dpr: number; wanted: number; missing: string[] }>;
}

export async function getTileDebug(page: Page, reset = false): Promise<TileDebugSnapshot> {
  return page.evaluate((r) => {
    const hook = (window as ProbeWindow).__ALLPDF_DEBUG__?.tiles;
    if (!hook) throw new Error('window.__ALLPDF_DEBUG__.tiles missing: not an H2a metrics build');
    return hook(r);
  }, reset);
}

/** H2a.1: the next `n` tile requests fail as if the worker had failed (metrics build). */
export async function failNextTiles(page: Page, n: number): Promise<void> {
  await page.evaluate((count) => {
    const hook = (window as ProbeWindow).__ALLPDF_DEBUG__?.failNextTiles;
    if (!hook)
      throw new Error('window.__ALLPDF_DEBUG__.failNextTiles missing: not an H2a.1 metrics build');
    hook(count);
  }, n);
}

/** Source page indices of the page containers that overlap the visible viewer area. */
export async function visiblePageIndices(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const c = (
      document.querySelector('[data-testid="viewer-container"]') as HTMLElement
    ).getBoundingClientRect();
    return Array.from(document.querySelectorAll<HTMLElement>('[data-testid="page-container"]'))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.bottom > c.top && r.top < c.bottom;
      })
      .map((el) => Number(el.dataset.pageIndex));
  });
}

/**
 * Hands `bytes` to the file input the way a browser does after the user picked a file:
 * the File is built in the page first (in its own tasks), then set on the input and the
 * change event fires. Playwright's setInputFiles instead builds the File inside the
 * change event's task, which adds ~100 ms of harness work to that task (ADR-002).
 */
export async function chooseFileLikeBrowser(
  page: Page,
  bytes: ArrayBuffer | Uint8Array,
  name: string
): Promise<void> {
  await page.evaluate(
    ([b64, fileName]) => {
      const bin = atob(b64 as string);
      const data = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
      (window as unknown as { __h2aFile: File }).__h2aFile = new File([data], fileName as string, {
        type: 'application/pdf',
      });
    },
    [Buffer.from(bytes as ArrayBuffer).toString('base64'), name] as const
  );
  await page.waitForTimeout(300); // let any GC or task of the File building finish first
  await page.evaluate(() => {
    const input = document.querySelector('[data-testid="file-input"]') as HTMLInputElement;
    const dt = new DataTransfer();
    dt.items.add((window as unknown as { __h2aFile: File }).__h2aFile);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
