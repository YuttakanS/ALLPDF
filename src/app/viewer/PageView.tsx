import React, { useEffect, useLayoutEffect, useRef } from 'react';
import type { PdfDocument } from '../../engine';
import type { PageEntry } from '../../engine/page-model';
import type { PageRotation, PageSize } from '../../shared/protocol';
import { TILE_SIZE } from './constants';
import { tileDebugPages, tileKey, type TileScheduler, type TileTicket } from './tile-scheduler';

export interface PageViewProps {
  doc: PdfDocument;
  /** Session the page belongs to (part of every tile key) */
  sessionId: number;
  pageEntry: PageEntry;
  pageSize: PageSize;
  /** H2b.1: `pageSize` is the page's real size; no tile is asked for until it is */
  sizeKnown: boolean;
  scale: number;
  dpr: number;
  scheduler: TileScheduler;
  /** Viewport window (CSS px of the page list, margin included) that gets tiles */
  viewportTop: number;
  viewportBottom: number;
  /** On-screen part of the page list (CSS px); its tiles are rendered first (H2b) */
  visibleTop: number;
  visibleBottom: number;
  pageTop: number;
}

/** What the page canvas shows and which tiles it waits for; lives as long as the component. */
interface CanvasTiles {
  /** Session, document, page, zoom and DPR of the canvas (the same page at the same zoom) */
  view: string;
  /** `view` plus the rotation: what the tiles on the canvas were rendered for */
  prefix: string;
  rotation: PageRotation;
  /** Size of the whole displayed page in device px */
  width: number;
  height: number;
  /** The canvas (made here, not by React) and the rows of the page it covers */
  canvas: HTMLCanvasElement | null;
  ctx: CanvasRenderingContext2D | null;
  coverFirst: number;
  coverLast: number;
  /** Top of the canvas in device px of the page (`coverFirst * TILE_SIZE`) */
  coverY: number;
  /** Tiles drawn on the canvas since it was last cleared, with their row */
  drawn: Map<string, number>;
  /** Tiles asked for and not drawn yet */
  tickets: Map<string, TileTicket>;
  /** Tiles inside the viewport window at the last effect run (reused, not reallocated) */
  wanted: Set<string>;
}

/** Rows of tiles kept on the canvas above and below the viewport window */
const COVER_PAD_ROWS = 2;

function normalizeRotation(degrees: number): PageRotation {
  const r = (((Math.round(degrees / 90) * 90) % 360) + 360) % 360;
  return r as PageRotation;
}

/**
 * Draws the old canvas `src` (rows of the page at the old rotation, `srcY` device px
 * from the top of a `srcW` x `srcH` page) turned clockwise by `turn` onto `ctx`,
 * whose canvas starts `destY` device px from the top of the turned page. A
 * placeholder until the new tiles arrive.
 */
