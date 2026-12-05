import type { SerializedPdfError } from './errors';

export interface PageSize {
  /** Width in points (1/72 inch), honoring CropBox and /Rotate */
  width: number;
  /** Height in points (1/72 inch), honoring CropBox and /Rotate */
  height: number;
  /** Normalized page rotation in degrees (0, 90, 180, 270) */
  rotate: number;
}


export interface DocOpenPayload {
  docId: string;
  buffer: ArrayBuffer;
  password?: string;
  maxBytes?: number;
}

export interface DocOpenResult {
  docId: string;
  pageCount: number;
}

export interface DocPageSizePayload {
  docId: string;
  pageIndex: number;
}

export interface DocPageSizeResult {
  docId: string;
  pageIndex: number;
  size: PageSize;
}

/** Phase 1H / H2b: every page size of a document in one request */
export interface DocPageSizesPayload {
  docId: string;
}

export interface DocPageSizesResult {
  docId: string;
  /** One entry per page, in page order */
  sizes: PageSize[];
}

export interface DocClosePayload {
  docId: string;
}

export interface DocCloseResult {
  docId: string;
  closed: boolean;
}

/** Phase 1H / H2b: tiles on screen are rendered before tiles in the viewport margin */
export type TilePriority = 'visible' | 'edge';

/** Rotation the page is shown with (the user's rotation, on top of the file's /Rotate) */
export type PageRotation = 0 | 90 | 180 | 270;

export interface PageRenderTilePayload {
  docId: string;
  pageIndex: number;
  /**
   * H2b: the worker renders the page turned clockwise by this much; tileX/tileY are
   * in the turned (displayed) page, so the tile grid is the grid on screen.
   */
  rotation: PageRotation;
  tileX: number; // in points of the displayed page
  tileY: number; // in points of the displayed page
  tileW: number; // in pixels
  tileH: number; // in pixels
  scale: number; // zoom * dpr
  /** Render generation; the worker drops a queued tile once a newer one of the document arrives */
  generation: number;
  priority: TilePriority;
}

export interface PageRenderTileResult {
  docId: string;
  pageIndex: number;
  tileX: number;
  tileY: number;
  tileW: number;
  tileH: number;
  scale: number;
  generation: number;
  bitmap?: ImageBitmap;
  rawBuffer?: ArrayBuffer;
}

export interface PageRenderThumbnailPayload {
  docId: string;
  pageIndex: number;
  maxDim?: number; // e.g. 140 px
}

export interface PageRenderThumbnailResult {
  docId: string;
  pageIndex: number;
  width: number;
  height: number;
  bitmap?: ImageBitmap;
  rawBuffer?: ArrayBuffer;
}

export interface PageExportSpec {
  sourceDocId: string;
  sourcePageIndex: number;
  rotationDelta: number;
}

export interface DocExportPagesPayload {
  pages: PageExportSpec[];
}

export interface ExportWarning {
  code: 'OUTLINES_DROPPED' | 'METADATA_MERGED' | 'LINKS_DROPPED';
  messageEn: string;
  messageTh: string;
}

export interface DocExportPagesResult {
  buffer: ArrayBuffer;
  warnings?: ExportWarning[];
}

/**
 * Dev/test instrumentation (Phase 1H / H0). Types only: no runtime cost.
 * The worker answers DEBUG_METRICS only in builds where `__ALLPDF_METRICS__` is true.
 */
export interface DebugMetricsPayload {
  /** Clear all counters after taking the snapshot. */
  reset?: boolean;
}

export interface WorkerMetricsSnapshot {
  /** Documents currently held open in the worker. */
  activeDocCount: number;
  /** Successful DOC_OPEN requests since the last reset. */
  docOpens: number;
  /** Total PAGE_RENDER_TILE requests rendered (not cancelled, not cached). */
  tileRenders: number;
  /** Render count per tile key `docId|p<page>|x<pt>|y<pt>|s<scale>|<w>x<h>`. */
  tileRenderCounts: Record<string, number>;
  /** Sum and max wall time of tile renders in ms (worker side, incl. bitmap creation). */
  tileRenderMsTotal: number;
  tileRenderMsMax: number;
  thumbnailRenders: number;
  thumbnailRenderMsTotal: number;
  /** Requests received by the worker and not yet answered, now and peak. */
  workerInFlight: number;
  workerInFlightPeak: number;
  /** Render timing marks not yet consumed (should return to 0 when idle, also after errors). */
  openTimingMarks: number;
  /** H2b: requests received per action since the last reset (DEBUG_METRICS not counted). */
  requestsByAction: Partial<Record<WorkerAction, number>>;
  /** H2b: requests answered without work because a newer generation or a close made them stale. */
  staleDropped: number;
}

export interface ClientMetricsSnapshot extends WorkerMetricsSnapshot {
  /** Requests sent by the main thread and not yet answered (the real queue), now and peak. */
  clientPending: number;
  clientPendingPeak: number;
}

/**
 * Phase 1H / H2b: payload and result type of every worker action. `WorkerClient.send`
 * and the worker's request handling are typed through this map.
 */
export interface WorkerActionMap {
  DOC_OPEN: { payload: DocOpenPayload; result: DocOpenResult };
  DOC_PAGE_SIZE: { payload: DocPageSizePayload; result: DocPageSizeResult };
  DOC_PAGE_SIZES: { payload: DocPageSizesPayload; result: DocPageSizesResult };
  DOC_CLOSE: { payload: DocClosePayload; result: DocCloseResult };
  PAGE_RENDER_TILE: { payload: PageRenderTilePayload; result: PageRenderTileResult };
  PAGE_RENDER_THUMBNAIL: { payload: PageRenderThumbnailPayload; result: PageRenderThumbnailResult };
  DOC_EXPORT_PAGES: { payload: DocExportPagesPayload; result: DocExportPagesResult };
  /** Dev/test only: handled when `__ALLPDF_METRICS__` is true, stripped from production builds. */
  DEBUG_METRICS: { payload: DebugMetricsPayload; result: WorkerMetricsSnapshot };
}

export type WorkerAction = keyof WorkerActionMap;
export type WorkerPayload<A extends WorkerAction> = WorkerActionMap[A]['payload'];
export type WorkerResult<A extends WorkerAction> = WorkerActionMap[A]['result'];

export interface WorkerRequestEnvelope<T = unknown> {
  id: string;
  action: WorkerAction;
  payload: T;
}

/** A request whose payload type follows its action (narrow with `request.action`). */
export type TypedWorkerRequest = {
  [A in WorkerAction]: { id: string; action: A; payload: WorkerPayload<A> };
}[WorkerAction];

export interface WorkerResponseEnvelope<T = unknown> {
  id: string;
  action: WorkerAction;
  success: boolean;
  result?: T;
  error?: SerializedPdfError;
}
