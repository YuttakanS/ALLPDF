import { useMemo } from 'react';
import { PdfDocument } from '../../engine';
import { saveOrDownloadPdf } from '../../engine/export';
import { downloadFile, executeSplit, type SplitGroup } from '../../engine/split';
import type { PageExportSpec } from '../../shared/protocol';
import { useI18n } from '../i18n';
import { selectActivePages } from './selectors';
import { useSessionStore } from './session-store';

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

export function useViewerCommands(): ViewerCommands {
  const store = useSessionStore();
  const { t } = useI18n();

  return useMemo<ViewerCommands>(() => {
    const primaryClient = () => store.session?.primaryDoc.client;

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
            const newDoc = await PdfDocument.open(buffer, { client: session.primaryDoc.client });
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
        const client = primaryClient();
        if (!client) return;
        store.setBusy(true, t('progress.loading'));
        try {
          const output = await executeSplit(
            selectActivePages(store.getState()),
            groups,
            (specs) => client.exportPages(specs),
            'split_document'
          );
          downloadFile(output);
          store.showToast(t('toast.splitSuccess'), 'success');
        } finally {
          store.setBusy(false);
        }
      },

      exportPdf: async () => {
        const client = primaryClient();
        const active = selectActivePages(store.getState());
        if (!client || active.length === 0) return;

        store.setBusy(true, t('progress.loading'));
        const specs: PageExportSpec[] = active.map((p) => ({
          sourceDocId: p.sourceDocId,
          sourcePageIndex: p.sourcePageIndex,
          rotationDelta: p.rotationDelta,
        }));
        try {
          const result = await client.exportPages(specs);
          store.setExportWarnings(result.warnings && result.warnings.length > 0 ? result.warnings : null);
          await saveOrDownloadPdf(result.buffer, 'เอกสาร_ส่งออก.pdf');
          store.showToast(t('toast.exportSuccess'), 'success');
        } catch (err) {
          console.error('Failed to export PDF:', err);
        } finally {
          store.setBusy(false);
        }
      },
    };
  }, [store, t]);
}