function drawTurned(
  ctx: CanvasRenderingContext2D,
  src: HTMLCanvasElement,
  srcY: number,
  srcW: number,
  srcH: number,
  turn: number,
  destY: number
): void {
  if (turn === 90) ctx.setTransform(0, 1, -1, 0, srcH, -destY);
  else if (turn === 180) ctx.setTransform(-1, 0, 0, -1, srcW, srcH - destY);
  else if (turn === 270) ctx.setTransform(0, -1, 1, 0, 0, srcW - destY);
  else return;
  ctx.drawImage(src, 0, srcY);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

/**
 * One page of the viewer: a canvas filled with tiles from the session's tile
 * scheduler (Phase 1H / H2a, ADR-002).
 *
 * The canvas keeps its pixels between renders. An effect run (scroll, zoom, a new
 * tile elsewhere) only draws tiles that are cached and not drawn yet, asks the
 * scheduler once for each missing tile in the viewport window, and cancels the
 * requests of tiles that left the window. A re-render never requests a tile twice.
 * The canvas is cleared when the page size, zoom or rotation changes; a result for
 * an older zoom has another key and is never drawn here.
 *
 * H2b: the canvas shows the page as displayed. The worker renders the tiles turned
 * by the page rotation (no CSS rotation any more), so the tile grid, the rows picked
 * for the viewport window and the cache key are all in displayed coordinates (bug d:
 * a turned page culled its rows in unturned coordinates and stayed partly white).
 *
 * H2b: the canvas covers only the rows of the page in the viewport window plus
 * COVER_PAD_ROWS above and below, not the whole page (at 400 % and DPR 2 a whole
 * page is 118 MB). When the window leaves the covered rows the canvas moves: the
 * rows both covers share are copied, in the same layout effect (before paint), so
 * the picture never jumps or goes white. Tiles are drawn at their place on the page
 * minus the canvas top at the time they arrive. The canvas is made here, not by
 * React, so that it can be swapped and, on a rotation, the old pixels drawn turned
 * as a placeholder until the new tiles arrive.
 */
export const PageView: React.FC<PageViewProps> = ({
  doc,
  sessionId,
  pageEntry,
  pageSize,
  sizeKnown,
  scale,
  dpr,
  scheduler,
  viewportTop,
  viewportBottom,
  visibleTop,
  visibleBottom,
  pageTop,
}) => {
  const pageRef = useRef<HTMLDivElement | null>(null);
  const tilesRef = useRef<CanvasTiles | null>(null);
  // Read when a tile is sent (it may wait in the scheduler while the view scrolls)
  const visibleRef = useRef({ top: visibleTop, bottom: visibleBottom, pageTop });
  visibleRef.current.top = visibleTop;
  visibleRef.current.bottom = visibleBottom;
  visibleRef.current.pageTop = pageTop;

  const rotation = normalizeRotation(pageEntry.rotationDelta);
  const pageIndex = pageEntry.sourcePageIndex;
  const isRotatedQuarter = rotation === 90 || rotation === 270;
  const baseW = Math.round(pageSize.width * scale);
  const baseH = Math.round(pageSize.height * scale);

  // Displayed page (CSS px) and the whole page in device px
  const containerW = isRotatedQuarter ? baseH : baseW;
  const containerH = isRotatedQuarter ? baseW : baseH;
  const canvasW = Math.round(containerW * dpr);
  const canvasH = Math.round(containerH * dpr);

  // Layout effect: a new or moved canvas is filled and redrawn before paint
  useLayoutEffect(() => {
    const pageEl = pageRef.current;
    // H2b.1: the box shows at the default size; its tiles wait for the real size
    if (!pageEl || !sizeKnown) return;

    const st = (tilesRef.current ??= {
      view: '',
      prefix: '',
      rotation: 0,
      width: -1,
      height: -1,
      canvas: null,
      ctx: null,
      coverFirst: 0,
      coverLast: -1,
      coverY: 0,
      drawn: new Map(),
      tickets: new Map(),
      wanted: new Set(),
    });

    const effectiveScale = scale * dpr;
    const cols = Math.ceil(canvasW / TILE_SIZE);
    const rows = Math.ceil(canvasH / TILE_SIZE);
    // Rows of the displayed page that overlap the viewport window (CSS px -> device px)
    const lastRow = Math.max(0, Math.min(rows - 1, Math.floor(((viewportBottom - pageTop) * dpr) / TILE_SIZE)));
    const firstRow = Math.min(lastRow, Math.max(0, Math.floor(((viewportTop - pageTop) * dpr) / TILE_SIZE)));

    const view = `${sessionId}|${doc.docId}|${pageIndex}|${scale}|${dpr}`;
    const prefix = `${view}|${rotation}`;
    const reset = st.prefix !== prefix || st.width !== canvasW || st.height !== canvasH;
    if (reset) {
      // Tiles of the old zoom/rotation are not wanted any more
      for (const ticket of st.tickets.values()) ticket.cancel();
      st.tickets.clear();
      st.drawn.clear();
    }
    if (reset || !st.canvas || firstRow < st.coverFirst || lastRow > st.coverLast) {
      const coverFirst = Math.max(0, firstRow - COVER_PAD_ROWS);
      const coverLast = Math.min(rows - 1, lastRow + COVER_PAD_ROWS);
      const coverY = coverFirst * TILE_SIZE;
      const coverH = Math.min(canvasH, (coverLast + 1) * TILE_SIZE) - coverY;
      const old = st.canvas;
      const oldCtx = st.ctx;
      const shift = st.coverY - coverY;

      if (!reset && old && oldCtx && old.width === canvasW && old.height === coverH) {
        // Same canvas size: move the shared rows inside the canvas, white elsewhere
        oldCtx.drawImage(old, 0, shift);
        oldCtx.fillStyle = '#ffffff';
        if (shift < 0) oldCtx.fillRect(0, Math.max(0, coverH + shift), canvasW, Math.min(coverH, -shift));
        else if (shift > 0) oldCtx.fillRect(0, 0, canvasW, Math.min(coverH, shift));
      } else {
        const canvas = document.createElement('canvas');
        canvas.width = canvasW;
        canvas.height = coverH;
        canvas.style.position = 'absolute';
        canvas.style.left = '0';
        canvas.style.display = 'block';
        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) return;
        // A new canvas is black (alpha: false): start from white
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvasW, coverH);
        if (old && !reset) {
          ctx.drawImage(old, 0, shift);
        } else if (old && st.view === view && st.width > 0) {
          // Same page and zoom, only turned: keep showing the old pixels, turned
          const turn = (rotation - st.rotation + 360) % 360;
          drawTurned(ctx, old, st.coverY, st.width, st.height, turn, coverY);
        }
        if (old) {
          old.replaceWith(canvas);
          // Free the old backing store now, not when the element is collected
          old.width = 0;
          old.height = 0;
        } else {
          pageEl.appendChild(canvas);
        }
        st.canvas = canvas;
        st.ctx = ctx;
      }
      const style = (st.canvas as HTMLCanvasElement).style;
      style.top = `${coverY / dpr}px`;
      style.width = `${containerW}px`;
      style.height = `${coverH / dpr}px`;
      // Drawn tiles of rows the canvas no longer covers
      for (const [key, row] of st.drawn) {
        if (row < coverFirst || row > coverLast) st.drawn.delete(key);
      }
      st.coverFirst = coverFirst;
      st.coverLast = coverLast;
      st.coverY = coverY;
      st.view = view;
      st.prefix = prefix;
      st.rotation = rotation;
      st.width = canvasW;
      st.height = canvasH;
    }
    const ctx = st.ctx;
    if (!ctx) return;

    const wanted = st.wanted;
    wanted.clear();
    for (let r = firstRow; r <= lastRow; r++) {
      for (let c = 0; c < cols; c++) {
        const key = tileKey({
          sessionId,
          docId: doc.docId,
          pageIndex,
          rotation,
          zoom: scale,
          dpr,
          pageWidth: canvasW,
          pageHeight: canvasH,
          col: c,
          row: r,
        });
        wanted.add(key);
        if (st.drawn.has(key) || st.tickets.has(key)) continue;

        const destX = c * TILE_SIZE;
        const destY = r * TILE_SIZE;
        const tileW = Math.min(TILE_SIZE, canvasW - destX);
        const tileH = Math.min(TILE_SIZE, canvasH - destY);

        const cached = scheduler.cached(key);
        if (cached) {
          ctx.drawImage(cached, destX, destY - st.coverY, tileW, tileH);
          st.drawn.set(key, r);
          continue;
        }
        const ticket: TileTicket = scheduler.request(
          {
            key,
            render: ({ generation, priority }) =>
              doc.renderTile({
                pageIndex,
                rotation,
                // Tile pixel origin in points of the displayed page
                tileX: destX / effectiveScale,
                tileY: destY / effectiveScale,
                tileW,
                tileH,
                scale: effectiveScale,
                generation,
                priority,
              }),
            isVisible: () => {
              const v = visibleRef.current;
              const top = v.pageTop + destY / dpr;
              return top < v.bottom && top + tileH / dpr > v.top;
            },
          },
          {
            onTile: (bitmap) => {
              if (st.tickets.get(key) !== ticket) return;
              st.tickets.delete(key);
              // The canvas may have moved since the request: draw at the current top
              if (!st.ctx || r < st.coverFirst || r > st.coverLast) return;
              st.ctx.drawImage(bitmap, destX, destY - st.coverY, tileW, tileH);
              st.drawn.set(key, r);
            },
            onError: () => {
              // The scheduler's retries are used up (H2a.1): ask again on the next scroll or zoom
              if (st.tickets.get(key) === ticket) st.tickets.delete(key);
            },
          }
        );
        st.tickets.set(key, ticket);
      }
    }

    // Tiles that left the viewport window: cancel (a queued one never reaches the worker)
    for (const [key, ticket] of st.tickets) {
      if (!wanted.has(key)) {
        ticket.cancel();
        st.tickets.delete(key);
      }
    }
  }, [
    sizeKnown,
    doc,
    sessionId,
    pageIndex,
    rotation,
    containerW,
    canvasW,
    canvasH,
    scale,
    dpr,
    scheduler,
    viewportTop,
    viewportBottom,
    pageTop,
  ]);
  // Unmount (page scrolled out of the window, or the session ended): cancel its requests
  useEffect(
    () => () => {
      const st = tilesRef.current;
      if (!st) return;
      for (const ticket of st.tickets.values()) ticket.cancel();
      st.tickets.clear();
      // Free the canvas; a remount (React StrictMode in dev) starts from a new one
      st.drawn.clear();
      if (st.canvas) {
        st.canvas.remove();
        st.canvas.width = 0;
        st.canvas.height = 0;
      }
      st.canvas = null;
      st.ctx = null;
      st.prefix = '';
      st.view = '';
    },
    []
  );

  // Metrics build: which wanted tiles are not drawn yet (e2e "every visible tile is sharp")
  useEffect(() => {
    if (!__ALLPDF_METRICS__ || !tileDebugPages) return;
    const id = {};
    tileDebugPages.set(id, () => {
      const st = tilesRef.current;
      const wanted = st ? Array.from(st.wanted) : [];
      return {
        pageIndex,
        zoom: scale,
        dpr,
        wanted: wanted.length,
        missing: st ? wanted.filter((k) => !st.drawn.has(k)) : [],
      };
    });
    return () => {
      tileDebugPages?.delete(id);
    };
  }, [pageIndex, scale, dpr]);

  return (
    <div
      ref={pageRef}
      data-testid="page-container"
      data-page-index={pageEntry.sourcePageIndex}
      data-page-id={pageEntry.id}
      data-rotation={pageEntry.rotationDelta}
      style={{
        width: `${containerW}px`,
        height: `${containerH}px`,
        marginBottom: '16px',
        backgroundColor: '#ffffff',
        boxShadow: '0 2px 8px rgba(0,0,0,0.18)',
        position: 'relative',
        overflow: 'hidden',
      }}
    />
  );
};