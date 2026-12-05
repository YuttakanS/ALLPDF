import { describe, expect, it, vi } from 'vitest';
import { TileCache } from '../../src/app/viewer/tile-cache';
import { TileScheduler, tileKey, type TileListener } from '../../src/app/viewer/tile-scheduler';
import type { PageRenderTileResult } from '../../src/shared/protocol';

/** Phase 1H / H2a: the tile request manager. Every render is a promise the test settles. */

function bitmap(size = 256): ImageBitmap {
  return { width: size, height: size, close: vi.fn() } as unknown as ImageBitmap;
}

/** A fake worker: each render waits until the test resolves or rejects it. */
function fakeWorker() {
  const calls: Array<{
    key: string;
    resolve: (b: ImageBitmap) => void;
    reject: (e: unknown) => void;
  }> = [];
  const render = (key: string) => () =>
    new Promise<PageRenderTileResult>((resolve, reject) => {
      calls.push({
        key,
        resolve: (b) =>
          resolve({ docId: 'd', pageIndex: 0, tileX: 0, tileY: 0, tileW: 256, tileH: 256, scale: 1, generation: 1, bitmap: b }),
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
    expect(s.stats.joined).toBe(2);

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
    s.request({ key: 'k', render: worker.render('k') }, { onTile: () => seen.push(cache.has('k')) });
    worker.calls[0]!.resolve(bitmap());
    await flush();
    expect(seen).toEqual([true]);
    expect(onTileRendered).toHaveBeenCalledTimes(1);
  });

  it('keeps at most maxInFlight requests at the worker; the rest wait in order', async () => {
    const worker = fakeWorker();
    const s = new TileScheduler(new TileCache(), { maxInFlight: 2 });
    for (const k of ['a', 'b', 'c', 'd']) s.request({ key: k, render: worker.render(k) }, listener());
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
    expect(s.stats.cancelledBeforeSend).toBe(1);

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
    expect(s.stats.cancelledBeforeSend).toBe(0);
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
    expect(s.stats.storedWithoutListener).toBe(1);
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
    const s = new TileScheduler(new TileCache());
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
    const base = { sessionId: 1, docId: 'd1', pageIndex: 3, rotation: 0, zoom: 1.15, dpr: 2, col: 1, row: 2 };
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
