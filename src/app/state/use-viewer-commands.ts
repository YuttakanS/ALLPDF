import { useMemo } from 'react';
import { PdfDocument } from '../../engine';
import { saveOrDownloadPdf } from '../../engine/export';
import { downloadFile, executeSplit, type SplitGroup, type SplitOutput } from '../../engine/split';
import type { DocExportPagesResult, PageExportSpec } from '../../shared/protocol';
import { errorMessage } from '../errors/error-messages';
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

/**
 * Phase 1H / H4: default name of the exported file, from the name of the opened file:
 * `รายงาน.pdf` -> `รายงาน_แก้ไข.pdf`. A document without a file name gets the default.
 */
export function exportFileName(sourceName: string | null, t: Translate): string {
  const base = (sourceName ?? '').replace(/\.pdf$/i, '').trim();
  return base ? `${base}_${t('export.editedSuffix')}.pdf` : `${t('export.defaultName')}.pdf`;
}

/** Name of the session's opened file for messages. */
function primaryName(store: SessionStore, session: Session, t: Translate): string {
  return store.getState().docMeta[session.primaryDoc.docId]?.name ?? t('doc.untitled');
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
          if (!(await looksLikePdf(file))) {
            if (live()) store.showToast(t('toast.mergeNotPdf', { name: file.name }), 'error');
            continue;
          }
          if (!live()) return;
          // H3: refused before the bytes are read, with the reason; the next file goes on
          const mb = (bytes: number) => Math.ceil(bytes / (1024 * 1024));
          if (file.size > MAX_FILE_BYTES) {
            store.showToast(
              t('toast.fileTooLarge', {
                name: file.name,
                size: mb(file.size),
                max: mb(MAX_FILE_BYTES),
              }),
              'warning'
            );
            continue;
          }
          if (store.sessionBytes() + file.size > MAX_SESSION_BYTES) {
            store.showToast(
              t('toast.totalTooLarge', { name: file.name, max: mb(MAX_SESSION_BYTES) }),
              'warning'
            );
            continue;
          }
          let newDoc: PdfDocument;
          // Counted against the ceiling from now on, so a second merge started
          // meanwhile sees this file (it is registered only once it is open)
          const release = store.reserveBytes(file.size);
          try {
            const buffer = await file.arrayBuffer();
            if (!live()) return;
            newDoc = await deps.openMergeDocument(buffer, session.primaryDoc);
          } catch (err) {
            // H4: say which file failed and why; the other files still merge
            if (!live()) return;
            console.error('Failed to open PDF for merge:', err);
            store.showToast(
              t('toast.mergeFailed', { name: file.name, reason: errorMessage(err, t) }),
              'error'
            );
            continue;
          } finally {
            release();
          }
          if (!live()) {
            // A new file replaced this session while the merge was loading
            await newDoc.close();
            return;
          }
          store.registerDocument(newDoc, file.name, file.size);
          try {
            await store.loadDocSizes(newDoc);
          } catch (err) {
            // Review of H3 + H4: a file whose pages cannot be measured is not added.
            // It leaves the session again (closed, no bytes counted) and the user
            // is told which file; the files after it still merge
            if (!live()) return;
            console.error('Failed to read page sizes for merge:', err);
            store.unregisterDocument(newDoc);
            store.showToast(
              t('toast.mergeFailed', { name: file.name, reason: errorMessage(err, t) }),
              'error'
            );
            continue;
          }
          // Once registered, the document belongs to the session and closes with it
          if (!live()) return;
          session.pageModel.addDocumentPages(newDoc.docId, newDoc.pageCount);
          store.showToast(t('toast.mergeSuccess', { count: newDoc.pageCount }), 'success');
        }
      } catch (err) {
        if (live()) {
          console.error('Failed to merge:', err);
          store.showToast(t('toast.mergeStopped', { reason: errorMessage(err, t) }), 'error');
        }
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
      const name = primaryName(store, session, t);
      store.setBusy(true, t('progress.loading'));
      try {
        const output = await deps.runSplit(
          session.primaryDoc,
          selectActivePages(store.getState()),
          groups
        );
        // The user opened another file meanwhile: drop the old document's result
        if (!live()) {
          // H4: and say so in the file that is open now
          if (store.session) store.showToast(t('toast.splitCancelled', { name }), 'warning');
          return;
        }
        deps.download(output);
        store.showToast(t('toast.splitSuccess'), 'success');
      } catch (err) {
        if (!live()) return;
        console.error('Failed to split PDF:', err);
        store.showToast(t('toast.splitFailed', { reason: errorMessage(err, t) }), 'error');
      } finally {
        if (live()) store.setBusy(false);
      }
    },

    exportPdf: async () => {
      const session = store.session;
      const active = selectActivePages(store.getState());
      if (!session) return;
      if (active.length === 0) {
        // H4: before, the button did nothing and said nothing
        store.showToast(t('toast.exportNoPages'), 'warning');
        return;
      }
      const live = isLive(store, session);
      const name = primaryName(store, session, t);
      const sourceName = store.getState().docMeta[session.primaryDoc.docId]?.name ?? null;

      store.setBusy(true, t('progress.loading'));
      const specs: PageExportSpec[] = active.map((p) => ({
        sourceDocId: p.sourceDocId,
        sourcePageIndex: p.sourcePageIndex,
        rotationDelta: p.rotationDelta,
      }));
      try {
        const result = await deps.exportPages(session.primaryDoc, specs);
        // The user opened another file meanwhile: drop the old document's result
        if (!live()) {
          // H4: and say so in the file that is open now
          if (store.session) store.showToast(t('toast.exportCancelled', { name }), 'warning');
          return;
        }
        // The file names are taken now: a document may be closed while the banner shows
        const docMeta = store.getState().docMeta;
        const warnings = (result.warnings ?? []).map((w) => ({
          ...w,
          name: docMeta[w.docId]?.name ?? null,
        }));
        store.setExportWarnings(warnings.length > 0 ? warnings : null);
        await deps.saveExport(result.buffer, exportFileName(sourceName, t));
        // H1b.1: the save (e.g. the browser's save dialog) may outlast the session
        if (live()) store.showToast(t('toast.exportSuccess'), 'success');
      } catch (err) {
        // The user closed the save dialog: not a failure, nothing to say
        const cancelled = (err as { name?: unknown } | null)?.name === 'AbortError';
        if (live() && !cancelled) {
          console.error('Failed to export PDF:', err);
          store.showToast(t('toast.exportFailed', { reason: errorMessage(err, t) }), 'error');
        }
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
