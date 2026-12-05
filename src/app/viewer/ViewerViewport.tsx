import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { countRender } from '../state/render-counters';
import { selectPageLayouts, selectTotalHeight } from '../state/selectors';
import { useSessionSelector, useSessionStore } from '../state/session-store';
import { VIEWPORT_MARGIN } from './constants';
import { PageView } from './PageView';

/**
 * Virtualized vertical page list with pinch-to-zoom (Phase 1H / H1a: moved out of
 * PdfViewer). This is the only viewer component that subscribes to `scrollTop`.
 */
export const ViewerViewport = memo(function ViewerViewport() {
  if (__ALLPDF_METRICS__) countRender('viewport');
  const store = useSessionStore();
  const containerRef = useRef<HTMLElement | null>(null);

  const session = useSessionSelector((s) => s.session);
  const docs = useSessionSelector((s) => s.docs);
  const zoom = useSessionSelector((s) => s.zoom);
  const generation = useSessionSelector((s) => s.generation);
  const scrollTop = useSessionSelector((s) => s.scrollTop);
  const viewportHeight = useSessionSelector((s) => s.viewportHeight);
  const pageLayouts = useSessionSelector(selectPageLayouts);
  const totalHeight = useSessionSelector(selectTotalHeight);
  // Kept as before H1a: finished tiles re-render the page list and, through the new
  // onTileRendered arrow below, re-run the PageView tile effect. This is bug c
  // (duplicate tile renders); H2 replaces it with a tile request manager. A local
  // React state keeps the old batching (several tiles finishing together cause one
  // re-render); a store subscription would re-render synchronously once per tile.
  const [, setTileTick] = useState(0);
  const onTileRendered = () => {
    store.incrementTileRenderCount();
    setTileTick((n) => n + 1);
  };

  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;

  const setContainer = useCallback(
    (el: HTMLElement | null) => {
      containerRef.current = el;
      store.attachScrollContainer(el);
    },
    [store]
  );

  // Track viewport container dimensions with ResizeObserver
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        store.setViewportSize(entry.contentRect.width, entry.contentRect.height);
      }
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, [store]);

  // Viewport bounds including a 1-viewport margin buffer
  const marginPx = viewportHeight * VIEWPORT_MARGIN;
  const bufferTop = Math.max(0, scrollTop - marginPx);
  const bufferBottom = scrollTop + viewportHeight + marginPx;

  const visiblePages = useMemo(
    () =>
      pageLayouts.filter((layout) => {
        const pageBottom = layout.top + layout.height;
        return pageBottom >= bufferTop && layout.top <= bufferBottom;
      }),
    [pageLayouts, bufferTop, bufferBottom]
  );

  // Touch pinch-to-zoom
  const touchDistanceRef = useRef<number | null>(null);
  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 2 && e.touches[0] && e.touches[1]) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      touchDistanceRef.current = Math.hypot(dx, dy);
    }
  };
  const handleTouchMove = (e: React.TouchEvent) => {
    if (e.touches.length === 2 && e.touches[0] && e.touches[1] && touchDistanceRef.current !== null) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const newDistance = Math.hypot(dx, dy);
      const ratio = newDistance / touchDistanceRef.current;
      if (Math.abs(ratio - 1) > 0.05) {
        store.applyZoom(store.getState().zoom * ratio);
        touchDistanceRef.current = newDistance;
      }
    }
  };

  if (!session) return null;

  return (
    <main
      ref={setContainer}
      data-testid="viewer-container"
      onScroll={(e) => store.handleScroll(e.currentTarget.scrollTop, e.currentTarget.clientHeight)}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={() => {
        touchDistanceRef.current = null;
      }}
      style={{
        flex: 1,
        overflowY: 'auto',
        overflowX: 'auto',
        position: 'relative',
        padding: '24px 0',
        touchAction: 'pan-x pan-y',
      }}
    >
      {/* Full scroll height spacer */}
      <div style={{ height: `${totalHeight}px`, position: 'relative', width: '100%' }}>
        {visiblePages.map((layout) => (
          <div
            key={layout.entry.id}
            style={{
              position: 'absolute',
              top: `${layout.top}px`,
              left: '50%',
              transform: 'translateX(-50%)',
            }}
          >
            <PageView
              doc={docs.get(layout.entry.sourceDocId) || session.primaryDoc}
              pageEntry={layout.entry}
              pageSize={layout.size}
              scale={zoom}
              dpr={dpr}
              generation={generation}
              tileCache={session.tileCache}
              viewportTop={bufferTop}
              viewportBottom={bufferBottom}
              pageTop={layout.top}
              onTileRendered={onTileRendered}
            />
          </div>
        ))}
      </div>
    </main>
  );
});
