import type { PageRenderTileResult } from '../../shared/protocol';
import type { TileCache } from './tile-cache';

/**
 * Phase 1H / H2a: tile request manager of one session (ADR-002).
 *
 * Measured cause of bug c (ADR-002, part 1): the page component asked the worker for
 * every missing tile each time its effect re-ran, and threw away the results of the
 * earlier run. The effect re-ran on every finished tile, so a tile was rendered up to
 * 19 times. The scheduler owns the requests instead of the component:
 *
 * - one request per tile key: asking again for a tile that is queued or being
 *   rendered adds a listener, it never sends a second request;
 * - a finished tile goes into the tile cache first, then to the listeners that still
 *   want it (they draw it);
 * - at most `maxInFlight` requests are at the worker; the rest wait here, so a tile
 *   that leaves the screen is cancelled before it reaches the worker;
 * - nothing is kept for a tile nobody wants: a cancelled queued tile is removed, and
 *   the scheduler only holds the queue and the requests in flight.
 *
 * The tile key must describe everything that changes the tile image (session,
 * document, page, rotation, zoom, device pixel ratio, tile position); see `tileKey`.
 */

export interface TileRequest {
  /** Cache key, from `tileKey` */
  key: string;
  /** Renders the tile (the worker). Called at most once per key at a time. */
  render: () => Promise<PageRenderTileResult>;
}

export interface TileListener {
  /** The tile is in the cache; draw it now (the bitmap stays owned by the cache). */
  onTile: (bitmap: ImageBitmap) => void;
  /** Rendering failed; the tile may be asked for again later. */
  onError?: (err: unknown) => void;
}

/** A listener's interest in one tile. */
export interface TileTicket {
  cancel: () => void;
}

export interface TileSchedulerOptions {
  /** Requests sent to the worker at the same time (the worker renders one at a time) */
  maxInFlight?: number;
  /** Called once per tile rendered by the worker and stored */
  onTileRendered?: () => void;
}

/** Counters of the scheduler (tests, metrics build). */
export interface TileSchedulerStats {
  requested: number;
  sent: number;
  joined: number;
  cacheHits: number;
  cancelledBeforeSend: number;
  cancelledInFlight: number;
  delivered: number;
  storedWithoutListener: number;
  discardedAfterDispose: number;
  failed: number;
}

interface Job {
  request: TileRequest;
  listeners: Set<TileListener>;
  sent: boolean;
}

export const DEFAULT_MAX_IN_FLIGHT = 4;

/**
 * Cache key of a tile. `zoom` and `dpr` are rounded so that float noise does not
 * create new keys; `rotation` is the page rotation the tile is shown with.
 */
export function tileKey(t: {
  sessionId: number;
  docId: string;
  pageIndex: number;
  rotation: number;
  zoom: number;
  dpr: number;
  col: number;
  row: number;
}): string {
  return `s${t.sessionId}|${t.docId}|p${t.pageIndex}|r${t.rotation}|z${t.zoom.toFixed(4)}|d${t.dpr.toFixed(3)}|c${t.col}|${t.row}`;
}

export class TileScheduler {
  private readonly jobs = new Map<string, Job>();
  private inFlight = 0;
  private disposed = false;
  private readonly maxInFlight: number;
  private readonly onTileRendered: (() => void) | undefined;
  readonly stats: TileSchedulerStats = {
    requested: 0,
    sent: 0,
    joined: 0,
    cacheHits: 0,
    cancelledBeforeSend: 0,
    cancelledInFlight: 0,
    delivered: 0,
    storedWithoutListener: 0,
    discardedAfterDispose: 0,
    failed: 0,
  };

  constructor(
    private readonly cache: TileCache,
    options: TileSchedulerOptions = {}
  ) {
    this.maxInFlight = Math.max(1, options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT);
    this.onTileRendered = options.onTileRendered;
    if (__ALLPDF_METRICS__) noteDebugScheduler(this);
  }

  /** Requests waiting here plus requests at the worker */
  get pending(): number {
    return this.jobs.size;
  }

  get sentAndUnfinished(): number {
    return this.inFlight;
  }

  /** The cached tile, if any (does not request it). */
  cached(key: string): ImageBitmap | undefined {
    const bitmap = this.cache.get(key);
    if (bitmap) this.stats.cacheHits++;
    return bitmap;
  }

