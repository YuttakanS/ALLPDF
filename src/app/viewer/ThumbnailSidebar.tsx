import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PdfDocument } from '../../engine';
import type { PageEntry } from '../../engine/page-model';
import { useI18n } from '../i18n';
import { countRender } from '../state/render-counters';
import { selectActivePageIds, selectActivePages, selectDocumentIds } from '../state/selectors';
import { useSessionSelector, useSessionStore } from '../state/session-store';
import { useViewerCommands } from '../state/use-viewer-commands';
import { Icon } from './icons';
import type { TileCache } from './tile-cache';

export const THUMBNAIL_ITEM_HEIGHT = 170;
export const THUMBNAIL_WIDTH = 120;
export const THUMBNAIL_HEIGHT = 140;

export type { DocumentMeta } from '../state/session-store';

/**
 * Phase 1H / H1a: the sidebar reads the session from the store and subscribes only
 * to the slices it shows (pages, documents, current page, selection).
 */
export interface ThumbnailSidebarProps {
  /** Called after a thumbnail is clicked; defaults to scrolling the viewer to that page. */
  onSelectPage?: (pageId: string) => void;
  isOpen?: boolean;
}
interface ThumbnailItemProps {
  doc: PdfDocument;
  thumbnailCache: TileCache;
  entry: PageEntry;
  displayIndex: number;
  isActive: boolean;
  isSelected: boolean;
  onClick: (e: React.MouseEvent) => void;
  onDragStart: (e: React.DragEvent, id: string) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent, id: string) => void;
}

const ThumbnailItem: React.FC<ThumbnailItemProps> = ({
  doc,
  thumbnailCache,
  entry,
  displayIndex,
  isActive,
  isSelected,
  onClick,
  onDragStart,
  onDragOver,
  onDrop,
}) => {
  const { t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let isSubscribed = true;
    const cacheKey = `${entry.sourceDocId}_thumb_${entry.sourcePageIndex}`;
    const cached = thumbnailCache.get(cacheKey);

    if (cached) {
      canvas.width = cached.width;
      canvas.height = cached.height;
      ctx.drawImage(cached, 0, 0);
    } else {
      ctx.fillStyle = '#e8eaed';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const scheduleTask =
        typeof window !== 'undefined' && 'requestIdleCallback' in window
          ? window.requestIdleCallback
          : (cb: () => void) => setTimeout(cb, 40);

      const cancelTask =
        typeof window !== 'undefined' && 'cancelIdleCallback' in window
          ? window.cancelIdleCallback
          : clearTimeout;

      const handle = scheduleTask(() => {
        if (!isSubscribed) return;

        doc
          .renderThumbnail(entry.sourcePageIndex, THUMBNAIL_HEIGHT)
          .then((res) => {
            if (!isSubscribed) {
              if (res.bitmap) res.bitmap.close();
              return;
            }

            if (res.bitmap) {
              const kept = thumbnailCache.set(cacheKey, res.bitmap);
              canvas.width = res.bitmap.width;
              canvas.height = res.bitmap.height;
              ctx.drawImage(res.bitmap, 0, 0);
              // Larger than the whole cache: not stored, so it is ours to close
              if (!kept) res.bitmap.close();
            }
          })
          .catch(() => {});
      });

      return () => {
        isSubscribed = false;
        cancelTask(handle as number);
      };
    }

    return () => {
      isSubscribed = false;
    };
  }, [doc, thumbnailCache, entry.sourceDocId, entry.sourcePageIndex]);

  return (
    <div
      data-testid="thumbnail-item"
      data-page-id={entry.id}
      data-page-index={displayIndex}
      draggable
      onDragStart={(e) => onDragStart(e, entry.id)}
      onDragOver={onDragOver}
      onDrop={(e) => onDrop(e, entry.id)}
      onClick={onClick}
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        padding: '8px',
        cursor: 'grab',
        boxSizing: 'border-box',
        height: `${THUMBNAIL_ITEM_HEIGHT}px`,
        backgroundColor: isSelected ? '#e8f0fe' : 'transparent',
        borderRadius: '4px',
        position: 'relative',
      }}
    >
      <div
        style={{
          border:
            isSelected || isActive
              ? '2px solid #1a73e8'
              : '1px solid #dadce0',
          borderRadius: '4px',
          overflow: 'hidden',
          backgroundColor: '#ffffff',
          boxShadow: isSelected || isActive ? '0 0 0 2px rgba(26,115,232,0.3)' : '0 1px 3px rgba(0,0,0,0.1)',
          transition: 'all 0.15s ease',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: `${THUMBNAIL_WIDTH}px`,
          height: `${THUMBNAIL_HEIGHT}px`,
        }}
      >
        <canvas
          ref={canvasRef}
          width={THUMBNAIL_WIDTH}
          height={THUMBNAIL_HEIGHT}
          style={{
            maxWidth: `${THUMBNAIL_WIDTH}px`,
            maxHeight: `${THUMBNAIL_HEIGHT}px`,
            display: 'block',
            transform: entry.rotationDelta ? `rotate(${entry.rotationDelta}deg)` : undefined,
            transition: 'transform 0.2s ease',
          }}
        />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginTop: '6px' }}>
        <input
          type="checkbox"
          checked={isSelected}
          onChange={() => {}} // Handled by parent div onClick
          style={{ cursor: 'pointer' }}
        />
        <span
          style={{
            fontSize: '0.75rem',
            fontWeight: isActive || isSelected ? 600 : 400,
            color: isSelected ? '#1a73e8' : '#5f6368',
          }}
        >
          {t('sidebar.pageLabel', { n: displayIndex + 1 })}
        </span>
      </div>
    </div>
  );
};

