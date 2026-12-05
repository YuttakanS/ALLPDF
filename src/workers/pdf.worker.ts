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
  DocPageSizePayload,
  DocPageSizeResult,
  PageRenderThumbnailPayload,
  PageRenderThumbnailResult,
  PageRenderTilePayload,
  PageRenderTileResult,
  WorkerAction,
  WorkerRequestEnvelope,
  WorkerResponseEnvelope,
} from '../shared/protocol';
import { PRIORITY, RequestQueue, type QueueEntry } from './request-queue';
import { StaleRequestError } from '../shared/errors';

let mupdfInstance: typeof MuPdfType | null = null;

async function getMuPdf(): Promise<typeof MuPdfType> {
  if (!mupdfInstance) {
    mupdfInstance = await import('mupdf');
  }
  return mupdfInstance;
}

const DEFAULT_MAX_BYTES = 200 * 1024 * 1024; // 200 MB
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

function metricsTileKey(p: PageRenderTilePayload): string {
  return `${p.docId}|p${p.pageIndex}|x${p.tileX.toFixed(2)}|y${p.tileY.toFixed(2)}|s${p.scale.toFixed(3)}|${p.tileW}x${p.tileH}`;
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

export async function processWorkerRequest(
  request: WorkerRequestEnvelope
): Promise<{ reply: WorkerResponseEnvelope; transfers?: Transferable[] }> {
  const { id, action } = request;

  if (__ALLPDF_METRICS__ && action === 'DEBUG_METRICS') {
    const payload = (request.payload ?? {}) as DebugMetricsPayload;
    return { reply: { id, action, success: true, result: metricsSnapshot(payload.reset === true) } };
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

      case 'DOC_PAGE_SIZE': {
        const payload = request.payload as DocPageSizePayload;
        const doc = activeDocs.get(payload.docId);
        if (!doc) {
          throw new CorruptFileError(`Document ${payload.docId} is not loaded or has been closed.`);
        }

        if (payload.pageIndex < 0 || payload.pageIndex >= doc.countPages()) {
          throw new Error(
            `Page index ${payload.pageIndex} out of bounds (0..${doc.countPages() - 1}).`
          );
        }

        const page = doc.loadPage(payload.pageIndex);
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

        const result: DocPageSizeResult = {
          docId: payload.docId,
          pageIndex: payload.pageIndex,
          size: { width, height, rotate },
        };

        return {
          reply: { id, action, success: true, result },
        };
      }

      case 'PAGE_RENDER_TILE': {
        const payload = request.payload as PageRenderTilePayload;
        const doc = activeDocs.get(payload.docId);
        if (!doc) {
          throw new CorruptFileError(`Document ${payload.docId} is not loaded or has been closed.`);
        }

        if (__ALLPDF_METRICS__) metricsBegin(id);
        const page = doc.loadPage(payload.pageIndex);
        const { tileX, tileY, tileW, tileH, scale, generation } = payload;

        // Compose matrix mapping page coordinates to tile boundaries
        const ctm = mupdf.Matrix.concat(
          mupdf.Matrix.scale(scale, scale),
          mupdf.Matrix.translate(-tileX * scale, -tileY * scale)
        );

        const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, tileW, tileH], true);
        pixmap.clear(255); // default background: opaque white

        const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
        page.run(dev, ctm);
        dev.close();

        const pixels = pixmap.getPixels();

        // Browser context: create ImageBitmap for zero-copy Transferable delivery
        if (typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
          const imgData = new ImageData(
            new Uint8ClampedArray(pixels.buffer as ArrayBuffer, pixels.byteOffset, pixels.byteLength),
            tileW,
            tileH
          );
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
          // Node/headless test fallback: transfer raw byte buffer
          const rawBuffer = (pixels.buffer as ArrayBuffer).slice(
            pixels.byteOffset,
            pixels.byteOffset + pixels.byteLength
          );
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
        const page = doc.loadPage(payload.pageIndex);
        const bounds = page.getBounds(mupdf.Page.CROP_BOX);
        const pW = Math.abs(bounds[2] - bounds[0]);
        const pH = Math.abs(bounds[3] - bounds[1]);

        const maxDim = payload.maxDim ?? 140;
        const scale = maxDim / Math.max(pW, pH);

        const ctm = mupdf.Matrix.scale(scale, scale);
        const pixmap = page.toPixmap(ctm, mupdf.ColorSpace.DeviceRGB, true);
        const thumbW = pixmap.getWidth();
        const thumbH = pixmap.getHeight();
        const pixels = pixmap.getPixels();
        if (__ALLPDF_METRICS__ && metrics) {
          metrics.thumbnailRenders++;
          metrics.thumbnailRenderMsTotal += metricsElapsed(id);
        }

        if (typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
          const imgData = new ImageData(
            new Uint8ClampedArray(pixels.buffer as ArrayBuffer, pixels.byteOffset, pixels.byteLength),
            thumbW,
            thumbH
          );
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
          const rawBuffer = (pixels.buffer as ArrayBuffer).slice(
            pixels.byteOffset,
            pixels.byteOffset + pixels.byteLength
          );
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
            throw new CorruptFileError(`Document ${pageSpec.sourceDocId} is not loaded or has been closed.`);
          }

          // Check for dropped outlines
          if (!inspectedDocIds.has(pageSpec.sourceDocId)) {
            inspectedDocIds.add(pageSpec.sourceDocId);
            try {
              if (srcDoc.loadOutline()) {
                warnings.push({
                  code: 'OUTLINES_DROPPED',
                  messageEn: `Bookmarks/outlines from document ${pageSpec.sourceDocId} were dropped during export`,
                  messageTh: `โครงร่างเอกสาร (Bookmarks) จากเอกสาร ${pageSpec.sourceDocId} ถูกตัดออกในการส่งออก`,
                });
              }
            } catch {
              // ignore
            }
          }

          dstDoc.graftPage(-1, srcDoc, pageSpec.sourcePageIndex);

          if (pageSpec.rotationDelta !== 0) {
            const page = dstDoc.loadPage(dstDoc.countPages() - 1);
            const pageObj = page.getObject();
            const currentRotate = pageObj.get('Rotate')?.valueOf() ?? 0;
            const effectiveRotate =
              ((Number(currentRotate) + pageSpec.rotationDelta) % 360 + 360) % 360;
            pageObj.put('Rotate', dstDoc.newInteger(effectiveRotate));
          }
        }

        const savedBuf = dstDoc.saveToBuffer('');
        const outArray = savedBuf.asUint8Array().slice();
        const outBuffer = outArray.buffer;

        const result: DocExportPagesResult = {
          buffer: outBuffer,
          warnings: warnings.length > 0 ? warnings : undefined,
        };

        return {
          reply: { id, action, success: true, result },
          transfers: [outBuffer],
        };
      }

      case 'DOC_CLOSE': {
        const payload = request.payload as DocClosePayload;
        activeDocs.delete(payload.docId);

        try {
          mupdf.emptyStore();
        } catch {
          // ignore cache clearing error on close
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
      return { value: request, priority: PRIORITY.thumbnail, docId: (request.payload as PageRenderThumbnailPayload).docId };
    case 'DOC_PAGE_SIZE':
      return { value: request, priority: PRIORITY.pageSizes, docId: (request.payload as DocPageSizePayload).docId };
    default:
      return { value: request, priority: PRIORITY.document };
  }
}

function staleReply(request: WorkerRequestEnvelope): WorkerResponseEnvelope {
  return { id: request.id, action: request.action, success: false, error: serializeError(new StaleRequestError()) };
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

export function createWorkerDispatcher(post: ReplyPoster): WorkerDispatcher {
  let inQueueOrRunning = 0;
  const answer: ReplyPoster = (reply, transfers) => {
    inQueueOrRunning--;
    if (__ALLPDF_METRICS__ && metrics) metrics.workerInFlight = Math.max(0, metrics.workerInFlight - 1);
    post(reply, transfers);
  };
  const queue = new RequestQueue<WorkerRequestEnvelope>({
    onDrop: (request) => {
      if (__ALLPDF_METRICS__ && metrics) metrics.staleDropped++;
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
        const { reply, transfers } = await processWorkerRequest(request);
        answer(reply, transfers);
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
        metrics.requestsByAction[request.action] = (metrics.requestsByAction[request.action] ?? 0) + 1;
        metrics.workerInFlight++;
        if (metrics.workerInFlight > metrics.workerInFlightPeak) metrics.workerInFlightPeak = metrics.workerInFlight;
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
