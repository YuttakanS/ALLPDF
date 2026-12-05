import { useMemo } from 'react';
import { PdfDocument } from '../../engine';
import { saveOrDownloadPdf } from '../../engine/export';
import { downloadFile, executeSplit, type SplitGroup, type SplitOutput } from '../../engine/split';
import type { DocExportPagesResult, PageExportSpec } from '../../shared/protocol';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n';
import { MAX_FILE_BYTES, MAX_SESSION_BYTES } from '../../shared/limits';
import { looksLikePdf } from './document-opener';
import { selectActivePages } from './selectors';
import { type Session, type SessionStore, useSessionStore } from './session-store';

/**
 * Phase 1H / H1a: user commands of the viewer (toolbar, keyboard, sidebar).
 * They combine store actions with translated toast messages. Behaviour is the same
 * as the handlers that lived in PdfViewer.tsx before H1a.
 */
export interface ViewerCommands {
  rotate: (degrees: 90 | -90 | 180) => void;
  deletePages: () => void;
  moveUp: () => void;
  moveDown: () => void;
  undo: () => void;
  redo: () => void;
  addFiles: (files: FileList | File[]) => Promise<void>;
  removeDocument: (docId: string) => void;
  executeSplit: (groups: SplitGroup[]) => Promise<void>;
  exportPdf: () => Promise<void>;
}

type Translate = (key: TranslationKey, params?: Record<string, string | number>) => string;

/** I/O used by the async commands; unit tests replace them to control timing. */
export interface ViewerCommandDeps {
  openMergeDocument: (buffer: ArrayBuffer, primary: PdfDocument) => Promise<PdfDocument>;
  exportPages: (primary: PdfDocument, specs: PageExportSpec[]) => Promise<DocExportPagesResult>;
  saveExport: (buffer: ArrayBuffer, fileName: string) => Promise<unknown>;
  runSplit: (
    primary: PdfDocument,
    pages: ReturnType<typeof selectActivePages>,
    groups: SplitGroup[]
  ) => Promise<SplitOutput>;
  download: (output: SplitOutput) => void;
}

export const defaultViewerCommandDeps: ViewerCommandDeps = {
  openMergeDocument: (buffer, primary) => PdfDocument.open(buffer, { client: primary.client }),
  exportPages: (primary, specs) => primary.client.exportPages(specs),
  saveExport: (buffer, fileName) => saveOrDownloadPdf(buffer, fileName),
  runSplit: (primary, pages, groups) =>
    executeSplit(pages, groups, (specs) => primary.client.exportPages(specs), 'split_document'),
  download: downloadFile,
};

/**
 * Phase 1H / H1a.1: an async command remembers the session it started in. When the
 * user has opened another file by the time it finishes, it writes nothing (state,
 * busy flag, toast) and does not save or download the old document's result.
 */
function isLive(store: SessionStore, session: Session): () => boolean {
  return () => store.session === session;
}

export function createViewerCommands(
  store: SessionStore,
  t: Translate,
  deps: ViewerCommandDeps = defaultViewerCommandDeps
): ViewerCommands {
  return {
    rotate: (degrees) => {
      store.rotate(degrees);
      store.showToast(t('toast.rotateSuccess'), 'success');
    },
    deletePages: () => {
      store.deleteTargets();
      store.showToast(t('toast.deleteSuccess'), 'info');
    },
    moveUp: () => {
      store.moveTargets('up');
      store.showToast(t('toast.moveSuccess'), 'info');
    },
    moveDown: () => {
      store.moveTargets('down');
      store.showToast(t('toast.moveSuccess'), 'info');
    },
    undo: () => {
      if (store.undo()) store.showToast(t('toast.undoSuccess'), 'info');
    },
    redo: () => {
      if (store.redo()) store.showToast(t('toast.redoSuccess'), 'info');
    },

    addFiles: async (files) => {
      const session = store.session;
      if (!session) return;
      const live = isLive(store, session);
      const list = Array.from(files);
      store.setBusy(true, t('progress.loading'));
      try {
        for (const file of list) {
          // H1b.1: also PDFs without a .pdf name or MIME type (checked by header)
          if (!(await looksLikePdf(file))) continue;
          if (!live()) return;
          // H3: refused before the bytes are read, with the reason; the next file goes on
          const mb = (bytes: number) => Math.ceil(bytes / (1024 * 1024));
          if (file.size > MAX_FILE_BYTES) {
            store.showToast(
              t('toast.fileTooLarge', { name: file.name, size: mb(file.size), max: mb(MAX_FILE_BYTES) }),
              'warning'
            );
            continue;
          }
          if (store.sessionBytes() + file.size > MAX_SESSION_BYTES) {
            store.showToast(t('toast.totalTooLarge', { name: file.name, max: mb(MAX_SESSION_BYTES) }), 'warning');
            continue;
          }
          const buffer = await file.arrayBuffer();
          if (!live()) return;
          const newDoc = await deps.openMergeDocument(buffer, session.primaryDoc);
          if (!live()) {
            // A new file replaced this session while the merge was loading
            await newDoc.close();
            return;
          }
          store.registerDocument(newDoc, file.name, file.size);
          await store.loadDocSizes(newDoc);
          // Once registered, the document belongs to the session and closes with it
          if (!live()) return;
          session.pageModel.addDocumentPages(newDoc.docId, newDoc.pageCount);
          store.showToast(t('toast.mergeSuccess', { count: newDoc.pageCount }), 'success');
        }
      } catch (err) {
        if (live()) console.error('Failed to open PDF for merge:', err);
      } finally {
        if (live()) store.setBusy(false);
      }
    },
    removeDocument: (docId) => {
      store.removeDocument(docId);
      store.showToast(t('toast.removeDocSuccess'), 'info');
    },

    executeSplit: async (groups) => {
      const session = store.session;
      if (!session) return;
      const live = isLive(store, session);
      store.setBusy(true, t('progress.loading'));
      try {
        const output = await deps.runSplit(session.primaryDoc, selectActivePages(store.getState()), groups);
        // The user opened another file meanwhile: drop the old document's result
        if (!live()) return;
        deps.download(output);
        store.showToast(t('toast.splitSuccess'), 'success');
      } finally {
        if (live()) store.setBusy(false);
      }
    },

    exportPdf: async () => {
      const session = store.session;
      const active = selectActivePages(store.getState());
      if (!session || active.length === 0) return;
      const live = isLive(store, session);

      store.setBusy(true, t('progress.loading'));
      const specs: PageExportSpec[] = active.map((p) => ({
        sourceDocId: p.sourceDocId,
        sourcePageIndex: p.sourcePageIndex,
        rotationDelta: p.rotationDelta,
      }));
      try {
        const result = await deps.exportPages(session.primaryDoc, specs);
        // The user opened another file meanwhile: drop the old document's result
        if (!live()) return;
        store.setExportWarnings(result.warnings && result.warnings.length > 0 ? result.warnings : null);
        await deps.saveExport(result.buffer, 'เอกสาร_ส่งออก.pdf');
        // H1b.1: the save (e.g. the browser's save dialog) may outlast the session
        if (live()) store.showToast(t('toast.exportSuccess'), 'success');
      } catch (err) {
        if (live()) console.error('Failed to export PDF:', err);
      } finally {
        if (live()) store.setBusy(false);
      }
    },
  };
}

export function useViewerCommands(): ViewerCommands {
  const store = useSessionStore();
  const { t } = useI18n();
  return useMemo(() => createViewerCommands(store, t), [store, t]);
}
