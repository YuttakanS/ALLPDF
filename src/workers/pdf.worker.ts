import type * as MuPdfType from 'mupdf';
import {
  CorruptFileError,
  EncryptedNeedsPasswordError,
  TooLargeError,
  WrongPasswordError,
  serializeError,
} from '../shared/errors';
import type {
  DebugMetricsPayload,
  WorkerMetricsSnapshot,
  DocClosePayload,
  DocCloseResult,
  DocExportPagesPayload,
  DocExportPagesResult,
  DocOpenPayload,
  DocOpenResult,
  DocPageSizesPayload,
  DocPageSizesResult,
  PageRenderThumbnailPayload,
  PageRenderThumbnailResult,
  PageRenderTilePayload,
  PageRenderTileResult,
  PageRotation,
  PageSize,
  WorkerAction,
  WorkerRequestEnvelope,
  WorkerResponseEnvelope,
} from '../shared/protocol';
import { PRIORITY, RequestQueue, type QueueEntry } from './request-queue';
import { StaleRequestError } from '../shared/errors';
import { MAX_FILE_BYTES } from '../shared/limits';
import { keepWasmCached } from './wasm-cache';

let mupdfInstance: typeof MuPdfType | null = null;

async function getMuPdf(): Promise<typeof MuPdfType> {
  if (!mupdfInstance) {
    mupdfInstance = await import('mupdf');
    // H5: first use of the engine; keep its WASM for offline use (in a worker of a
    // browser only; not awaited, a document never waits for it)
    if (typeof caches !== 'undefined' && typeof performance?.getEntriesByType === 'function') {
      void keepWasmCached(
        performance.getEntriesByType('resource').map((entry) => entry.name),
        caches
      );
    }
  }
  return mupdfInstance;
}

const DEFAULT_MAX_BYTES = MAX_FILE_BYTES;
const activeDocs = new Map<string, MuPdfType.PDFDocument>();

export function getActiveDocCount(): number {
  return activeDocs.size;
}

// ---------------------------------------------------------------------------
// Dev/test instrumentation (Phase 1H / H0).
// Every use is guarded by the compile-time constant `__ALLPDF_METRICS__`, which
// is `false` in production builds, so the bundler removes this code entirely.
// ---------------------------------------------------------------------------
interface WorkerMetricsState {
  tileRenders: number;
  tileRenderCounts: Map<string, number>;
  tileRenderMsTotal: number;
  tileRenderMsMax: number;
  docOpens: number;
  thumbnailRenders: number;
  thumbnailRenderMsTotal: number;
  workerInFlight: number;
  workerInFlightPeak: number;
  requestsByAction: Partial<Record<WorkerAction, number>>;
  staleDropped: number;
}

function createWorkerMetricsState(): WorkerMetricsState {
  return {
    tileRenders: 0,
    tileRenderCounts: new Map(),
    tileRenderMsTotal: 0,
    tileRenderMsMax: 0,
    docOpens: 0,
    thumbnailRenders: 0,
    thumbnailRenderMsTotal: 0,
    workerInFlight: 0,
    workerInFlightPeak: 0,
    requestsByAction: {},
    staleDropped: 0,
  };
}

const metrics: WorkerMetricsState | null = __ALLPDF_METRICS__ ? createWorkerMetricsState() : null;

const metricsStarts: Map<string, number> | null = __ALLPDF_METRICS__ ? new Map() : null;

function metricsBegin(requestId: string): void {
  metricsStarts?.set(requestId, performance.now());
}

function metricsElapsed(requestId: string): number {
  const start = metricsStarts?.get(requestId);
  metricsStarts?.delete(requestId);
  return start === undefined ? 0 : performance.now() - start;
}

/**
 * The tile a render is for: document, page, rotation, tile origin and scale (zoom x
 * DPR). H2b.1: no pixel size any more. An edge tile asked for before the page size
 * was known has another size than the same tile asked again with the real size, and
 * counting the two as different tiles hid the extra render (Reviewer S1: A4 showed
 * 1.00 renders per tile instead of 1.16).
 */
