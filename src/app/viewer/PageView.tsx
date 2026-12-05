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

/** One canvas of a page: STRIP_ROWS rows of tiles (made here, not by React) */
interface Strip {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

/** What the page canvases show and which tiles they wait for; lives as long as the component. */
interface CanvasTiles {
  /** Session, document, page, zoom and DPR of the canvases (the same page at the same zoom) */
  view: string;
  /** `view` plus the rotation: what the tiles on the canvases were rendered for */
  prefix: string;
  rotation: PageRotation;
  /** Size of the whole displayed page in device px */
  width: number;
  height: number;
  /** Canvases by strip index; strip s covers tile rows s * STRIP_ROWS .. + STRIP_ROWS - 1 */
  strips: Map<number, Strip>;
  /** Tiles drawn since their strip was made, with their row */
  drawn: Map<string, number>;
  /** Tiles asked for and not drawn yet */
  tickets: Map<string, TileTicket>;
  /** Tiles inside the viewport window at the last effect run (reused, not reallocated) */
  wanted: Set<string>;
  /** H3: placeholder after a rotation (see the component comment) */
  ghost: Ghost | null;
}

/** Rows of tiles kept on canvases above and below the viewport window */
const COVER_PAD_ROWS = 2;
/** Tile rows per canvas strip (H2b.1) */
export const STRIP_ROWS = 2;
const STRIP_H = STRIP_ROWS * TILE_SIZE;

function freeStrip(strip: Strip): void {
  strip.canvas.remove();
  // Free the backing store now, not when the element is collected
  strip.canvas.width = 0;
  strip.canvas.height = 0;
}

function normalizeRotation(degrees: number): PageRotation {
  const r = (((Math.round(degrees / 90) * 90) % 360) + 360) % 360;
  return r as PageRotation;
}

/** The old canvases of a page that was just turned, shown turned until the new tiles are drawn */
interface Ghost {
  el: HTMLDivElement;
  strips: Strip[];
}

function freeGhost(st: CanvasTiles): void {
  if (!st.ghost) return;
  for (const strip of st.ghost.strips) freeStrip(strip);
  st.ghost.el.remove();
  st.ghost = null;
}

/** The ghost goes when every tile of the viewport window is drawn over it. */
function dropGhostWhenCovered(st: CanvasTiles): void {
  if (!st.ghost) return;
  for (const key of st.wanted) if (!st.drawn.has(key)) return;
  freeGhost(st);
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
 * H2b: canvases cover only the rows of the page in the viewport window plus
 * COVER_PAD_ROWS above and below, not the whole page (at 400 % and DPR 2 a whole
 * page is 118 MB). The canvases are made here, not by React, so that on a rotation
 * the old canvases can stay as a placeholder until the new tiles arrive (H3: turned
 * with a CSS transform under the new, transparent canvases; removed when every tile
 * of the viewport window is drawn. Nothing is copied.)
 *
 * H2b.1 (Reviewer S4): the page is a stack of canvas strips of STRIP_ROWS tile rows.
 * When the window moves, strips that leave the covered rows are freed and new ones
 * are made and filled from the tile cache in the same layout effect (before paint);
 * strips that stay are not touched. H2b had one canvas that moved: its shared rows
 * were copied and the whole canvas (57-90 MB at 400 % and DPR 2) was filled and
 * committed to the compositor again, a 50-104 ms task each time it moved.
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

  // Layout effect: new strips are filled from the tile cache before paint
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
      strips: new Map(),
      drawn: new Map(),
      tickets: new Map(),
      wanted: new Set(),
      ghost: null,
    });

    const effectiveScale = scale * dpr;
    const cols = Math.ceil(canvasW / TILE_SIZE);
    const rows = Math.ceil(canvasH / TILE_SIZE);
    // Rows of the displayed page that overlap the viewport window (CSS px -> device px)
    const lastRow = Math.max(
      0,
      Math.min(rows - 1, Math.floor(((viewportBottom - pageTop) * dpr) / TILE_SIZE))
    );
    const firstRow = Math.min(
      lastRow,
      Math.max(0, Math.floor(((viewportTop - pageTop) * dpr) / TILE_SIZE))
    );

    const view = `${sessionId}|${doc.docId}|${pageIndex}|${scale}|${dpr}`;
    const prefix = `${view}|${rotation}`;
    const reset = st.prefix !== prefix || st.width !== canvasW || st.height !== canvasH;
    if (reset) {
      freeGhost(st);
      // Tiles of the old zoom/rotation are not wanted any more
      for (const ticket of st.tickets.values()) ticket.cancel();
      st.tickets.clear();
      st.drawn.clear();
      if (st.strips.size > 0 && st.view === view && st.width > 0 && st.rotation !== rotation) {
        // Same page and zoom, only turned: the old canvases stay, turned with CSS, under
        // the new (transparent) ones until the new tiles cover them. No pixel is copied.
        // H3: drawing the old strips turned onto the new ones took 80-107 ms per turn
        // at 400 % and DPR 2, whatever the size of the part drawn (ADR-002 part 4).
        const turn = (rotation - st.rotation + 360) % 360;
        const oldW = st.width / dpr;
        const oldH = st.height / dpr;
        const el = document.createElement('div');
        el.style.position = 'absolute';
        el.style.left = '0';
        el.style.top = '0';
        el.style.width = `${oldW}px`;
        el.style.height = `${oldH}px`;
        el.style.transformOrigin = '0 0';
        el.style.pointerEvents = 'none';
        el.style.transform =
          turn === 90
            ? `matrix(0, 1, -1, 0, ${oldH}, 0)`
            : turn === 180
              ? `matrix(-1, 0, 0, -1, ${oldW}, ${oldH})`
              : `matrix(0, -1, 1, 0, 0, ${oldW})`;
        const strips = Array.from(st.strips.values());
        for (const strip of strips) el.appendChild(strip.canvas);
        pageEl.insertBefore(el, pageEl.firstChild);
        st.ghost = { el, strips };
      } else {
        for (const strip of st.strips.values()) freeStrip(strip);
      }
      st.strips = new Map();
      st.view = view;
      st.prefix = prefix;
      st.rotation = rotation;
      st.width = canvasW;
      st.height = canvasH;
    }

    // Strips of the rows in the window plus COVER_PAD_ROWS above and below
    const stripFirst = Math.floor(Math.max(0, firstRow - COVER_PAD_ROWS) / STRIP_ROWS);
    const stripLast = Math.floor(Math.min(rows - 1, lastRow + COVER_PAD_ROWS) / STRIP_ROWS);
    for (const [index, strip] of st.strips) {
      if (index < stripFirst || index > stripLast) {
        freeStrip(strip);
        st.strips.delete(index);
      }
    }
    for (const [key, row] of st.drawn) {
      if (!st.strips.has(Math.floor(row / STRIP_ROWS))) st.drawn.delete(key);
    }
    for (let index = stripFirst; index <= stripLast; index++) {
      if (st.strips.has(index)) continue;
      const y = index * STRIP_H;
      const h = Math.min(canvasH, y + STRIP_H) - y;
      const canvas = document.createElement('canvas');
      canvas.width = canvasW;
      canvas.height = h;
      canvas.style.position = 'absolute';
      canvas.style.left = '0';
      canvas.style.top = `${y / dpr}px`;
      canvas.style.width = `${containerW}px`;
      canvas.style.height = `${h / dpr}px`;
      canvas.style.display = 'block';
      // Over a ghost the canvas is transparent where no tile is drawn yet; otherwise it
      // is opaque (a new opaque canvas is black: start from white)
      const ctx = canvas.getContext('2d', { alpha: st.ghost !== null });
      if (!ctx) continue;
      if (!st.ghost) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvasW, h);
      }
      pageEl.appendChild(canvas);
      st.strips.set(index, { canvas, ctx });
    }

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

        const strip = st.strips.get(Math.floor(r / STRIP_ROWS));
        if (!strip) continue;
        const stripY = Math.floor(r / STRIP_ROWS) * STRIP_H;
        const cached = scheduler.cached(key);
        if (cached) {
          strip.ctx.drawImage(cached, destX, destY - stripY, tileW, tileH);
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
              // Its strip may have been freed since the request (scrolled away)
              const target = st.strips.get(Math.floor(r / STRIP_ROWS));
              if (!target) return;
              target.ctx.drawImage(bitmap, destX, destY - stripY, tileW, tileH);
              st.drawn.set(key, r);
              dropGhostWhenCovered(st);
            },
            onError: () => {
              // The scheduler's retries are used up (H2a.1): ask again on the next scroll or zoom
              if (st.tickets.get(key) === ticket) st.tickets.delete(key);
              // Do not keep the old picture over a tile that will not come
              freeGhost(st);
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
    // Every tile came from the cache (e.g. turned back): no ghost needed
    dropGhostWhenCovered(st);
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
      // Free the canvases; a remount (React StrictMode in dev) starts from new ones
      st.drawn.clear();
      for (const strip of st.strips.values()) freeStrip(strip);
      st.strips.clear();
      freeGhost(st);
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
