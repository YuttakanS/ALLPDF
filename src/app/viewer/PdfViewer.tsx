import React, { useCallback, useEffect, useRef } from 'react';
import { exportWarningText } from '../errors/export-warnings';
import { useI18n } from '../i18n';
import {
  selectActivePageCount,
  selectIsMobile,
  selectSelectedActiveIndices,
} from '../state/selectors';
import { useSessionSelector, useSessionStore } from '../state/session-store';
import { useViewerCommands } from '../state/use-viewer-commands';
import { HelpDialog } from './HelpDialog';
import { ProgressIndicator } from './ProgressIndicator';
import { SplitDialog } from './SplitDialog';
import { ThumbnailSidebar } from './ThumbnailSidebar';
import { ToastContainer } from './ToastContainer';
import { Toolbar } from './Toolbar';
import { ViewerViewport } from './ViewerViewport';
import { Icon } from './icons';

/** H4: Delete and Backspace remove pages only while the focus is in one of these */
const PAGE_KEY_AREAS = '[data-testid="viewer-container"], [data-testid="thumbnail-sidebar"]';

/**
 * Viewer shell. Phase 1H / H1a: all document and UI state lives in the session store
 * (`src/app/state/session-store.ts`); this component only lays out the toolbar,
 * sidebar, page viewport and dialogs, and wires keyboard shortcuts and file drops.
 * It renders nothing until a session is open.
 */
export interface PdfViewerProps {
  /** Session this viewer instance belongs to (App remounts the viewer per session). */
  sessionId: number;
}