function metricsTileKey(p: PageRenderTilePayload): string {
  return `${p.docId}|p${p.pageIndex}|r${p.rotation}|x${p.tileX.toFixed(2)}|y${p.tileY.toFixed(2)}|s${p.scale.toFixed(3)}`;
}

function metricsRecordTile(key: string, ms: number): void {
  if (!metrics) return;
  metrics.tileRenders++;
  metrics.tileRenderCounts.set(key, (metrics.tileRenderCounts.get(key) ?? 0) + 1);
  metrics.tileRenderMsTotal += ms;
  if (ms > metrics.tileRenderMsMax) metrics.tileRenderMsMax = ms;
}

function metricsSnapshot(reset: boolean): WorkerMetricsSnapshot {
  const m = metrics ?? createWorkerMetricsState();
  const snapshot: WorkerMetricsSnapshot = {
    activeDocCount: activeDocs.size,
    tileRenders: m.tileRenders,
    tileRenderCounts: Object.fromEntries(m.tileRenderCounts),
    tileRenderMsTotal: Math.round(m.tileRenderMsTotal * 10) / 10,
    tileRenderMsMax: Math.round(m.tileRenderMsMax * 10) / 10,
    docOpens: m.docOpens,
    thumbnailRenders: m.thumbnailRenders,
    thumbnailRenderMsTotal: Math.round(m.thumbnailRenderMsTotal * 10) / 10,
    // H2b: DEBUG_METRICS is answered at once, outside the queue, and not counted here
    workerInFlight: m.workerInFlight,
    workerInFlightPeak: m.workerInFlightPeak,
    openTimingMarks: metricsStarts?.size ?? 0,
    requestsByAction: { ...m.requestsByAction },
    staleDropped: m.staleDropped,
  };
  if (reset && metrics) {
    const inFlight = metrics.workerInFlight;
    Object.assign(metrics, createWorkerMetricsState());
    metrics.workerInFlight = inFlight;
  }
  return snapshot;
}

/**
 * H2b: page space -> displayed page, turned clockwise by `rotation` (on top of the
 * file's /Rotate, which MuPDF already applies) with its top-left corner at 0,0. Exact
 * quarter turns: a matrix from Matrix.rotate(90) has a 6e-17 cosine instead of 0.
 * For rotation 0 and a page whose bounds start at 0,0 (MuPDF puts the crop box
 * there) it is the identity, so unrotated tiles are rendered exactly as before H2b.
 */
export function displayMatrix(bounds: readonly number[], rotation: PageRotation): MuPdfType.Matrix {
  const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = bounds;
  switch (rotation) {
    case 90:
      return [0, 1, -1, 0, y1, -x0];
    case 180:
      return [-1, 0, 0, -1, x1, y1];
    case 270:
      return [0, -1, 1, 0, -y0, x1];
    default:
      return [1, 0, 0, 1, -x0, -y0];
  }
}

/** Size of one page in points (CropBox, the file's /Rotate applied) and its /Rotate. */
function measurePage(
  mupdf: typeof MuPdfType,
  doc: MuPdfType.PDFDocument,
  pageIndex: number
): PageSize {
  const page = doc.loadPage(pageIndex);
  try {
    const bounds = page.getBounds(mupdf.Page.CROP_BOX);
    const width = Math.round(Math.abs(bounds[2] - bounds[0]) * 100) / 100;
    const height = Math.round(Math.abs(bounds[3] - bounds[1]) * 100) / 100;
    let rotate = 0;
    try {
      const rotObj = page.getObject().getInheritable('Rotate');
      if (rotObj && rotObj.isNumber()) {
        rotate = ((rotObj.asNumber() % 360) + 360) % 360;
      }
    } catch {
      rotate = 0;
    }
    return { width, height, rotate };
  } finally {
    page.destroy();
  }
}

/** H2b: time budget of one DOC_PAGE_SIZES slice in the queued worker (ms) */
export const PAGE_SIZES_SLICE_MS = 8;

