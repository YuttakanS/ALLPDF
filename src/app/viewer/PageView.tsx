import React, { useEffect, useLayoutEffect, useRef } from 'react';
import type { PdfDocument } from '../../engine';
import type { PageEntry } from '../../engine/page-model';
import type { PageSize } from '../../shared/protocol';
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
  /** Session, document, page, rotation, zoom and DPR of the tiles on the canvas */
  prefix: string;
  width: number;
  height: number;
  /** Tiles drawn on the canvas since it was last cleared */
  drawn: Set<string>;
  /** Tiles asked for and not drawn yet */
  tickets: Map<string, TileTicket>;
  /** Tiles inside the viewport window at the last effect run (reused, not reallocated) */
  wanted: Set<string>;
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

  const rotation = pageEntry.rotationDelta;
  const pageIndex = pageEntry.sourcePageIndex;
  const isRotatedQuarter = rotation === 90 || rotation === 270;
  const baseW = Math.round(pageSize.width * scale);
  const baseH = Math.round(pageSize.height * scale);

  const containerW = isRotatedQuarter ? baseH : baseW;
  const containerH = isRotatedQuarter ? baseW : baseH;

  const canvasW = Math.round(baseW * dpr);
  const canvasH = Math.round(baseH * dpr);

  // Layout effect: a resized canvas is blank; fill and redraw cached tiles before paint
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;

    const st = (tilesRef.current ??= {
      prefix: '',
      width: -1,
      height: -1,
      drawn: new Set(),
      tickets: new Map(),
      wanted: new Set(),
    });
    const prefix = `${sessionId}|${doc.docId}|${pageIndex}|${rotation}|${scale}|${dpr}`;
    if (st.prefix !== prefix || st.width !== canvasW || st.height !== canvasH) {
      // Tiles of the old zoom/rotation are not wanted any more
      for (const ticket of st.tickets.values()) ticket.cancel();
      st.tickets.clear();
      st.drawn.clear();
      if (st.width !== canvasW || st.height !== canvasH) {
        // A resized canvas is blank (black with alpha: false): start from white.
        // Same size (rotation only): keep the pixels until the new tiles cover them.
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvasW, canvasH);
      }
      st.prefix = prefix;
      st.width = canvasW;
      st.height = canvasH;
    }

    const effectiveScale = scale * dpr;
    const cols = Math.ceil(canvasW / TILE_SIZE);
    const rows = Math.ceil(canvasH / TILE_SIZE);
    // Rows that overlap the viewport window (CSS px -> canvas px)
    const firstRow = Math.max(0, Math.floor(((viewportTop - pageTop) * dpr) / TILE_SIZE));
    const lastRow = Math.min(rows - 1, Math.floor(((viewportBottom - pageTop) * dpr) / TILE_SIZE));

    const wanted = st.wanted;
    wanted.clear();
    for (let r = firstRow; r <= lastRow; r++) {
      for (let c = 0; c < cols; c++) {
        const key = tileKey({ sessionId, docId: doc.docId, pageIndex, rotation, zoom: scale, dpr, col: c, row: r });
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
                // Tile pixel origin in document points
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
        width={canvasW}
        height={canvasH}
        style={{
          width: `${baseW}px`,
          height: `${baseH}px`,
          display: 'block',
          transform: pageEntry.rotationDelta ? `rotate(${pageEntry.rotationDelta}deg)` : undefined,
          transformOrigin: 'center center',
          transition: 'transform 0.2s ease',
        }}
      />
    </div>
  );
};