export const ThumbnailSidebar = memo(function ThumbnailSidebar({
  onSelectPage: onSelectPageProp,
  isOpen = true,
}: ThumbnailSidebarProps) {
  if (__ALLPDF_METRICS__) countRender('sidebar');
  const { t } = useI18n();
  const store = useSessionStore();
  const commands = useViewerCommands();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(800);
  const [draggedId, setDraggedId] = useState<string | null>(null);

  const session = useSessionSelector((s) => s.session);
  const docs = useSessionSelector((s) => s.docs);
  const docMetaMap = useSessionSelector((s) => s.docMeta);
  const currentPageId = useSessionSelector((s) => s.currentPageId);
  const selectedPageIds = useSessionSelector((s) => s.selectedPageIds);
  const allActivePages = useSessionSelector(selectActivePages);
  const docIds = useSessionSelector(selectDocumentIds);
  const modelVersion = useSessionSelector((s) => s.modelVersion);
  const pageModel = session?.pageModel;

  // Filter out active pages of collapsed documents (collapse bumps modelVersion)
  const visibleActivePages = useMemo(
    () => (pageModel ? allActivePages.filter((p) => !pageModel.isDocCollapsed(p.sourceDocId)) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- modelVersion tracks collapse state
    [allActivePages, pageModel, modelVersion]
  );

  const onToggleSelect = (pageId: string, isShift: boolean, isCtrl: boolean) =>
    store.toggleSelect(pageId, isShift, isCtrl, selectActivePageIds(store.getState()));
  const onSelectPage = onSelectPageProp ?? ((pageId: string) => store.scrollToPageId(pageId));

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setViewportHeight(entry.contentRect.height);
      }
    });

    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  const handleScroll = useCallback(() => {
    if (containerRef.current) {
      setScrollTop(containerRef.current.scrollTop);
    }
  }, []);

  const handleDragStart = (e: React.DragEvent, id: string) => {
    setDraggedId(id);
    e.dataTransfer.setData('text/plain', id);
    e.dataTransfer.effectAllowed = 'move';
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  };

  const handleDrop = (e: React.DragEvent, targetId: string) => {
    e.preventDefault();
    const sourceId = draggedId || e.dataTransfer.getData('text/plain');
    if (!sourceId || sourceId === targetId) return;

    const pagesToMove = selectedPageIds.has(sourceId) ? Array.from(selectedPageIds) : [sourceId];
    pageModel?.movePages(pagesToMove, targetId, 'before');
    setDraggedId(null);
  };

  if (!isOpen || !session || !pageModel) return null;

  const totalHeight = visibleActivePages.length * THUMBNAIL_ITEM_HEIGHT;

  // Virtualization bounds
  const startIndex = Math.max(0, Math.floor(scrollTop / THUMBNAIL_ITEM_HEIGHT) - 2);
  const endIndex = Math.min(
    visibleActivePages.length - 1,
    Math.ceil((scrollTop + viewportHeight) / THUMBNAIL_ITEM_HEIGHT) + 2
  );

  const visibleItems = [];
  for (let i = startIndex; i <= endIndex; i++) {
    const item = visibleActivePages[i];
    if (item) {
      visibleItems.push({ entry: item, displayIndex: i });
    }
  }

  return (
    <aside
      data-testid="thumbnail-sidebar"
      // H4: takes the focus on a click, so page keys (Delete) know the focus is here
      tabIndex={-1}
      style={{
        width: '190px',
        height: '100%',
        backgroundColor: '#f8f9fa',
        borderRight: '1px solid #e0e0e0',
        display: 'flex',
        flexDirection: 'column',
        userSelect: 'none',
      }}
    >
      {/* Document Manager Header */}
      <div
        data-testid="doc-manager"
        style={{
          padding: '8px',
          borderBottom: '1px solid #e0e0e0',
          backgroundColor: '#f1f3f4',
          maxHeight: '140px',
          overflowY: 'auto',
        }}
      >
        <div style={{ fontSize: '0.75rem', fontWeight: 600, color: '#5f6368', marginBottom: '4px' }}>
          {t('sidebar.activeDocs', { count: docIds.length })}
        </div>
        {docIds.map((dId) => {
          const meta = docMetaMap[dId];
          const name = meta?.name ?? t('sidebar.primaryDoc');
          const isCollapsed = pageModel.isDocCollapsed(dId);
          return (
            <div
              key={dId}
              data-testid={`doc-item-${dId}`}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '4px 6px',
                marginBottom: '4px',
                backgroundColor: '#ffffff',
                borderRadius: '4px',
                border: '1px solid #dadce0',
                fontSize: '0.75rem',
              }}
            >
              <span
                title={name}
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  maxWidth: '100px',
                  fontWeight: 500,
                }}
              >
                {name}
              </span>
              <div style={{ display: 'flex', gap: '2px' }}>
                <button
                  data-testid={`collapse-doc-${dId}`}
                  onClick={() => pageModel.toggleDocCollapse(dId)}
                  title={isCollapsed ? t('sidebar.expandDoc') : t('sidebar.collapseDoc')}
                  style={{
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    padding: '2px',
                    fontSize: '0.7rem',
                    color: '#5f6368',
                  }}
                >
                  <Icon name={isCollapsed ? 'chevronRight' : 'chevronDown'} />
                </button>
                <button
                  data-testid={`remove-doc-${dId}`}
                  onClick={() => commands.removeDocument(dId)}
                  title={t('sidebar.removeDoc')}
                  style={{
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    padding: '2px',
                    fontSize: '0.75rem',
                    color: '#d93025',
                  }}
                >
                  <Icon name="trash" />
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <div
        ref={containerRef}
        data-testid="thumbnail-container"
        onScroll={handleScroll}
        style={{
          flex: 1,
          overflowY: 'auto',
          overflowX: 'hidden',
          position: 'relative',
        }}
      >
        <div style={{ height: `${totalHeight}px`, position: 'relative', width: '100%' }}>
          {visibleItems.map(({ entry, displayIndex }) => {
            const itemDoc = docs.get(entry.sourceDocId) || session.primaryDoc;
            return (
              <div
                key={entry.id}
                style={{
                  position: 'absolute',
                  top: `${displayIndex * THUMBNAIL_ITEM_HEIGHT}px`,
                  left: 0,
                  right: 0,
                }}
              >
                <ThumbnailItem
                  doc={itemDoc}
                  thumbnailCache={session.thumbnailCache}
                  entry={entry}
                  displayIndex={displayIndex}
                  isActive={entry.id === currentPageId}
                  isSelected={selectedPageIds.has(entry.id)}
                  onClick={(e) => {
                    onToggleSelect(entry.id, e.shiftKey, e.ctrlKey || e.metaKey);
                    onSelectPage(entry.id);
                  }}
                  onDragStart={handleDragStart}
                  onDragOver={handleDragOver}
                  onDrop={handleDrop}
                />
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
});