  /**
   * Asks for a tile that is not in the cache. The listener is called once, after the
   * tile is stored, unless the ticket is cancelled first.
   */
  request(request: TileRequest, listener: TileListener): TileTicket {
    this.stats.requested++;
    if (this.disposed) return { cancel: () => undefined };
    let job = this.jobs.get(request.key);
    if (job) {
      this.stats.joined++;
    } else {
      job = { request, listeners: new Set(), sent: false };
      this.jobs.set(request.key, job);
    }
    job.listeners.add(listener);
    const owned = job;
    this.pump();
    return { cancel: () => this.cancel(owned, listener) };
  }

  /** Ends the session's requests: queued ones are dropped, late results are closed. */
  dispose(): void {
    this.disposed = true;
    for (const job of this.jobs.values()) job.listeners.clear();
    this.jobs.clear();
  }

  private cancel(job: Job, listener: TileListener): void {
    if (!job.listeners.delete(listener) || job.listeners.size > 0) return;
    if (!job.sent) {
      // Nobody wants it and the worker has not seen it: forget it
      if (this.jobs.get(job.request.key) === job) this.jobs.delete(job.request.key);
      this.stats.cancelledBeforeSend++;
    } else {
      // Already at the worker: the result will still be cached when it arrives
      this.stats.cancelledInFlight++;
    }
  }

  private pump(): void {
    if (this.inFlight >= this.maxInFlight) return;
    for (const job of this.jobs.values()) {
      if (this.inFlight >= this.maxInFlight) return;
      if (!job.sent) this.send(job);
    }
  }

  private send(job: Job): void {
    job.sent = true;
    this.inFlight++;
    this.stats.sent++;
    let promise: Promise<PageRenderTileResult>;
    try {
      promise = job.request.render();
    } catch (err) {
      promise = Promise.reject(err);
    }
    promise.then(
      (res) => this.finish(job, res, null),
      (err: unknown) => this.finish(job, null, err)
    );
  }

  private finish(job: Job, res: PageRenderTileResult | null, err: unknown): void {
    this.inFlight--;
    const key = job.request.key;
    const current = this.jobs.get(key) === job;
    if (current) this.jobs.delete(key);
    const bitmap = res?.bitmap ?? null;

    if (this.disposed || !current) {
      // The session ended (its cache is gone) while the tile was rendered
      bitmap?.close();
      this.stats.discardedAfterDispose++;
      return;
    }

    if (!bitmap) {
      this.stats.failed++;
      for (const l of job.listeners) l.onError?.(err ?? new Error('tile without bitmap'));
      this.pump();
      return;
    }

    const stored = this.cache.set(key, bitmap);
    this.onTileRendered?.();
    if (job.listeners.size === 0) this.stats.storedWithoutListener++;
    for (const l of job.listeners) {
      this.stats.delivered++;
      l.onTile(bitmap);
    }
    // A tile larger than the whole cache is not kept: close it once it is drawn
    if (!stored) bitmap.close();
    this.pump();
  }
}

// ---------------------------------------------------------------------------
// Dev/test instrumentation (metrics build only): `window.__ALLPDF_DEBUG__.tiles()`
// returns the latest session's scheduler counters and, for every mounted page,
// the tiles in its viewport window that are not drawn yet at its current zoom.
// ---------------------------------------------------------------------------

export interface PageTileDebug {
  pageIndex: number;
  zoom: number;
  dpr: number;
  /** Tiles in the page's viewport window */
  wanted: number;
  /** Keys of wanted tiles not drawn on the canvas */
  missing: string[];
}

export const tileDebugPages: Map<object, () => PageTileDebug> | null = __ALLPDF_METRICS__ ? new Map() : null;

let debugScheduler: TileScheduler | null = null;

function noteDebugScheduler(s: TileScheduler): void {
  debugScheduler = s;
}

if (__ALLPDF_METRICS__ && typeof window !== 'undefined') {
  const w = window as unknown as { __ALLPDF_DEBUG__?: Record<string, unknown> };
  w.__ALLPDF_DEBUG__ = Object.assign(w.__ALLPDF_DEBUG__ ?? {}, {
    tiles: (reset?: boolean) => {
      const s = debugScheduler;
      const snapshot = {
        scheduler: s ? { ...s.stats, pending: s.pending, inFlight: s.sentAndUnfinished } : null,
        pages: Array.from(tileDebugPages?.values() ?? [], (f) => f()),
      };
      if (reset && s) for (const k of Object.keys(s.stats) as Array<keyof TileSchedulerStats>) s.stats[k] = 0;
      return snapshot;
    },
  });
}