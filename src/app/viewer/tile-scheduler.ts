import { isStaleRequestError } from '../../shared/errors';
import type { PageRenderTileResult, TilePriority } from '../../shared/protocol';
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
 * H2a.1: a failed render is tried again by the scheduler itself (the page does not
 * re-run its effect until scroll or zoom), at most `maxRetries` times with a growing
 * delay, while somebody still wants the tile. A request the worker does not answer
 * within `requestTimeoutMs` counts as failed and frees its slot. Timers: one per
 * request at the worker (at most `maxInFlight`) and one shared retry timer; queued
 * tiles have none.
 *
 * H2b: tiles on screen are sent before tiles in the viewport margin, and the worker
 * gets that priority too. Each request carries the current render generation (set by
 * the session store on zoom and page edits); the worker answers a queued request of an
 * older generation as stale without rendering it. A stale answer is not a failure: the
 * tile is sent again with the current generation if somebody still wants it.
 *
 * The tile key must describe everything that changes the tile image (session,
 * document, page, rotation, zoom, device pixel ratio, tile position); see `tileKey`.
 */

/** What the scheduler adds to a tile request when it sends it */
export interface TileSendContext {
  generation: number;
  priority: TilePriority;
}

export interface TileRequest {
  /** Cache key, from `tileKey` */
  key: string;
  /** Renders the tile (the worker). Called at most once per key at a time. */
  render: (context: TileSendContext) => Promise<PageRenderTileResult>;
  /** Whether the tile is on screen now (else in the viewport margin); asked when sending */
  isVisible?: () => boolean;
}

export interface TileListener {
  /** The tile is in the cache; draw it now (the bitmap stays owned by the cache). */
  onTile: (bitmap: ImageBitmap) => void;
  /** Rendering failed and the retries are used up; the tile may be asked for again later. */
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
  /** Tries after the first failed one (default `DEFAULT_MAX_RETRIES`) */
  maxRetries?: number;
  /** Retry n waits `retryDelayMs * n` after the failure (default `DEFAULT_RETRY_DELAY_MS`) */
  retryDelayMs?: number;
  /** A request not answered after this counts as failed (default `DEFAULT_REQUEST_TIMEOUT_MS`) */
  requestTimeoutMs?: number;
}

/** Counters of the scheduler (tests, metrics build only: `stats` is null in production). */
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
  retried: number;
  timedOut: number;
  lateAnswers: number;
  staleResent: number;
  staleDropped: number;
}

interface Job {
  request: TileRequest;
  listeners: Set<TileListener>;
  /** At the worker now */
  sent: boolean;
  /** Number of the latest try; an answer to an older try is stale */
  attempt: number;
  failures: number;
  /** Not sent again before this time (`Date.now()`), after a failure */
  retryAt: number;
  /** Timeout of the request at the worker */
  timer: ReturnType<typeof setTimeout> | null;
  /** Stale answers so far (a newer generation came while it was queued at the worker) */
  staleAnswers: number;
}

export const DEFAULT_MAX_IN_FLIGHT = 4;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_DELAY_MS = 250;
/**
 * Far above a normal tile render (tens of ms; a few hundred on a slow machine behind
 * other requests), so a slow answer is not mistaken for a lost one and rendered twice.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
/** Stale answers after which a tile counts as failed (a guard: each needs a new generation) */
const MAX_STALE_RESENDS = 3;

function emptyStats(): TileSchedulerStats {
  return {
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
    retried: 0,
    timedOut: 0,
    lateAnswers: 0,
    staleResent: 0,
    staleDropped: 0,
  };
}

/**
 * Cache key of a tile. `zoom` and `dpr` are rounded so that float noise does not
 * create new keys; `rotation` is the page rotation the tile is shown with (H2b: the
 * worker renders it turned, so the image depends on it). H2b: `pageWidth` and
 * `pageHeight` are the displayed page in device pixels; the edge tiles are cut to
 * them, so a page whose size arrives after its first tiles (layout started with the
 * default size) does not reuse stretched edge tiles.
 */
export function tileKey(t: {
  sessionId: number;
  docId: string;
  pageIndex: number;
  rotation: number;
  zoom: number;
  dpr: number;
  pageWidth: number;
  pageHeight: number;
  col: number;
  row: number;
}): string {
  return `s${t.sessionId}|${t.docId}|p${t.pageIndex}|r${t.rotation}|z${t.zoom.toFixed(4)}|d${t.dpr.toFixed(3)}|w${t.pageWidth}x${t.pageHeight}|c${t.col}|${t.row}`;
}

export class TileScheduler {
  private readonly jobs = new Map<string, Job>();
  private inFlight = 0;
  private disposed = false;
  private readonly maxInFlight: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly requestTimeoutMs: number;
  private readonly onTileRendered: (() => void) | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimerAt = Infinity;
  private generation = 1;
  /** H2a.1: counters exist in the metrics build and tests only */
  readonly stats: TileSchedulerStats | null = __ALLPDF_METRICS__ ? emptyStats() : null;

