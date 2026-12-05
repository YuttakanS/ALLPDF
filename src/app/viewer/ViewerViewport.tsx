import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { countRender } from '../state/render-counters';
import {
  findLayoutRange,
  selectMaxPageWidth,
  selectPageLayouts,
  selectTotalHeight,
} from '../state/selectors';
import { useSessionSelector, useSessionStore } from '../state/session-store';
import { PAGE_GAP, VIEWPORT_MARGIN } from './constants';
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
  const scrollTop = useSessionSelector((s) => s.scrollTop);
  const viewportHeight = useSessionSelector((s) => s.viewportHeight);
  const pageLayouts = useSessionSelector(selectPageLayouts);
  const totalHeight = useSessionSelector(selectTotalHeight);
  const maxPageWidth = useSessionSelector(selectMaxPageWidth);
  // Phase 1H / H2a: finished tiles no longer re-render the page list. Each PageView
  // draws its own tiles through the session's tile scheduler (ADR-002); bug c came
  // from the old per-tile re-render here.

  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;

  const setContainer = useCallback(
    (el: HTMLElement | null) => {
      containerRef.current = el;
      store.attachScrollContainer(el);
    },
    [store]
  );

  // H2b.1: after a zoom, move to the place the store kept (the page list has its new
  // size here, before paint); the scroll event then reports it back to the store
  useLayoutEffect(() => {
    const el = containerRef.current;
    const pending = store.takePendingScroll();
    if (!el || !pending) return;
    el.scrollTop = pending.top;
    el.scrollLeft = Math.max(0, pending.centerX * el.scrollWidth - el.clientWidth / 2);
  }, [store, zoom]);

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

  // Phase 1H / H2a: scroll positions reach the store at most once per frame. A passive
  // native listener (no React synthetic event) only schedules the frame; nothing is
  // allocated per scroll event.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let frame = 0;
    const flush = () => {
      frame = 0;
      store.handleScroll(el.scrollTop, el.clientHeight);
    };
    const onScroll = () => {
      if (frame === 0) frame = requestAnimationFrame(flush);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [store, session]);

  // Viewport bounds including a 1-viewport margin buffer
  const marginPx = viewportHeight * VIEWPORT_MARGIN;
  const bufferTop = Math.max(0, scrollTop - marginPx);
  const bufferBottom = scrollTop + viewportHeight + marginPx;

  // Pages in the window, by binary search over the sorted layouts
  const [firstPage, endPage] = findLayoutRange(pageLayouts, bufferTop, bufferBottom);
  const visiblePages = useMemo(
    () => pageLayouts.slice(firstPage, endPage),
    [pageLayouts, firstPage, endPage]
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
    if (
      e.touches.length === 2 &&
      e.touches[0] &&
      e.touches[1] &&
      touchDistanceRef.current !== null
    ) {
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
      // H4: takes the focus on a click, so page keys (Delete) know the focus is here
      tabIndex={0}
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
      {/* Full scroll height spacer. H2b.1 (Reviewer S5): at least as wide as the widest
          page plus a gap on each side, so a page wider than the viewer can be scrolled
          to both edges; pages are centred in it (narrow ones stay centred in the view) */}
      <div
        style={{
          height: `${totalHeight}px`,
          position: 'relative',
          width: '100%',
          minWidth: `${Math.ceil(maxPageWidth) + 2 * PAGE_GAP}px`,
        }}
      >
        {visiblePages.map((layout) => (
          <div
            key={layout.entry.id}
            // Centred by layout, not with translateX(-50%): a transform of half a pixel
            // (odd page width) is not snapped to device pixels for turned content, and
            // the rotation placeholder was drawn resampled (H3)
            style={{
              position: 'absolute',
              top: `${layout.top}px`,
              left: 0,
              right: 0,
              display: 'flex',
              justifyContent: 'center',
            }}
          >
            <PageView
              doc={docs.get(layout.entry.sourceDocId) || session.primaryDoc}
              pageEntry={layout.entry}
              pageSize={layout.size}
              sizeKnown={layout.sizeKnown}
              scale={zoom}
              dpr={dpr}
              sessionId={session.id}
              scheduler={session.tileScheduler}
              viewportTop={bufferTop}
              viewportBottom={bufferBottom}
              visibleTop={scrollTop}
              visibleBottom={scrollTop + viewportHeight}
              pageTop={layout.top}
            />
          </div>
        ))}
      </div>
    </main>
  );
});
