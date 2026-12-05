import React, { memo } from 'react';
import { useI18n } from '../i18n';
import { countRender } from '../state/render-counters';
import { selectActivePageCount, selectCanRedo, selectCanUndo } from '../state/selectors';
import { useSessionSelector, useSessionStore } from '../state/session-store';
import { useViewerCommands } from '../state/use-viewer-commands';
import { Icon } from './icons';

export interface ToolbarProps {
  /** Opens the hidden file input used for merging */
  onMergeClick: () => void;
}

const groupStyle: React.CSSProperties = {
  display: 'flex',
  gap: '4px',
  marginLeft: '6px',
  borderLeft: '1px solid #dadce0',
  paddingLeft: '6px',
};

/**
 * Live tile counter: its own component so tile renders do not re-render the toolbar.
 * Phase 1H / H2a: reads the count straight from the store. Until H2a it mirrored the
 * count into batched React state, because a synchronous store render per tile re-ran
 * the old PageView tile effect (8.8 instead of 2.8 renders per tile). With the tile
 * scheduler a render requests nothing; 3 alternating runs each (100 pages DPR 2 and
 * 500 pages DPR 1) gave the same renders per tile (1.00), queue drain and long tasks
 * (none) for both ways, so the copy is gone (ADR-002).
 */
const TileCounter: React.FC = () => {
  const { t } = useI18n();
  const tileRenderCount = useSessionSelector((s) => s.tileRenderCount);
  const session = useSessionSelector((s) => s.session);
  return (
    <span
      data-testid="live-tile-count"
      style={{ fontSize: '0.8rem', color: '#666', marginLeft: '12px' }}
    >
      {t('toolbar.renderedTiles')}: {tileRenderCount} | {t('toolbar.cached')}:{' '}
      {session?.tileCache.size ?? 0}
    </span>
  );
};

/**
 * Viewer toolbar (Phase 1H / H1a: moved out of PdfViewer). Subscribes only to the
 * slices it shows, so scrolling re-renders it only when the current page changes.
 */