/**
 * Measures pages of `doc` from `sizes.length` on, until all are measured or `budgetMs`
 * has passed. Returns true when all pages are measured.
 */
function measurePages(
  mupdf: typeof MuPdfType,
  doc: MuPdfType.PDFDocument,
  sizes: PageSize[],
  budgetMs: number
): boolean {
  const count = doc.countPages();
  const start = performance.now();
  while (sizes.length < count) {
    sizes.push(measurePage(mupdf, doc, sizes.length));
    if (sizes.length < count && performance.now() - start >= budgetMs) return false;
  }
  return true;
}

function openDoc(docId: string): MuPdfType.PDFDocument {
  const doc = activeDocs.get(docId);
  if (!doc) throw new CorruptFileError(`Document ${docId} is not loaded or has been closed.`);
  return doc;
}

export async function processWorkerRequest(
  request: WorkerRequestEnvelope
): Promise<{ reply: WorkerResponseEnvelope; transfers?: Transferable[] }> {
  const { id, action } = request;

  if (__ALLPDF_METRICS__ && action === 'DEBUG_METRICS') {
    const payload = (request.payload ?? {}) as DebugMetricsPayload;
    return {
      reply: { id, action, success: true, result: metricsSnapshot(payload.reset === true) },
    };
  }

  try {
    const mupdf = await getMuPdf();

    switch (action) {
      case 'DOC_OPEN': {
        const payload = request.payload as DocOpenPayload;
        const maxBytes = payload.maxBytes ?? DEFAULT_MAX_BYTES;

        if (payload.buffer.byteLength > maxBytes) {
          throw new TooLargeError(payload.buffer.byteLength, maxBytes);
        }

        if (payload.buffer.byteLength < 8) {
          throw new CorruptFileError('File size is too small to contain a valid PDF structure.');
        }

        let doc: MuPdfType.PDFDocument;
        try {
          doc = new mupdf.PDFDocument(payload.buffer);
        } catch (err: unknown) {
          throw new CorruptFileError(err instanceof Error ? err.message : String(err));
        }

        // H5: scripts inside a PDF are never run. Off before anything else is done
        // with the document (MuPDF does not run them unless asked; this makes sure)
        doc.disableJS();

        if (doc.needsPassword()) {
          // H1b: the password dialog retries; free the parsed document on every failed try
          if (!payload.password) {
            doc.destroy();
            throw new EncryptedNeedsPasswordError();
          }
          const authResult = doc.authenticatePassword(payload.password);
          if (authResult === 0) {
            doc.destroy();
            throw new WrongPasswordError();
          }
        }

        activeDocs.set(payload.docId, doc);
        if (__ALLPDF_METRICS__ && metrics) metrics.docOpens++;
        const pageCount = doc.countPages();

        const result: DocOpenResult = {
          docId: payload.docId,
          pageCount,
        };

        return {
          reply: { id, action, success: true, result },
        };
      }

      case 'DOC_PAGE_SIZES': {
        // All pages at once here; the queued worker measures them in slices instead
        const payload = request.payload as DocPageSizesPayload;
        const sizes: PageSize[] = [];
        measurePages(mupdf, openDoc(payload.docId), sizes, Infinity);
        const result: DocPageSizesResult = { docId: payload.docId, sizes };
        return { reply: { id, action, success: true, result } };
      }

      case 'PAGE_RENDER_TILE': {
        const payload = request.payload as PageRenderTilePayload;
        const doc = activeDocs.get(payload.docId);
        if (!doc) {
          throw new CorruptFileError(`Document ${payload.docId} is not loaded or has been closed.`);
        }

        if (__ALLPDF_METRICS__) metricsBegin(id);
        const { tileX, tileY, tileW, tileH, scale, generation } = payload;

        // H2b: the Page, Pixmap and DrawDevice are freed as soon as the pixels are
        // copied out of MuPDF's heap, also when drawing throws (ADR-002 part 2)
        let pixels: Uint8ClampedArray<ArrayBuffer>;
        const page = doc.loadPage(payload.pageIndex);
        try {
          // Page -> displayed page (turned, H2b) -> zoom -> tile origin
          const ctm = mupdf.Matrix.concat(
            displayMatrix(page.getBounds(), payload.rotation),
            mupdf.Matrix.concat(
              mupdf.Matrix.scale(scale, scale),
              mupdf.Matrix.translate(-tileX * scale, -tileY * scale)
            )
          );
          const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, tileW, tileH], true);
          try {
            pixmap.clear(255); // default background: opaque white
            const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
            try {
              page.run(dev, ctm);
              dev.close();
            } finally {
              dev.destroy();
            }
            pixels = new Uint8ClampedArray(pixmap.getPixels());
          } finally {
            pixmap.destroy();
          }
        } finally {
          page.destroy();
        }

        // Browser context: create ImageBitmap for zero-copy Transferable delivery
        if (typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
          const imgData = new ImageData(pixels, tileW, tileH);
          const bitmap = await createImageBitmap(imgData);
          if (__ALLPDF_METRICS__) {
            metricsRecordTile(metricsTileKey(payload), metricsElapsed(id));
          }
          const result: PageRenderTileResult = {
            docId: payload.docId,
            pageIndex: payload.pageIndex,
            tileX,
            tileY,
            tileW,
            tileH,
            scale,
            generation,
            bitmap,
          };
          return {
            reply: { id, action, success: true, result },
            transfers: [bitmap],
          };
        } else {
          // Node/headless test fallback: transfer raw byte buffer (already a copy)
          const rawBuffer = pixels.buffer;
          if (__ALLPDF_METRICS__) {
            metricsRecordTile(metricsTileKey(payload), metricsElapsed(id));
          }
          const result: PageRenderTileResult = {
            docId: payload.docId,
            pageIndex: payload.pageIndex,
            tileX,
            tileY,
            tileW,
            tileH,
            scale,
            generation,
            rawBuffer,
          };
          return {
            reply: { id, action, success: true, result },
            transfers: [rawBuffer],
          };
        }
      }

      case 'PAGE_RENDER_THUMBNAIL': {
        const payload = request.payload as PageRenderThumbnailPayload;
        const doc = activeDocs.get(payload.docId);
        if (!doc) {
          throw new CorruptFileError(`Document ${payload.docId} is not loaded or has been closed.`);
        }

        if (__ALLPDF_METRICS__) metricsBegin(id);
        let thumbW: number;
        let thumbH: number;
        let pixels: Uint8ClampedArray<ArrayBuffer>;
        const page = doc.loadPage(payload.pageIndex);
        try {
          const bounds = page.getBounds(mupdf.Page.CROP_BOX);
          const pW = Math.abs(bounds[2] - bounds[0]);
          const pH = Math.abs(bounds[3] - bounds[1]);

          const maxDim = payload.maxDim ?? 140;
          const scale = maxDim / Math.max(pW, pH);

          const ctm = mupdf.Matrix.scale(scale, scale);
          const pixmap = page.toPixmap(ctm, mupdf.ColorSpace.DeviceRGB, true);
          try {
            thumbW = pixmap.getWidth();
            thumbH = pixmap.getHeight();
            pixels = new Uint8ClampedArray(pixmap.getPixels());
          } finally {
            pixmap.destroy();
          }
        } finally {
          page.destroy();
        }
        if (__ALLPDF_METRICS__ && metrics) {
          metrics.thumbnailRenders++;
          metrics.thumbnailRenderMsTotal += metricsElapsed(id);
        }

        if (typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
          const imgData = new ImageData(pixels, thumbW, thumbH);
          const bitmap = await createImageBitmap(imgData);
          const result: PageRenderThumbnailResult = {
            docId: payload.docId,
            pageIndex: payload.pageIndex,
            width: thumbW,
            height: thumbH,
            bitmap,
          };
          return {
            reply: { id, action, success: true, result },
            transfers: [bitmap],
          };
        } else {
          const rawBuffer = pixels.buffer;
          const result: PageRenderThumbnailResult = {
            docId: payload.docId,
            pageIndex: payload.pageIndex,
            width: thumbW,
            height: thumbH,
            rawBuffer,
          };
          return {
            reply: { id, action, success: true, result },
            transfers: [rawBuffer],
          };
        }
      }

      case 'DOC_EXPORT_PAGES': {
        const payload = request.payload as DocExportPagesPayload;
        const dstDoc = new mupdf.PDFDocument();
        // H2b: the output document and its buffer are freed after use, also on error
        try {
          const warnings: import('../shared/protocol').ExportWarning[] = [];
          const inspectedDocIds = new Set<string>();

          // 1. Preserve document metadata (/Info) from the primary document
          if (payload.pages.length > 0 && payload.pages[0]) {
            const primaryDoc = activeDocs.get(payload.pages[0].sourceDocId);
            if (primaryDoc) {
              try {
                const origInfo = primaryDoc.getTrailer().get('Info');
                if (origInfo && !origInfo.isNull()) {
                  const graftedInfo = dstDoc.graftObject(origInfo);
                  dstDoc.getTrailer().put('Info', graftedInfo);
                }
              } catch {
                // Ignore metadata graft failure if structure is non-standard
              }
            }
          }

          // 2. Graft each page and apply rotation deltas
          for (let i = 0; i < payload.pages.length; i++) {
            const pageSpec = payload.pages[i];
            if (!pageSpec) continue;
            const srcDoc = activeDocs.get(pageSpec.sourceDocId);
            if (!srcDoc) {
              throw new CorruptFileError(
                `Document ${pageSpec.sourceDocId} is not loaded or has been closed.`
              );
            }

            // Check for dropped outlines
            if (!inspectedDocIds.has(pageSpec.sourceDocId)) {
              inspectedDocIds.add(pageSpec.sourceDocId);
              try {
                if (srcDoc.loadOutline()) {
                  // H4: code and document only; the text is made by the app (i18n, file name)
                  warnings.push({ code: 'OUTLINES_DROPPED', docId: pageSpec.sourceDocId });
                }
              } catch {
                // ignore
              }
            }

            dstDoc.graftPage(-1, srcDoc, pageSpec.sourcePageIndex);

            if (pageSpec.rotationDelta !== 0) {
              const page = dstDoc.loadPage(dstDoc.countPages() - 1);
              try {
                const pageObj = page.getObject();
                const currentRotate = pageObj.get('Rotate')?.valueOf() ?? 0;
                const effectiveRotate =
                  (((Number(currentRotate) + pageSpec.rotationDelta) % 360) + 360) % 360;
                pageObj.put('Rotate', dstDoc.newInteger(effectiveRotate));
              } finally {
                page.destroy();
              }
            }
          }

          const savedBuf = dstDoc.saveToBuffer('');
          let outArray: Uint8Array<ArrayBuffer>;
          try {
            outArray = savedBuf.asUint8Array().slice();
          } finally {
            savedBuf.destroy();
          }
          const outBuffer = outArray.buffer;

          const result: DocExportPagesResult = {
            buffer: outBuffer,
            warnings: warnings.length > 0 ? warnings : undefined,
          };

          return {
            reply: { id, action, success: true, result },
            transfers: [outBuffer],
          };
        } finally {
          dstDoc.destroy();
        }
      }

      case 'DOC_CLOSE': {
        const payload = request.payload as DocClosePayload;
        const closing = activeDocs.get(payload.docId);
        activeDocs.delete(payload.docId);

        try {
          mupdf.emptyStore();
        } catch {
          // ignore cache clearing error on close
        }
        // H3: free the document now. Before, it was left to the garbage collector's
        // finalizer, so the WebAssembly heap kept a closed file for an unknown time.
        // The queue runs one request at a time: nothing else is using the document.
        if (closing) {
          try {
            closing.destroy();
          } catch (err) {
            console.error('Failed to free a closed document:', err);
          }
        }

        const result: DocCloseResult = {
          docId: payload.docId,
          closed: true,
        };

        return {
          reply: { id, action, success: true, result },
        };
      }

      default:
        throw new Error(`Unrecognized action: ${action}`);
    }
  } catch (err: unknown) {
    if (__ALLPDF_METRICS__) {
      // A render that throws never reaches metricsElapsed(); drop its start mark
      metricsStarts?.delete(id);
    }
    return {
      reply: {
        id,
        action,
        success: false,
        error: serializeError(err),
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Phase 1H / H2b: request queue (ADR-002, part 2). Requests wait in a priority queue
// and the worker takes the most important one each time it is free (see
// request-queue.ts). Between two requests it yields to the event loop, so messages
// that arrived meanwhile (a tile now on screen, a newer generation) are queued before
// the next pick. Every request gets exactly one answer, also when it is dropped.
// ---------------------------------------------------------------------------

export type ReplyPoster = (reply: WorkerResponseEnvelope, transfers?: Transferable[]) => void;

export interface WorkerDispatcher {
  receive(request: WorkerRequestEnvelope): void;
  /** Requests queued or being handled */
  readonly pending: number;
}

function queueEntry(request: WorkerRequestEnvelope): QueueEntry<WorkerRequestEnvelope> {
  switch (request.action) {
    case 'PAGE_RENDER_TILE': {
      const p = request.payload as PageRenderTilePayload;
      return {
        value: request,
        priority: p.priority === 'visible' ? PRIORITY.visibleTile : PRIORITY.edgeTile,
        docId: p.docId,
        generation: p.generation,
      };
    }
    case 'PAGE_RENDER_THUMBNAIL':
      return {
        value: request,
        priority: PRIORITY.thumbnail,
        docId: (request.payload as PageRenderThumbnailPayload).docId,
      };
    case 'DOC_PAGE_SIZES':
      return {
        value: request,
        priority: PRIORITY.pageSizes,
        docId: (request.payload as DocPageSizesPayload).docId,
      };
    default:
      return { value: request, priority: PRIORITY.document };
  }
}

function staleReply(request: WorkerRequestEnvelope): WorkerResponseEnvelope {
  return {
    id: request.id,
    action: request.action,
    success: false,
    error: serializeError(new StaleRequestError()),
  };
}

/** Resolves after the event loop has run once (messages that arrived are dispatched). */
function createYield(): () => Promise<void> {
  if (typeof MessageChannel === 'undefined') return () => new Promise((r) => setTimeout(r, 0));
  const channel = new MessageChannel();
  const waiting: Array<() => void> = [];
  channel.port1.onmessage = () => waiting.shift()?.();
  // Node (unit tests): an open port must not keep the process alive
  (channel.port1 as unknown as { unref?: () => void }).unref?.();
  return () =>
    new Promise<void>((resolve) => {
      waiting.push(resolve);
      channel.port2.postMessage(null);
    });
}

/**
 * One slice of a queued DOC_PAGE_SIZES request (H2b): measures pages for at most
 * PAGE_SIZES_SLICE_MS, so on-screen tiles that arrive meanwhile are not held up by a
 * long document. Returns the answer, or null when pages are left (the request goes
 * back into the queue; `progress` keeps the sizes measured so far).
 */
async function pageSizesSlice(
  request: WorkerRequestEnvelope,
  progress: Map<string, PageSize[]>,
  budgetMs: number
): Promise<WorkerResponseEnvelope | null> {
  const { id, action } = request;
  try {
    const mupdf = await getMuPdf();
    const payload = request.payload as DocPageSizesPayload;
    const doc = openDoc(payload.docId);
    const sizes = progress.get(id) ?? [];
    if (!measurePages(mupdf, doc, sizes, budgetMs)) {
      progress.set(id, sizes);
      return null;
    }
    progress.delete(id);
    const result: DocPageSizesResult = { docId: payload.docId, sizes };
    return { id, action, success: true, result };
  } catch (err: unknown) {
    progress.delete(id);
    return { id, action, success: false, error: serializeError(err) };
  }
}

export interface WorkerDispatcherOptions {
  /** Time budget of one DOC_PAGE_SIZES slice (default PAGE_SIZES_SLICE_MS) */
  pageSizesSliceMs?: number;
}

export function createWorkerDispatcher(
  post: ReplyPoster,
  options: WorkerDispatcherOptions = {}
): WorkerDispatcher {
  const sliceMs = options.pageSizesSliceMs ?? PAGE_SIZES_SLICE_MS;
  let inQueueOrRunning = 0;
  const sizesProgress = new Map<string, PageSize[]>();
  const answer: ReplyPoster = (reply, transfers) => {
    inQueueOrRunning--;
    if (__ALLPDF_METRICS__ && metrics)
      metrics.workerInFlight = Math.max(0, metrics.workerInFlight - 1);
    // H2b.1 (Reviewer N1): a reply that cannot be posted (e.g. a transfer the browser
    // refuses) is answered with the error instead, and the queue goes on. Before, the
    // throw left drain(): that request never got an answer and the queue stopped until
    // the next message arrived.
    try {
      post(reply, transfers);
    } catch (err) {
      // A bitmap that was not handed over would stay allocated until GC (Reviewer N4)
      for (const t of transfers ?? []) {
        if (typeof ImageBitmap !== 'undefined' && t instanceof ImageBitmap) t.close();
      }
      try {
        post({ id: reply.id, action: reply.action, success: false, error: serializeError(err) });
      } catch (again) {
        console.error('Worker could not post a reply:', again);
      }
    }
  };
  const queue = new RequestQueue<WorkerRequestEnvelope>({
    onDrop: (request) => {
      if (__ALLPDF_METRICS__ && metrics) metrics.staleDropped++;
      sizesProgress.delete(request.id);
      answer(staleReply(request));
    },
  });
  const yieldToEvents = createYield();
  let running = false;

  async function drain(): Promise<void> {
    running = true;
    try {
      for (;;) {
        const request = queue.shift();
        if (!request) break;
        if (request.action === 'DOC_PAGE_SIZES') {
          const reply = await pageSizesSlice(request, sizesProgress, sliceMs);
          if (reply) answer(reply);
          else queue.push(queueEntry(request)); // more pages: after what came in meanwhile
        } else {
          const { reply, transfers } = await processWorkerRequest(request);
          answer(reply, transfers);
          // Work of the closed document queued since (e.g. the rest of its page sizes)
          if (request.action === 'DOC_CLOSE')
            queue.dropDocument((request.payload as DocClosePayload).docId);
        }
        // Let messages that arrived meanwhile into the queue before the next pick
        await yieldToEvents();
      }
    } finally {
      running = false;
    }
  }

  return {
    get pending() {
      return inQueueOrRunning;
    },
    receive(request: WorkerRequestEnvelope): void {
      if (__ALLPDF_METRICS__ && request.action === 'DEBUG_METRICS') {
        // Answered at once: probes must not wait behind the work they measure
        void processWorkerRequest(request).then(({ reply }) => post(reply));
        return;
      }
      inQueueOrRunning++;
      if (__ALLPDF_METRICS__ && metrics) {
        metrics.requestsByAction[request.action] =
          (metrics.requestsByAction[request.action] ?? 0) + 1;
        metrics.workerInFlight++;
        if (metrics.workerInFlight > metrics.workerInFlightPeak)
          metrics.workerInFlightPeak = metrics.workerInFlight;
      }
      if (request.action === 'DOC_CLOSE') {
        // Queued work of a closing document is answered as stale, not done
        queue.dropDocument((request.payload as DocClosePayload).docId);
      }
      queue.push(queueEntry(request));
      if (!running) void drain();
    },
  };
}

// In standard Web Worker context, wire onmessage listener synchronously
if (typeof self !== 'undefined' && 'addEventListener' in self) {
  const dispatcher = createWorkerDispatcher((reply, transfers) => {
    if (transfers && transfers.length > 0) {
      self.postMessage(reply, transfers);
    } else {
      self.postMessage(reply);
    }
  });
  self.addEventListener('message', (event: MessageEvent<WorkerRequestEnvelope>) => {
    dispatcher.receive(event.data);
  });
}