export const PdfViewer: React.FC<PdfViewerProps> = ({ sessionId }) => {
  const { t } = useI18n();
  const store = useSessionStore();
  const commands = useViewerCommands();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const session = useSessionSelector((s) => s.session);
  const isMobile = useSessionSelector(selectIsMobile);
  const showSidebar = useSessionSelector((s) => s.showSidebar);
  const showSplitDialog = useSessionSelector((s) => s.showSplitDialog);
  const showHelpDialog = useSessionSelector((s) => s.showHelpDialog);
  const exportWarnings = useSessionSelector((s) => s.exportWarnings);
  const toasts = useSessionSelector((s) => s.toasts);
  const isBusy = useSessionSelector((s) => s.isBusy);
  const busyMessage = useSessionSelector((s) => s.busyMessage);
  const activePageCount = useSessionSelector(selectActivePageCount);
  const selectedActiveIndices = useSessionSelector(selectSelectedActiveIndices);

  const openMergePicker = useCallback(() => fileInputRef.current?.click(), []);
  const dismissToast = useCallback((id: string) => store.dismissToast(id), [store]);
  const closeHelp = useCallback(() => store.setFlag('showHelpDialog', false), [store]);
  const closeSplit = useCallback(() => store.setFlag('showSplitDialog', false), [store]);
  const selectPageOnMobile = useCallback(
    (id: string) => {
      store.scrollToPageId(id);
      store.setFlag('showSidebar', false);
    },
    [store]
  );

  // Keyboard shortcuts. H1b.1: none while a dialog is open (password, help, split):
  // keys belong to the dialog then, and e.g. Delete must not remove a page behind it.
  // H2a.1: the exception is F1/? while Help is the only open dialog, so the key that
  // opened Help closes it again.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (['INPUT', 'TEXTAREA'].includes((e.target as HTMLElement)?.tagName)) {
        return;
      }
      const isHelpKey = e.key === 'F1' || (e.key === '?' && !e.ctrlKey && !e.metaKey);
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (dialogs.length > 0) {
        const onlyHelpOpen =
          dialogs.length === 1 && dialogs[0]?.getAttribute('data-testid') === 'help-dialog';
        if (!(isHelpKey && onlyHelpOpen)) return;
      }
      if (isHelpKey) {
        e.preventDefault();
        store.toggleFlag('showHelpDialog');
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        if (e.key === 'z' && !e.shiftKey) {
          e.preventDefault();
          commands.undo();
        } else if (e.key === 'y' || (e.key === 'z' && e.shiftKey)) {
          e.preventDefault();
          commands.redo();
        } else if (e.key === 'a') {
          e.preventDefault();
          store.selectAll();
        } else if (e.key === '=' || e.key === '+') {
          e.preventDefault();
          store.zoomIn();
        } else if (e.key === '-') {
          e.preventDefault();
          store.zoomOut();
        } else if (e.key === '0') {
          e.preventDefault();
          store.fitWidth();
        }
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        // H4: only while the focus is in the pages or the thumbnails. With the focus
        // on a toolbar button or anywhere else the key does not remove a page.
        if (!(e.target instanceof Element) || !e.target.closest(PAGE_KEY_AREAS)) return;
        e.preventDefault();
        commands.deletePages();
      } else if (e.key === 'Escape') {
        store.clearSelection();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [store, commands]);

  // Do not remove this guard: `session` has two sources on purpose (H1a review).
  // It lives in the store and, as a copy, in App's React state. App keeps the copy
  // because a useSyncExternalStore update renders synchronously; mounting the viewer
  // that way made a ~55 ms long task inside the file-open continuation
  // (viewer.spec.ts:75). App's copy is therefore updated one React task later.
  // (Until H2a `tileRenderCount` also had a React-state copy; it is store-only now.)
  // Between the store switching to a new session and App remounting the viewer, this
  // instance (keyed by the old session) would read the new session from the store.
  // Rendering nothing in that gap keeps it from showing or requesting the new pages.
  if (!session || session.id !== sessionId) return null;

  // Drag and drop onto the viewer merges files into the session
  const handleDragOver = (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
  };
  const handleDrop = (e: React.DragEvent) => {
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      e.preventDefault();
      void commands.addFiles(e.dataTransfer.files);
    }
  };

  return (
    <div
      data-testid="pdf-viewer"
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100vh',
        backgroundColor: '#f1f3f4',
        overflow: 'hidden',
      }}
    >
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
      <ProgressIndicator isLoading={isBusy} message={busyMessage} />
      <HelpDialog isOpen={showHelpDialog} onClose={closeHelp} />

      {/* Hidden File Input for Merge */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".pdf,application/pdf"
        data-testid="file-merge-input"
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files) {
            void commands.addFiles(e.target.files);
            e.target.value = '';
          }
        }}
      />

      <SplitDialog
        isOpen={showSplitDialog}
        onClose={closeSplit}
        totalActivePages={activePageCount}
        selectedActiveIndices={selectedActiveIndices}
        onExecuteSplit={commands.executeSplit}
      />

      <Toolbar onMergeClick={openMergePicker} />

      {exportWarnings && (
        <div
          data-testid="export-warnings-banner"
          style={{
            backgroundColor: '#fef7e0',
            borderBottom: '1px solid #fce8b2',
            color: '#b06000',
            padding: '6px 16px',
            fontSize: '0.8rem',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            zIndex: 9,
          }}
        >
          <span>
            <Icon name="warning" /> {t('warning.prefix')}{' '}
            {exportWarnings.map((w) => exportWarningText(w, t)).join(' | ')}
          </span>
          <button
            onClick={() => store.setExportWarnings(null)}
            aria-label={t('warning.dismiss')}
            style={{
              background: 'none',
              border: 'none',
              cursor: 'pointer',
              color: '#b06000',
              fontWeight: 600,
            }}
          >
            <Icon name="close" />
          </button>
        </div>
      )}

      {/* Main Body: Sidebar + Virtualized Page Viewport */}
      <div style={{ display: 'flex', flex: 1, overflow: 'hidden', position: 'relative' }}>
        {isMobile ? (
          showSidebar && (
            <div
              data-testid="mobile-bottom-sheet"
              style={{
                position: 'fixed',
                bottom: 0,
                left: 0,
                right: 0,
                height: '50vh',
                backgroundColor: '#ffffff',
                borderTop: '2px solid #dadce0',
                boxShadow: '0 -4px 16px rgba(0,0,0,0.2)',
                zIndex: 500,
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 12px',
                  borderBottom: '1px solid #e0e0e0',
                  backgroundColor: '#f8f9fa',
                }}
              >
                <span style={{ fontWeight: 600, fontSize: '0.9rem' }}>
                  {t('toolbar.toggleSidebar')}
                </span>
                <button
                  data-testid="close-mobile-sheet-btn"
                  onClick={() => store.setFlag('showSidebar', false)}
                  style={{
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    fontSize: '1.1rem',
                  }}
                >
                  <Icon name="close" />
                </button>
              </div>
              <div style={{ flex: 1, overflow: 'hidden' }}>
                <ThumbnailSidebar onSelectPage={selectPageOnMobile} isOpen={true} />
              </div>
            </div>
          )
        ) : (
          <ThumbnailSidebar isOpen={showSidebar} />
        )}

        <ViewerViewport />
      </div>
    </div>
  );
};