export const Toolbar = memo(function Toolbar({ onMergeClick }: ToolbarProps) {
  if (__ALLPDF_METRICS__) countRender('toolbar');
  const { t, locale, toggleLocale } = useI18n();
  const store = useSessionStore();
  const commands = useViewerCommands();

  const zoom = useSessionSelector((s) => s.zoom);
  const pageInput = useSessionSelector((s) => s.pageInput);
  const pageCount = useSessionSelector(selectActivePageCount);
  const canUndo = useSessionSelector(selectCanUndo);
  const canRedo = useSessionSelector(selectCanRedo);
  const showSidebar = useSessionSelector((s) => s.showSidebar);

  return (
    <header
      data-testid="viewer-toolbar"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        padding: '6px 12px',
        backgroundColor: '#ffffff',
        borderBottom: '1px solid #dadce0',
        boxShadow: '0 1px 2px rgba(0,0,0,0.06)',
        zIndex: 10,
        flexWrap: 'wrap',
      }}
    >
      <button
        onClick={() => store.toggleFlag('showSidebar')}
        data-testid="toggle-sidebar-btn"
        title={t('toolbar.toggleSidebar')}
        style={{
          padding: '4px 8px',
          backgroundColor: showSidebar ? '#e8f0fe' : '#f1f3f4',
          color: showSidebar ? '#1a73e8' : '#3c4043',
          border: '1px solid #dadce0',
          borderRadius: '4px',
          cursor: 'pointer',
        }}
      >
        <Icon name="menu" /> {t('toolbar.toggleSidebar')}
      </button>

      {/* Zoom controls */}
      <button
        onClick={() => store.zoomOut()}
        data-testid="zoom-out-btn"
        title={t('toolbar.zoomOut')}
      >
        -
      </button>
      <span data-testid="zoom-display" style={{ minWidth: '44px', textAlign: 'center' }}>
        {Math.round(zoom * 100)}%
      </span>
      <button onClick={() => store.zoomIn()} data-testid="zoom-in-btn" title={t('toolbar.zoomIn')}>
        +
      </button>
      <button
        onClick={() => store.fitWidth()}
        data-testid="fit-width-btn"
        title={t('toolbar.fitWidth')}
      >
        {t('toolbar.fitWidth')}
      </button>
      <button
        onClick={() => store.fitPage()}
        data-testid="fit-page-btn"
        title={t('toolbar.fitPage')}
      >
        {t('toolbar.fitPage')}
      </button>

      {/* Undo / Redo controls */}
      <div style={groupStyle}>
        <button
          onClick={commands.undo}
          disabled={!canUndo}
          data-testid="undo-btn"
          title={t('toolbar.undo')}
          style={{
            padding: '4px 8px',
            cursor: canUndo ? 'pointer' : 'not-allowed',
            opacity: canUndo ? 1 : 0.5,
          }}
        >
          <Icon name="undo" /> {t('toolbar.undo')}
        </button>
        <button
          onClick={commands.redo}
          disabled={!canRedo}
          data-testid="redo-btn"
          title={t('toolbar.redo')}
          style={{
            padding: '4px 8px',
            cursor: canRedo ? 'pointer' : 'not-allowed',
            opacity: canRedo ? 1 : 0.5,
          }}
        >
          <Icon name="redo" /> {t('toolbar.redo')}
        </button>
      </div>

      {/* Page Operations Actions */}
      <div style={groupStyle}>
        <button
          onClick={() => commands.rotate(90)}
          data-testid="rotate-cw-btn"
          title={t('toolbar.rotateCw')}
        >
          <Icon name="rotateCw" /> 90°
        </button>
        <button
          onClick={() => commands.rotate(-90)}
          data-testid="rotate-ccw-btn"
          title={t('toolbar.rotateCcw')}
        >
          <Icon name="rotateCcw" /> -90°
        </button>
        <button
          onClick={() => commands.rotate(180)}
          data-testid="rotate-180-btn"
          title={t('toolbar.rotate180')}
        >
          180°
        </button>
        <button
          onClick={commands.deletePages}
          data-testid="delete-page-btn"
          title={t('toolbar.delete')}
          style={{ color: '#d93025' }}
        >
          <Icon name="trash" /> {t('toolbar.delete')}
        </button>
        <button onClick={commands.moveUp} data-testid="move-up-btn" title={t('toolbar.moveUp')}>
          <Icon name="arrowUp" /> {t('toolbar.moveUp')}
        </button>
        <button
          onClick={commands.moveDown}
          data-testid="move-down-btn"
          title={t('toolbar.moveDown')}
        >
          <Icon name="arrowDown" /> {t('toolbar.moveDown')}
        </button>
      </div>

      {/* Merge, Split and Export Actions */}
      <div style={groupStyle}>
        <button
          onClick={onMergeClick}
          data-testid="merge-file-btn"
          title={t('toolbar.merge')}
          style={{
            padding: '4px 8px',
            backgroundColor: '#e8f0fe',
            color: '#1a73e8',
            border: '1px solid #c2e7ff',
            borderRadius: '4px',
            cursor: 'pointer',
            fontWeight: 500,
          }}
        >
          <Icon name="plus" /> {t('toolbar.merge')}
        </button>
        <button
          onClick={() => store.setFlag('showSplitDialog', true)}
          data-testid="open-split-btn"
          title={t('toolbar.split')}
          style={{
            padding: '4px 8px',
            backgroundColor: '#fef7e0',
            color: '#b06000',
            border: '1px solid #fce8b2',
            borderRadius: '4px',
            cursor: 'pointer',
            fontWeight: 500,
          }}
        >
          <Icon name="scissors" /> {t('toolbar.split')}
        </button>
        <button
          onClick={() => void commands.exportPdf()}
          data-testid="export-pdf-btn"
          title={t('toolbar.export')}
          style={{
            padding: '4px 8px',
            backgroundColor: '#188038',
            color: '#ffffff',
            border: 'none',
            borderRadius: '4px',
            cursor: 'pointer',
            fontWeight: 500,
          }}
        >
          <Icon name="save" /> {t('toolbar.export')}
        </button>
      </div>

      {/* Utilities: Help & Language Switcher */}
      <div style={groupStyle}>
        <button
          onClick={() => store.setFlag('showHelpDialog', true)}
          data-testid="help-btn"
          title={t('toolbar.help')}
          style={{
            padding: '4px 8px',
            backgroundColor: '#f1f3f4',
            color: '#3c4043',
            border: '1px solid #dadce0',
            borderRadius: '4px',
            cursor: 'pointer',
            fontWeight: 600,
          }}
        >
          ? {t('toolbar.help')}
        </button>
        <button
          onClick={toggleLocale}
          data-testid="language-toggle-btn"
          title={t('toolbar.language')}
          style={{
            padding: '4px 8px',
            backgroundColor: '#ffffff',
            color: '#1a73e8',
            border: '1px solid #1a73e8',
            borderRadius: '4px',
            cursor: 'pointer',
            fontWeight: 600,
          }}
        >
          <Icon name="globe" /> {locale.toUpperCase()}
        </button>
      </div>

      <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '8px' }}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            store.submitPageInput();
          }}
          style={{ display: 'inline' }}
        >
          <span>{t('toolbar.page')} </span>
          <input
            type="text"
            data-testid="page-number-input"
            value={pageInput}
            onChange={(e) => store.setPageInput(e.target.value)}
            style={{ width: '42px', textAlign: 'center' }}
          />
          <span data-testid="page-count">
            {' '}
            {t('toolbar.of')} {pageCount}
          </span>
        </form>
        <TileCounter />
      </div>
    </header>
  );
});
