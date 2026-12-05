import { afterEach, describe, expect, it, vi } from 'vitest';
import { TileCache } from '../../src/app/viewer/tile-cache';
import { StaleRequestError } from '../../src/shared/errors';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  TileScheduler,
  tileKey,
  type TileListener,
  type TileSendContext,
} from '../../src/app/viewer/tile-scheduler';
import type { PageRenderTileResult } from '../../src/shared/protocol';

/** Phase 1H / H2a: the tile request manager. Every render is a promise the test settles. */

function bitmap(size = 256): ImageBitmap {
  return { width: size, height: size, close: vi.fn() } as unknown as ImageBitmap;
}

/** A fake worker: each render waits until the test resolves or rejects it. */
function fakeWorker() {
  const calls: Array<{
    key: string;
    context: TileSendContext;
    resolve: (b: ImageBitmap) => void;
    reject: (e: unknown) => void;
  }> = [];
  const render = (key: string) => (context: TileSendContext) =>
    new Promise<PageRenderTileResult>((resolve, reject) => {
      calls.push({
        key,
        context,
        resolve: (b) =>
          resolve({
            docId: 'd',
            pageIndex: 0,
            tileX: 0,
            tileY: 0,
            tileW: 256,
            tileH: 256,
            scale: 1,
            generation: 1,
            bitmap: b,
          }),
        reject,
      });
    });
  return { calls, render, keys: () => calls.map((c) => c.key) };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

function listener(): TileListener & { tiles: ImageBitmap[]; errors: unknown[] } {
  const l = {
    tiles: [] as ImageBitmap[],
    errors: [] as unknown[],
    onTile: (b: ImageBitmap) => void l.tiles.push(b),
    onError: (e: unknown) => void l.errors.push(e),
  };
  return l;
}

describe('H2a: TileScheduler', () => {
  it('sends one request per tile key, however often the tile is asked for', async () => {
    const cache = new TileCache();
    const worker = fakeWorker();
    const s = new TileScheduler(cache);
    const a = listener();
    const b = listener();

    s.request({ key: 'k1', render: worker.render('k1') }, a);
    // e.g. the page component re-rendered while the tile was being rendered
    s.request({ key: 'k1', render: worker.render('k1') }, b);
    s.request({ key: 'k1', render: worker.render('k1') }, a);
    expect(worker.keys()).toEqual(['k1']);
    expect(s.stats?.joined).toBe(2);

    const bm = bitmap();
    worker.calls[0]!.resolve(bm);
    await flush();
    expect(a.tiles).toEqual([bm]);
    expect(b.tiles).toEqual([bm]);
    expect(s.pending).toBe(0);

    // Later asks are answered by the cache, not by a new request
    expect(s.cached('k1')).toBe(bm);
    expect(worker.keys()).toEqual(['k1']);
  });

  it('stores the tile in the cache before the listeners draw it', async () => {
    const cache = new TileCache();
    const worker = fakeWorker();
    const onTileRendered = vi.fn();
    const s = new TileScheduler(cache, { onTileRendered });
    const seen: boolean[] = [];
    s.request(
      { key: 'k', render: worker.render('k') },
      { onTile: () => seen.push(cache.has('k')) }
    );
    worker.calls[0]!.resolve(bitmap());
    await flush();
    expect(seen).toEqual([true]);
    expect(onTileRendered).toHaveBeenCalledTimes(1);
  });

  it('keeps at most maxInFlight requests at the worker; the rest wait in order', async () => {
    const worker = fakeWorker();
    const s = new TileScheduler(new TileCache(), { maxInFlight: 2 });
    for (const k of ['a', 'b', 'c', 'd'])
      s.request({ key: k, render: worker.render(k) }, listener());
    expect(worker.keys()).toEqual(['a', 'b']);
    expect(s.pending).toBe(4);

    worker.calls[0]!.resolve(bitmap());
    await flush();
    expect(worker.keys()).toEqual(['a', 'b', 'c']);
    expect(s.sentAndUnfinished).toBe(2);
  });

  it('a tile that leaves the screen before it is sent is never sent and leaves nothing behind', async () => {
    const worker = fakeWorker();
    const s = new TileScheduler(new TileCache(), { maxInFlight: 1 });
    s.request({ key: 'visible', render: worker.render('visible') }, listener());
    const offscreen = s.request({ key: 'gone', render: worker.render('gone') }, listener());
    expect(s.pending).toBe(2);

    offscreen.cancel();
    expect(s.pending).toBe(1); // no memory kept for the cancelled tile
    expect(s.stats?.cancelledBeforeSend).toBe(1);

    worker.calls[0]!.resolve(bitmap());
    await flush();
    expect(worker.keys()).toEqual(['visible']);
    expect(s.pending).toBe(0);
  });

  it('a queued tile stays queued while another listener still wants it', () => {
    const worker = fakeWorker();
    const s = new TileScheduler(new TileCache(), { maxInFlight: 1 });
    s.request({ key: 'busy', render: worker.render('busy') }, listener());
    const t1 = s.request({ key: 'k', render: worker.render('k') }, listener());
    s.request({ key: 'k', render: worker.render('k') }, listener());
    t1.cancel();
    expect(s.pending).toBe(2);
    expect(s.stats?.cancelledBeforeSend).toBe(0);
  });

  it('a tile cancelled while the worker renders it is cached but not drawn', async () => {
    const cache = new TileCache();
    const worker = fakeWorker();
    const s = new TileScheduler(cache);
    const l = listener();
    const ticket = s.request({ key: 'k', render: worker.render('k') }, l);
    ticket.cancel();
    const bm = bitmap();
    worker.calls[0]!.resolve(bm);
    await flush();
    expect(l.tiles).toEqual([]);
    expect(cache.get('k')).toBe(bm);
    expect(bm.close).not.toHaveBeenCalled();
    expect(s.stats?.storedWithoutListener).toBe(1);
  });

  it('after dispose (session ended) late results are closed and never drawn or cached', async () => {
    const cache = new TileCache();
    const worker = fakeWorker();
    const s = new TileScheduler(cache, { maxInFlight: 1 });
    const l = listener();
    s.request({ key: 'sent', render: worker.render('sent') }, l);
    s.request({ key: 'queued', render: worker.render('queued') }, l);
    s.dispose();
    expect(s.pending).toBe(0);

    const late = bitmap();
    worker.calls[0]!.resolve(late);
    await flush();
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(l.tiles).toEqual([]);
    expect(cache.size).toBe(0);
    expect(worker.keys()).toEqual(['sent']); // the queued tile was never sent

    s.request({ key: 'new', render: worker.render('new') }, l);
    expect(worker.keys()).toEqual(['sent']);
  });

  it('a failed render reaches the listener and the tile can be asked for again', async () => {
    const worker = fakeWorker();
    // H2a.1: without retries the first failure is final
    const s = new TileScheduler(new TileCache(), { maxRetries: 0 });
    const l = listener();
    s.request({ key: 'k', render: worker.render('k') }, l);
    worker.calls[0]!.reject(new Error('worker failed'));
    await flush();
    expect(l.errors).toHaveLength(1);
    expect(s.pending).toBe(0);

    s.request({ key: 'k', render: worker.render('k') }, l);
    expect(worker.keys()).toEqual(['k', 'k']);
  });

  it('a tile larger than the whole cache is drawn once and then closed', async () => {
    const cache = new TileCache(1000);
    const worker = fakeWorker();
    const s = new TileScheduler(cache);
    const l = listener();
    s.request({ key: 'big', render: worker.render('big') }, l);
    const bm = bitmap(256);
    worker.calls[0]!.resolve(bm);
    await flush();
    expect(l.tiles).toEqual([bm]);
    expect(bm.close).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(0);
  });

  it('the tile key changes with everything that changes the image', () => {
    const base = {
      sessionId: 1,
      docId: 'd1',
      pageIndex: 3,
      rotation: 0,
      zoom: 1.15,
      dpr: 2,
      pageWidth: 1408,
      pageHeight: 1822,
      col: 1,
      row: 2,
    };
    const key = tileKey(base);
    const variants = [
      { sessionId: 2 },
      { docId: 'd2' },
      { pageIndex: 4 },
      { rotation: 90 },
      { zoom: 1.3 },
      { dpr: 1 },
      { col: 2 },
      { row: 3 },
    ].map((v) => tileKey({ ...base, ...v }));
    expect(new Set([key, ...variants]).size).toBe(9);
    // Float noise in the zoom does not make a new key
    expect(tileKey({ ...base, zoom: 1 + 0.15 })).toBe(tileKey({ ...base, zoom: 1.15 }));
  });
});

describe('H2a.1: TileScheduler retry and timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a tile whose first render fails is rendered again on its own and drawn (no scroll needed)', async () => {
    vi.useFakeTimers();
    const worker = fakeWorker();
    const s = new TileScheduler(new TileCache());
    const l = listener();
    s.request({ key: 'k', render: worker.render('k') }, l);
    worker.calls[0]!.reject(new Error('worker failed'));
    // Nobody calls request() again (the page is not scrolled or zoomed)
    await vi.advanceTimersByTimeAsync(5000);
    expect(worker.keys()).toEqual(['k', 'k']);
    expect(l.errors).toEqual([]);

    const bm = bitmap();
    worker.calls[1]!.resolve(bm);
    await vi.advanceTimersByTimeAsync(0);
    expect(l.tiles).toEqual([bm]);
    expect(l.errors).toEqual([]);
    expect(s.pending).toBe(0);
    expect(s.sentAndUnfinished).toBe(0);
  });

  it('a tile that always fails is retried the set number of times, then given up', async () => {
    vi.useFakeTimers();
    const worker = fakeWorker();
    const s = new TileScheduler(new TileCache(), { maxRetries: 2 });
    const l = listener();
    s.request({ key: 'k', render: worker.render('k') }, l);
    let tries = 0;
    for (let i = 0; i < 10; i++) {
      for (const c of worker.calls.splice(0)) {
        tries++;
        c.reject(new Error(`fail ${i}`));
      }
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(tries).toBe(3); // first try + 2 retries
    expect(s.stats?.retried).toBe(2);
    expect(l.errors).toHaveLength(1);
    expect(s.pending).toBe(0);
    expect(s.sentAndUnfinished).toBe(0);
    expect(vi.getTimerCount()).toBe(0); // nothing left that could try again
  });

  it('a request the worker never answers frees its slot after the timeout', async () => {
    vi.useFakeTimers();
    const worker = fakeWorker();
    const s = new TileScheduler(new TileCache(), { maxInFlight: 1, maxRetries: 0 });
    const stuck = listener();
    s.request({ key: 'stuck', render: worker.render('stuck') }, stuck);
    s.request({ key: 'next', render: worker.render('next') }, listener());
    expect(worker.keys()).toEqual(['stuck']);

    await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS - 1);
    expect(worker.keys()).toEqual(['stuck']);
    await vi.advanceTimersByTimeAsync(1);
    expect(worker.keys()).toEqual(['stuck', 'next']);
    expect(s.sentAndUnfinished).toBe(1);
    expect(stuck.errors).toHaveLength(1);

    // A very late answer is closed and does not free a second slot
    const late = bitmap();
    worker.calls[0]!.resolve(late);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(stuck.tiles).toEqual([]);
    expect(s.sentAndUnfinished).toBe(1);
  });

  it('an answer that arrives after the timeout but before the retry is used (no second render)', async () => {
    vi.useFakeTimers();
    const worker = fakeWorker();
    const s = new TileScheduler(new TileCache(), { requestTimeoutMs: 1000, retryDelayMs: 500 });
    const l = listener();
    s.request({ key: 'k', render: worker.render('k') }, l);
    await vi.advanceTimersByTimeAsync(1100); // timed out, retry due at 1500
    expect(s.sentAndUnfinished).toBe(0);
    const bm = bitmap();
    worker.calls[0]!.resolve(bm);
    await vi.advanceTimersByTimeAsync(5000);
    expect(l.tiles).toEqual([bm]);
    expect(worker.keys()).toEqual(['k']);
    expect(bm.close).not.toHaveBeenCalled();
  });

  it('a tile cancelled while it waits for a retry is not sent again', async () => {
    vi.useFakeTimers();
    const worker = fakeWorker();
    const s = new TileScheduler(new TileCache());
    const ticket = s.request({ key: 'k', render: worker.render('k') }, listener());
    worker.calls[0]!.reject(new Error('worker failed'));
    await vi.advanceTimersByTimeAsync(0);
    ticket.cancel(); // scrolled away before the retry
    await vi.advanceTimersByTimeAsync(10_000);
    expect(worker.keys()).toEqual(['k']);
    expect(s.pending).toBe(0);
  });

  it('queued tiles have no timers: only requests at the worker and one retry timer', async () => {
    vi.useFakeTimers();
    const worker = fakeWorker();
    const s = new TileScheduler(new TileCache(), { maxInFlight: 4 });
    for (let i = 0; i < 50; i++)
      s.request({ key: `k${i}`, render: worker.render(`k${i}`) }, listener());
    expect(worker.keys()).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(4); // one timeout per request at the worker, none for the 46 queued

    // Two failures waiting for a retry share one timer
    worker.calls[0]!.reject(new Error('a'));
    worker.calls[1]!.reject(new Error('b'));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(4 + 1);

    s.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('H2b: TileScheduler priority and generations', () => {
  it('sends tiles on screen before tiles in the viewport margin, and says which is which', async () => {
    const worker = fakeWorker();
    const s = new TileScheduler(new TileCache(), { maxInFlight: 1 });
    s.request({ key: 'busy', render: worker.render('busy') }, listener());
    s.request({ key: 'edge1', render: worker.render('edge1'), isVisible: () => false }, listener());
    s.request({ key: 'edge2', render: worker.render('edge2'), isVisible: () => false }, listener());
    s.request({ key: 'vis', render: worker.render('vis'), isVisible: () => true }, listener());
    for (let i = 0; i < 3; i++) {
      worker.calls[i]!.resolve(bitmap());
      await flush();
    }
    expect(worker.keys()).toEqual(['busy', 'vis', 'edge1', 'edge2']);
    expect(worker.calls.map((c) => c.context.priority)).toEqual([
      'visible',
      'visible',
      'edge',
      'edge',
    ]);
  });

  it('a tile that scrolls on screen while queued is sent as on-screen', () => {
    const worker = fakeWorker();
    const s = new TileScheduler(new TileCache(), { maxInFlight: 1 });
    let onScreen = false;
    s.request({ key: 'busy', render: worker.render('busy') }, listener());
    s.request({ key: 'k', render: worker.render('k'), isVisible: () => onScreen }, listener());
    onScreen = true;
    worker.calls[0]!.resolve(bitmap());
    return flush().then(() => expect(worker.calls[1]!.context.priority).toBe('visible'));
  });

  it('each request carries the generation current when it is sent', async () => {
    const worker = fakeWorker();
    const s = new TileScheduler(new TileCache(), { maxInFlight: 1 });
    s.setGeneration(4);
    s.request({ key: 'a', render: worker.render('a') }, listener());
    s.request({ key: 'b', render: worker.render('b') }, listener());
    s.setGeneration(5); // zoom while 'b' waits here
    worker.calls[0]!.resolve(bitmap());
    await flush();
    expect(worker.calls.map((c) => c.context.generation)).toEqual([4, 5]);
  });

  it('a stale answer is sent again with the current generation while wanted (no retry used, slot freed)', async () => {
    vi.useFakeTimers();
    try {
      const worker = fakeWorker();
      const s = new TileScheduler(new TileCache(), { maxRetries: 0 });
      const l = listener();
      s.setGeneration(1);
      s.request({ key: 'k', render: worker.render('k') }, l);
      s.setGeneration(2); // e.g. a page was deleted: the tile is still on screen
      worker.calls[0]!.reject(new StaleRequestError());
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.keys()).toEqual(['k', 'k']);
      expect(worker.calls[1]!.context.generation).toBe(2);
      expect(s.sentAndUnfinished).toBe(1);
      const bm = bitmap();
      worker.calls[1]!.resolve(bm);
      await vi.advanceTimersByTimeAsync(0);
      expect(l.tiles).toEqual([bm]);
      expect(l.errors).toEqual([]);
      expect(s.stats?.staleResent).toBe(1);
      expect(s.sentAndUnfinished).toBe(0);
      expect(s.pending).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a stale answer for a tile nobody wants any more is forgotten', async () => {
    const worker = fakeWorker();
    const s = new TileScheduler(new TileCache());
    const ticket = s.request({ key: 'k', render: worker.render('k') }, listener());
    ticket.cancel(); // zoomed: the old-zoom tile left the screen
    worker.calls[0]!.reject(new StaleRequestError());
    await flush();
    expect(worker.keys()).toEqual(['k']);
    expect(s.pending).toBe(0);
    expect(s.sentAndUnfinished).toBe(0);
    expect(s.stats?.staleDropped).toBe(1);
  });
});

describe('H2b: tile key', () => {
  it('changes with the displayed page size (edge tiles are cut to it)', () => {
    const base = {
      sessionId: 1,
      docId: 'd',
      pageIndex: 0,
      rotation: 90,
      zoom: 1,
      dpr: 1,
      pageWidth: 792,
      pageHeight: 612,
      col: 3,
      row: 2,
    };
    expect(tileKey({ ...base, pageWidth: 612, pageHeight: 792 })).not.toBe(tileKey(base));
    expect(tileKey({ ...base, rotation: 270 })).not.toBe(tileKey(base));
  });
});
