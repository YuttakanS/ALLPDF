import React, { useEffect, useRef } from 'react';
import type { PdfDocument } from '../../engine';
import type { PageEntry } from '../../engine/page-model';
import type { PageSize } from '../../shared/protocol';
import { countRender } from '../state/render-counters';
import { TILE_SIZE } from './constants';
import type { TileCache } from './tile-cache';

/**
 * Phase 1H / H2a (measurement): why tiles are requested more than once. Metrics build
 * only; read with `window.__ALLPDF_DEBUG__.renders()` (names start with `tile.`).
 * - `tile.effect:<deps>`: a run of the tile effect and the dependencies that changed
 * - `tile.request`: a renderTile request, and its kind:
 *   `:inFlight` the same tile is already being rendered for an earlier effect run,
 *   `:afterDiscard` an earlier result for it was thrown away, `:afterEvict` it was
 *   cached and evicted, `:first` never requested before
 * - `tile.result:<what>`: what happened to a finished tile
 */
const tileProbe = __ALLPDF_METRICS__
  ? { inFlight: new Map<string, number>(), discarded: new Set<string>(), cached: new Set<string>() }
  : null;

export interface PageViewProps {
  doc: PdfDocument;
  pageEntry: PageEntry;
  pageSize: PageSize;
  scale: number;
  dpr: number;
  generation: number;
  tileCache: TileCache;
  viewportTop: number;
  viewportBottom: number;
  pageTop: number;
  onTileRendered?: () => void;
}

export const PageView: React.FC<PageViewProps> = ({
  doc,
  pageEntry,
  pageSize,
  scale,
  dpr,
  generation,
  tileCache,
  viewportTop,
  viewportBottom,
  pageTop,
  onTileRendered,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const probeDeps = useRef<Record<string, unknown> | null>(null);

  const isRotatedQuarter = pageEntry.rotationDelta === 90 || pageEntry.rotationDelta === 270;
  const baseW = Math.round(pageSize.width * scale);
  const baseH = Math.round(pageSize.height * scale);

  const containerW = isRotatedQuarter ? baseH : baseW;
  const containerH = isRotatedQuarter ? baseW : baseH;

  const canvasW = Math.round(baseW * dpr);
  const canvasH = Math.round(baseH * dpr);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;

    let isSubscribed = true;
    const effectiveScale = scale * dpr;

    if (__ALLPDF_METRICS__) {
      const deps: Record<string, unknown> = {
        doc,
        page: pageEntry.sourcePageIndex,
        canvasW,
        canvasH,
        scale,
        dpr,
        generation,
        tileCache,
        viewportTop,
        viewportBottom,
        pageTop,
        onTileRendered,
      };
      const prev = probeDeps.current;
      const changed = prev ? Object.keys(deps).filter((k) => !Object.is(prev[k], deps[k])) : ['mount'];
      countRender(`tile.effect:${changed.join('+') || 'none'}`);
      probeDeps.current = deps;
    }

    // Fill white background initially
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvasW, canvasH);

    const cols = Math.ceil(canvasW / TILE_SIZE);
    const rows = Math.ceil(canvasH / TILE_SIZE);

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const destX = c * TILE_SIZE;
        const destY = r * TILE_SIZE;
        const curTileW = Math.min(TILE_SIZE, canvasW - destX);
        const curTileH = Math.min(TILE_SIZE, canvasH - destY);

        // Convert tile viewport bounds to container CSS space
        const tileTopCss = pageTop + destY / dpr;
        const tileBottomCss = pageTop + (destY + curTileH) / dpr;

        // Skip tiles outside the active viewport window
        if (tileBottomCss < viewportTop || tileTopCss > viewportBottom) {
          continue;
        }

        const cacheKey = `${doc.docId}_p${pageEntry.sourcePageIndex}_c${c}_r${r}_s${effectiveScale.toFixed(2)}`;
        const cached = tileCache.get(cacheKey);

        if (cached) {
          if (__ALLPDF_METRICS__) countRender('tile.draw:cached');
          ctx.drawImage(cached, destX, destY, curTileW, curTileH);
        } else {
          // Convert tile pixel origin to document point coordinates
          const tileX = destX / effectiveScale;
          const tileY = destY / effectiveScale;

          if (__ALLPDF_METRICS__ && tileProbe) {
            const inFlight = tileProbe.inFlight.get(cacheKey) ?? 0;
            countRender('tile.request');
            countRender(
              inFlight > 0
                ? 'tile.request:inFlight'
                : tileProbe.discarded.has(cacheKey)
                  ? 'tile.request:afterDiscard'
                  : tileProbe.cached.has(cacheKey)
                    ? 'tile.request:afterEvict'
                    : 'tile.request:first'
            );
            tileProbe.inFlight.set(cacheKey, inFlight + 1);
          }

          doc
            .renderTile({
              pageIndex: pageEntry.sourcePageIndex,
              tileX,
              tileY,
              tileW: curTileW,
              tileH: curTileH,
              scale: effectiveScale,
              generation,
            })
            .then((res) => {
              if (__ALLPDF_METRICS__ && tileProbe) {
                tileProbe.inFlight.set(cacheKey, (tileProbe.inFlight.get(cacheKey) ?? 1) - 1);
                const outcome = !isSubscribed
                  ? 'discardedUnsubscribed'
                  : res.generation !== generation
                    ? 'discardedGeneration'
                    : 'drawn';
                countRender(`tile.result:${outcome}`);
                if (outcome === 'drawn') {
                  tileProbe.cached.add(cacheKey);
                  tileProbe.discarded.delete(cacheKey);
                } else if (!tileCache.has(cacheKey)) {
                  tileProbe.discarded.add(cacheKey);
                }
              }
              if (!isSubscribed || res.generation !== generation) {
                if (res.bitmap) res.bitmap.close();
                return;
              }

              if (res.bitmap) {
                tileCache.set(cacheKey, res.bitmap);
                ctx.drawImage(res.bitmap, destX, destY, curTileW, curTileH);
                onTileRendered?.();
              }
            })
            .catch(() => {
              // Ignore aborted renders
              if (__ALLPDF_METRICS__) countRender('tile.result:error');
            });
        }
      }
    }

    return () => {
      isSubscribed = false;
    };
  }, [
    doc,
    pageEntry.sourcePageIndex,
    canvasW,
    canvasH,
    scale,
    dpr,
    generation,
    tileCache,
    viewportTop,
    viewportBottom,
    pageTop,
    onTileRendered,
  ]);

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
