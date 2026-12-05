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

/** What one page canvas shows and which tiles it waits for; lives as long as the component. */
interface CanvasTiles {
  /** Session, document, page, zoom and DPR of the canvas (the same page at the same zoom) */
  view: string;
  /** `view` plus the rotation: what the tiles on the canvas were rendered for */
  prefix: string;
  rotation: PageRotation;
  width: number;
  height: number;
  /** Tiles drawn on the canvas since it was last cleared */
  drawn: Set<string>;
  /** Tiles asked for and not drawn yet */
  tickets: Map<string, TileTicket>;
  /** Tiles inside the viewport window at the last effect run (reused, not reallocated) */
  wanted: Set<string>;
}

/** Largest canvas (device px) copied to show turned old pixels during a rotation */
const MAX_TURN_COPY_PIXELS = 8 * 1024 * 1024;

function normalizeRotation(degrees: number): PageRotation {
  const r = (((Math.round(degrees / 90) * 90) % 360) + 360) % 360;
  return r as PageRotation;
}

/**
 * Draws `src` (the page at the old rotation) turned clockwise by `turn` onto `ctx`
 * (the page at the new rotation), as a placeholder until the new tiles arrive.
 */
function drawTurned(ctx: CanvasRenderingContext2D, src: HTMLCanvasElement, turn: number): void {
  const w = src.width;
  const h = src.height;
  if (turn === 90) ctx.setTransform(0, 1, -1, 0, h, 0);
  else if (turn === 180) ctx.setTransform(-1, 0, 0, -1, w, h);
  else if (turn === 270) ctx.setTransform(0, -1, 1, 0, 0, w);
  else return;
  ctx.drawImage(src, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

function copyCanvas(canvas: HTMLCanvasElement): HTMLCanvasElement | null {
  if (canvas.width * canvas.height > MAX_TURN_COPY_PIXELS) return null;
  const copy = document.createElement('canvas');
  copy.width = canvas.width;
  copy.height = canvas.height;
  copy.getContext('2d')?.drawImage(canvas, 0, 0);
  return copy;
}

/**
 * One page of the viewer: a canvas filled with tiles from the session's tile
 * scheduler (Phase 1H / H2a, ADR-002).
 *
 * The canvas keeps its pixels between renders. An effect run (scroll, zoom, a new
 * tile elsewhere) only draws tiles that are cached and not drawn yet, asks the
 * scheduler once for each missing tile in the viewport window, and cancels the
 * requests of tiles that left the window. A re-render never requests a tile twice.
 * The canvas is cleared when its size changes (zoom, DPR); a result for an older
 * zoom has another key and is never drawn here.
 *
 * H2b: the canvas shows the page as displayed. The worker renders the tiles turned
 * by the page rotation (no CSS rotation any more), so the tile grid, the rows picked
 * for the viewport window and the cache key are all in displayed coordinates (bug d:
 * a turned page culled its rows in unturned coordinates and stayed partly white).
 * The canvas size is set here, not by React, so that on a rotation the old pixels
 * can be drawn turned as a placeholder until the new tiles arrive.
 */
export const PageView: React.FC<PageViewProps> = ({
  doc,
  sessionId,
  pageEntry,
  pageSize,
  scale,
  dpr,
  scheduler,
  viewportTop,
  viewportBottom,
  visibleTop,
  visibleBottom,
  pageTop,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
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

  // Displayed page (CSS px) and its canvas (device px)
  const containerW = isRotatedQuarter ? baseH : baseW;
  const containerH = isRotatedQuarter ? baseW : baseH;
  const canvasW = Math.round(containerW * dpr);
  const canvasH = Math.round(containerH * dpr);

  // Layout effect: a resized canvas is blank; fill and redraw cached tiles before paint
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;

    const st = (tilesRef.current ??= {
      view: '',
      prefix: '',
      rotation: 0,
      width: -1,
      height: -1,
      drawn: new Set(),
      tickets: new Map(),
      wanted: new Set(),
    });
    const view = `${sessionId}|${doc.docId}|${pageIndex}|${scale}|${dpr}`;
    const prefix = `${view}|${rotation}`;
    if (st.prefix !== prefix || st.width !== canvasW || st.height !== canvasH) {
      // Tiles of the old zoom/rotation are not wanted any more
      for (const ticket of st.tickets.values()) ticket.cancel();
      st.tickets.clear();
      st.drawn.clear();
      // Same page and zoom, only turned: keep showing the old pixels, turned
      const turn = st.view === view && st.width > 0 ? (rotation - st.rotation + 360) % 360 : 0;
      const old = turn !== 0 ? copyCanvas(canvas) : null;
      if (canvas.width !== canvasW || canvas.height !== canvasH) {
        canvas.width = canvasW;
        canvas.height = canvasH;
      }
      // A new canvas is black (alpha: false): start from white
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvasW, canvasH);
      if (old) drawTurned(ctx, old, turn);
      st.view = view;
      st.prefix = prefix;
      st.rotation = rotation;
      st.width = canvasW;
      st.height = canvasH;
    }

    const effectiveScale = scale * dpr;
    const cols = Math.ceil(canvasW / TILE_SIZE);
    const rows = Math.ceil(canvasH / TILE_SIZE);
    // Rows of the displayed page that overlap the viewport window (CSS px -> canvas px)
    const firstRow = Math.max(0, Math.floor(((viewportTop - pageTop) * dpr) / TILE_SIZE));
    const lastRow = Math.min(rows - 1, Math.floor(((viewportBottom - pageTop) * dpr) / TILE_SIZE));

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
          ctx.drawImage(cached, destX, destY, tileW, tileH);
          st.drawn.add(key);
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
              ctx.drawImage(bitmap, destX, destY, tileW, tileH);
              st.drawn.add(key);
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
    doc,
    sessionId,
    pageIndex,
    rotation,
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
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden',
      }}
    >
      <canvas
        ref={canvasRef}
        style={{
          width: `${containerW}px`,
          height: `${containerH}px`,
          display: 'block',
        }}
      />
    </div>
  );
};