  constructor(
    private readonly cache: TileCache,
    options: TileSchedulerOptions = {}
  ) {
    this.maxInFlight = Math.max(1, options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT);
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
    this.requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.onTileRendered = options.onTileRendered;
    if (__ALLPDF_METRICS__) noteDebugScheduler(this);
  }

  /** Requests waiting here (also for a retry) plus requests at the worker */
  get pending(): number {
    return this.jobs.size;
  }

  get sentAndUnfinished(): number {
    return this.inFlight;
  }

  /** H2b: render generation sent with every request from now on (session store). */
  setGeneration(generation: number): void {
    this.generation = generation;
  }

  /** The cached tile, if any (does not request it). */
  cached(key: string): ImageBitmap | undefined {
    const bitmap = this.cache.get(key);
    if (__ALLPDF_METRICS__ && bitmap) this.count('cacheHits');
    return bitmap;
  }

  /**
   * Asks for a tile that is not in the cache. The listener is called once, after the
   * tile is stored, unless the ticket is cancelled first.
   */
  request(request: TileRequest, listener: TileListener): TileTicket {
    if (__ALLPDF_METRICS__) this.count('requested');
    if (this.disposed) return { cancel: () => undefined };
    let job = this.jobs.get(request.key);
    if (job) {
      if (__ALLPDF_METRICS__) this.count('joined');
    } else {
      job = {
        request,
        listeners: new Set(),
        sent: false,
        attempt: 0,
        failures: 0,
        retryAt: 0,
        timer: null,
        staleAnswers: 0,
      };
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
    for (const job of this.jobs.values()) {
      job.listeners.clear();
      if (job.timer) clearTimeout(job.timer);
      job.timer = null;
    }
    this.jobs.clear();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryTimerAt = Infinity;
  }

  private count(key: keyof TileSchedulerStats): void {
    if (this.stats) this.stats[key]++;
  }

  private cancel(job: Job, listener: TileListener): void {
    if (!job.listeners.delete(listener) || job.listeners.size > 0) return;
    if (!job.sent) {
      // Nobody wants it and the worker is not rendering it (queued, or waiting for a
      // retry): forget it
      if (this.jobs.get(job.request.key) === job) this.jobs.delete(job.request.key);
      if (__ALLPDF_METRICS__) this.count('cancelledBeforeSend');
    } else {
      // Already at the worker: the result will still be cached when it arrives
      if (__ALLPDF_METRICS__) this.count('cancelledInFlight');
    }
  }

  private pump(): void {
    if (this.disposed) return;
    const now = Date.now();
    let nextRetryAt = Infinity;
    let edgeWaiting = false;
    // H2b: first the tiles on screen, then (second pass) the ones in the margin
    for (const job of this.jobs.values()) {
      if (job.sent) continue;
      if (job.retryAt > now) {
        nextRetryAt = Math.min(nextRetryAt, job.retryAt);
        continue;
      }
      if (this.inFlight >= this.maxInFlight) continue; // keep looking for retry times only
      if (job.request.isVisible && !job.request.isVisible()) {
        edgeWaiting = true;
        continue;
      }
      this.send(job, 'visible');
    }
    if (edgeWaiting) {
      for (const job of this.jobs.values()) {
        if (this.inFlight >= this.maxInFlight) break; // a finishing request pumps again
        if (job.sent || job.retryAt > now) continue;
        this.send(job, 'edge');
      }
    }
    if (nextRetryAt < Infinity) this.wakeAt(nextRetryAt, now);
  }

  /** One shared timer for all tiles waiting for a retry */
  private wakeAt(at: number, now: number): void {
    if (this.retryTimer && this.retryTimerAt <= at) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimerAt = at;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.retryTimerAt = Infinity;
      this.pump();
    }, at - now);
  }

  private send(job: Job, priority: TilePriority): void {
    job.sent = true;
    const attempt = ++job.attempt;
    this.inFlight++;
    if (__ALLPDF_METRICS__) this.count(job.failures > 0 ? 'retried' : 'sent');
    job.timer = setTimeout(() => this.timeOut(job, attempt), this.requestTimeoutMs);
    let promise: Promise<PageRenderTileResult>;
    if (__ALLPDF_METRICS__ && takeDebugForcedFailure()) {
      // Fails a moment later, like a worker that fails while rendering (after the view settled)
      promise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('forced tile failure (metrics hook failNextTiles)')), 200)
      );
    } else {
      try {
        promise = job.request.render({ generation: this.generation, priority });
      } catch (err) {
        promise = Promise.reject(err);
      }
    }
    promise.then(
      (res) => this.finish(job, attempt, res, null),
      (err: unknown) => this.finish(job, attempt, null, err)
    );
  }

  /** Frees the slot of a try at the worker (answered or timed out). */
  private release(job: Job): void {
    job.sent = false;
    this.inFlight--;
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
  }

  private timeOut(job: Job, attempt: number): void {
    job.timer = null;
    if (!job.sent || job.attempt !== attempt) return;
    this.release(job);
    if (__ALLPDF_METRICS__) this.count('timedOut');
    this.fail(job, new Error(`tile request not answered within ${this.requestTimeoutMs} ms`));
  }

  private finish(job: Job, attempt: number, res: PageRenderTileResult | null, err: unknown): void {
    const bitmap = res?.bitmap ?? null;
    if (job.attempt !== attempt) {
      // An older try that timed out; a newer try is at the worker
      bitmap?.close();
      return;
    }
    if (job.sent) {
      this.release(job);
    } else {
      // Answer after the timeout, before the retry was sent: still good to use
      if (__ALLPDF_METRICS__) this.count('lateAnswers');
      job.failures = Math.max(0, job.failures - 1);
    }
    const key = job.request.key;
    const current = this.jobs.get(key) === job;

    if (this.disposed || !current) {
      // The session ended (its cache is gone), or the tile was given up / cancelled
      bitmap?.close();
      if (__ALLPDF_METRICS__) this.count('discardedAfterDispose');
      this.pump();
      return;
    }

    if (!bitmap && isStaleRequestError(err)) {
      this.stale(job, err);
      return;
    }

    if (!bitmap) {
      this.fail(job, err ?? new Error('tile without bitmap'));
      return;
    }

    this.jobs.delete(key);
    const stored = this.cache.set(key, bitmap);
    this.onTileRendered?.();
    if (__ALLPDF_METRICS__ && job.listeners.size === 0) this.count('storedWithoutListener');
    for (const l of job.listeners) {
      if (__ALLPDF_METRICS__) this.count('delivered');
      l.onTile(bitmap);
    }
    // A tile larger than the whole cache is not kept: close it once it is drawn
    if (!stored) bitmap.close();
    this.pump();
  }

  /** The worker dropped the request (newer generation): send it again now if still wanted. */
  private stale(job: Job, err: unknown): void {
    job.staleAnswers++;
    if (job.listeners.size === 0) {
      this.jobs.delete(job.request.key);
      if (__ALLPDF_METRICS__) this.count('staleDropped');
      this.pump();
      return;
    }
    if (job.staleAnswers > MAX_STALE_RESENDS) {
      this.fail(job, err);
      return;
    }
    if (__ALLPDF_METRICS__) this.count('staleResent');
    job.retryAt = 0;
    this.pump();
  }

  /** A try failed (error or timeout): retry later while wanted, else tell the listeners. */
  private fail(job: Job, err: unknown): void {
    job.failures++;
    const key = job.request.key;
    if (this.disposed || this.jobs.get(key) !== job) return;
    if (job.listeners.size > 0 && job.failures <= this.maxRetries) {
      job.retryAt = Date.now() + this.retryDelayMs * job.failures;
      this.pump();
      return;
    }
    this.jobs.delete(key);
    if (__ALLPDF_METRICS__) this.count('failed');
    for (const l of job.listeners) l.onError?.(err);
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

export const tileDebugPages: Map<object, () => PageTileDebug> | null = __ALLPDF_METRICS__
  ? new Map()
  : null;

let debugScheduler: TileScheduler | null = null;

function noteDebugScheduler(s: TileScheduler): void {
  debugScheduler = s;
}

/** e2e: the next `n` tile requests fail as if the worker had failed (`failNextTiles(n)`) */
let debugFailNext = 0;

function takeDebugForcedFailure(): boolean {
  if (debugFailNext <= 0) return false;
  debugFailNext--;
  return true;
}

if (__ALLPDF_METRICS__ && typeof window !== 'undefined') {
  const w = window as unknown as { __ALLPDF_DEBUG__?: Record<string, unknown> };
  w.__ALLPDF_DEBUG__ = Object.assign(w.__ALLPDF_DEBUG__ ?? {}, {
    tiles: (reset?: boolean) => {
      const s = debugScheduler;
      const stats = s?.stats ?? null;
      const snapshot = {
        scheduler:
          s && stats ? { ...stats, pending: s.pending, inFlight: s.sentAndUnfinished } : null,
        pages: Array.from(tileDebugPages?.values() ?? [], (f) => f()),
      };
      if (reset && stats)
        for (const k of Object.keys(stats) as Array<keyof TileSchedulerStats>) stats[k] = 0;
      return snapshot;
    },
    failNextTiles: (n: number) => {
      debugFailNext = Math.max(0, Math.floor(n));
    },
  });
}
