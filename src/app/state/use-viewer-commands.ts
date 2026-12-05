import { useMemo } from 'react';
import { PdfDocument } from '../../engine';
import { saveOrDownloadPdf } from '../../engine/export';
import { downloadFile, executeSplit, type SplitGroup, type SplitOutput } from '../../engine/split';
import type { DocExportPagesResult, PageExportSpec } from '../../shared/protocol';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n';
import { selectActivePages } from './selectors';
import { type SessionStore, useSessionStore } from './session-store';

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
      const list = Array.from(files);
      store.setBusy(true, t('progress.loading'));
      try {
        for (const file of list) {
          if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
            continue;
          }
          const buffer = await file.arrayBuffer();
          const newDoc = await deps.openMergeDocument(buffer, session.primaryDoc);
          if (store.session !== session) {
            // A new file replaced this session while the merge was loading
            await newDoc.close();
            return;
          }
          store.registerDocument(newDoc, file.name);
          await store.loadDocSizes(newDoc);
          session.pageModel.addDocumentPages(newDoc.docId, newDoc.pageCount);
          store.showToast(t('toast.mergeSuccess', { count: newDoc.pageCount }), 'success');
        }
      } catch (err) {
        console.error('Failed to open PDF for merge:', err);
      } finally {
        store.setBusy(false);
      }
    },

    removeDocument: (docId) => {
      store.removeDocument(docId);
      store.showToast(t('toast.removeDocSuccess'), 'info');
    },

    executeSplit: async (groups) => {
      const primary = store.session?.primaryDoc;
      if (!primary) return;
      store.setBusy(true, t('progress.loading'));
      try {
        const output = await deps.runSplit(primary, selectActivePages(store.getState()), groups);
        deps.download(output);
        store.showToast(t('toast.splitSuccess'), 'success');
      } finally {
        store.setBusy(false);
      }
    },

    exportPdf: async () => {
      const primary = store.session?.primaryDoc;
      const active = selectActivePages(store.getState());
      if (!primary || active.length === 0) return;

      store.setBusy(true, t('progress.loading'));
      const specs: PageExportSpec[] = active.map((p) => ({
        sourceDocId: p.sourceDocId,
        sourcePageIndex: p.sourcePageIndex,
        rotationDelta: p.rotationDelta,
      }));
      try {
        const result = await deps.exportPages(primary, specs);
        store.setExportWarnings(result.warnings && result.warnings.length > 0 ? result.warnings : null);
        await deps.saveExport(result.buffer, 'เอกสาร_ส่งออก.pdf');
        store.showToast(t('toast.exportSuccess'), 'success');
      } catch (err) {
        console.error('Failed to export PDF:', err);
      } finally {
        store.setBusy(false);
      }
    },
  };
}

export function useViewerCommands(): ViewerCommands {
  const store = useSessionStore();
  const { t } = useI18n();
  return useMemo(() => createViewerCommands(store, t), [store, t]);
}
