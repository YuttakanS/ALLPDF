import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage } from './errors/error-messages';
import { I18nProvider, useI18n } from './i18n';
import { DocumentOpener, choosePdfToOpen, type OpenerState } from './state/document-opener';
import { SessionStore, SessionStoreContext } from './state/session-store';
import { PdfViewer } from './viewer';
import { DropZone } from './viewer/DropZone';
import type { SyntheticReply, SyntheticRequest } from '../workers/synthetic.worker';
import { Icon } from './viewer/icons';

// Loaded only when a protected file is opened
const PasswordDialog = lazy(() => import('./viewer/PasswordDialog'));

/**
 * Builds the synthetic demo/test PDF in its own short-lived worker (H2b.1): on the
 * main thread it was a long task right after the page loaded.
 */
function createSyntheticInWorker(options: SyntheticRequest): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../workers/synthetic.worker.ts', import.meta.url), { type: 'module' });
    const done = () => worker.terminate();
    worker.onmessage = (event: MessageEvent<SyntheticReply>) => {
      done();
      if (event.data.ok) resolve(event.data.buffer);
      else reject(new Error(event.data.error));
    };
    worker.onerror = (event) => {
      done();
      reject(new Error(event.message || 'synthetic PDF worker failed'));
    };
    worker.postMessage(options);
  });
}

/** Inputs, text areas and editable content accept dropped text */
function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'INPUT';
}

export const AppContent: React.FC = () => {
  const { t } = useI18n();
  const [isIsolated, setIsIsolated] = useState<boolean>(false);
  const [store] = useState(() => new SessionStore());
  // Only App mirrors the session into React state; components inside the viewer read
  // the store with useSyncExternalStore. A useSyncExternalStore update always renders
  // synchronously, which here mounted the whole viewer inside the file-open
  // continuation; a normal state update mounts it in React's scheduler task, right
  // before the browser frame, as before H1a (viewer.spec long-task check).
  const [session, setSession] = useState(() => store.getState().session);
  useEffect(() => {
    setSession(store.getState().session);
    return store.subscribe(() => setSession(store.getState().session));
  }, [store]);
  const [opener] = useState(() => new DocumentOpener(store));
  const [openState, setOpenState] = useState<OpenerState>(() => opener.getState());
  useEffect(() => {
    setOpenState(opener.getState());
    return opener.subscribe(() => setOpenState(opener.getState()));
  }, [opener]);
  const isLoading = openState.status === 'loading';
  const errorMsg = openState.status === 'error' ? errorMessage(openState.error, t) : null;
  // Note about dropped files that were not opened (not a PDF, or more than one file)
  const [notice, setNotice] = useState<{ kind: 'error' | 'info'; text: string } | null>(null);

  // Dropping a file anywhere the app does not handle it must not make the browser
  // open the file in place of the app. Drop targets (start screen, viewer, password
  // dialog) call preventDefault first; this window listener blocks the default for
  // the rest. H1b.1: the same for a dragged link or text, which the browser would
  // otherwise follow (leaving the app and the open document), except over a text
  // field, where dropping text is normal editing.
  useEffect(() => {
    const blockFileDrop = (e: DragEvent) => {
      if (!e.dataTransfer || e.defaultPrevented) return;
      const hasFiles = Array.from(e.dataTransfer.types).includes('Files');
      if (!hasFiles && isTextField(e.target)) return;
      e.preventDefault();
      if (e.type === 'dragover') e.dataTransfer.dropEffect = 'none';
    };
    window.addEventListener('dragover', blockFileDrop);
    window.addEventListener('drop', blockFileDrop);
    return () => {
      window.removeEventListener('dragover', blockFileDrop);
      window.removeEventListener('drop', blockFileDrop);
    };
  }, []);

  // Every opened file starts a new session: the store ends the old one (page model,
  // selection, undo history, tile and thumbnail caches) and closes all of its
  // documents in the worker. A file that fails to open leaves the current session.
  const loadSynthetic = useCallback(
    (pageCount: number) =>
      opener.open({
        name: null,
        read: () => createSyntheticInWorker({ pageCount, width: 612, height: 792 }),
      }),
    [opener]
  );

  useEffect(() => {
    setIsIsolated(window.crossOriginIsolated === true);

    // Support automatic test harness loading via URL query ?synthetic=100
    const params = new URLSearchParams(window.location.search);
    const syntheticCount = params.get('synthetic');
    if (syntheticCount) {
      const count = parseInt(syntheticCount, 10);
      if (!isNaN(count) && count > 0) {
        void loadSynthetic(count);
      }
    }
  }, [loadSynthetic]);

  const submitPassword = useCallback((password: string) => void opener.submitPassword(password), [opener]);
  const cancelPassword = useCallback(() => opener.cancelPassword(), [opener]);

  const openFile = useCallback(
    (file: File) => opener.open({ name: file.name, size: file.size, read: () => file.arrayBuffer() }),
    [opener]
  );

  // Each file choice or drop takes a number; a drop whose PDF check finishes after a
  // later choice does nothing (the check reads file headers, so it is async)
  const choice = useRef(0);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    choice.current++;
    setNotice(null);
    void openFile(file);
  };

  // Several files dropped at once: open the first PDF and say which were not opened
  const handleDroppedFiles = async (files: File[]) => {
    const mine = ++choice.current;
    const { pdf, ignored } = await choosePdfToOpen(files);
    if (mine !== choice.current) return;
    if (!pdf) {
      setNotice({ kind: 'error', text: t('open.notPdf') });
      return;
    }
    setNotice(
      ignored.length > 0
        ? { kind: 'info', text: t('open.extraFilesIgnored', { name: pdf.name, count: ignored.length }) }
        : null
    );
    void openFile(pdf);
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
        width: '100vw',
        margin: 0,
      }}
    >
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '10px 20px',
          backgroundColor: '#1a73e8',
          color: '#ffffff',
          boxShadow: '0 2px 4px rgba(0,0,0,0.2)',
        }}
      >
        <div>
          <h1 style={{ margin: 0, fontSize: '1.25rem' }}>{t('app.title')}</h1>
          <span style={{ fontSize: '0.8rem', opacity: 0.9 }}>
            {t('app.tagline')} | {t('app.isolated')}{' '}
            <span data-testid="cross-origin-isolated-status">{String(isIsolated)}</span>
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <input
            type="file"
            accept="application/pdf"
            onChange={handleFileChange}
            data-testid="file-input"
            style={{ display: 'none' }}
            id="pdf-upload-input"
          />
          <label
            htmlFor="pdf-upload-input"
            data-testid="upload-btn"
            style={{
              padding: '6px 12px',
              backgroundColor: '#ffffff',
              color: '#1a73e8',
              borderRadius: '4px',
              cursor: 'pointer',
              fontWeight: 500,
              fontSize: '0.9rem',
            }}
          >
            {t('app.open')}
          </label>

          <button
            onClick={() => loadSynthetic(100)}
            data-testid="load-synthetic-100-btn"
            style={{
              padding: '6px 12px',
              backgroundColor: 'rgba(255,255,255,0.2)',
              color: '#ffffff',
              border: '1px solid rgba(255,255,255,0.4)',
              borderRadius: '4px',
              cursor: 'pointer',
              fontSize: '0.9rem',
            }}
          >
            {t('app.demo100')}
          </button>
        </div>
      </header>

      {errorMsg && (
        <div
          data-testid="error-toast"
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '10px 20px',
            backgroundColor: '#d93025',
            color: '#fff',
            fontWeight: 500,
          }}
        >
          <span>{errorMsg}</span>
          <button
            onClick={() => opener.dismissError()}
            data-testid="error-toast-close"
            aria-label={t('open.dismiss')}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'inherit' }}
          >
            <Icon name="close" />
          </button>
        </div>
      )}

      {notice && (
        <div
          data-testid="open-notice"
          role={notice.kind === 'error' ? 'alert' : 'status'}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '8px 20px',
            backgroundColor: notice.kind === 'error' ? '#fce8e6' : '#e8f0fe',
            color: notice.kind === 'error' ? '#a50e0e' : '#174ea6',
            fontWeight: 500,
          }}
        >
          <span>{notice.text}</span>
          <button
            onClick={() => setNotice(null)}
            aria-label={t('open.dismiss')}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'inherit' }}
          >
            <Icon name="close" />
          </button>
        </div>
      )}

      {openState.status === 'needsPassword' && (
        <Suspense fallback={null}>
          <PasswordDialog
            fileName={openState.fileName}
            wrongPassword={openState.wrongPassword}
            checking={openState.checking}
            onSubmit={submitPassword}
            onCancel={cancelPassword}
            onDropFiles={(files) => void handleDroppedFiles(files)}
          />
        </Suspense>
      )}

      {isLoading && (
        <div
          data-testid="loading-indicator"
          style={{
            padding: '20px',
            textAlign: 'center',
            color: '#555',
          }}
        >
          {t('app.loading')}
        </div>
      )}

      {session ? (
        <main style={{ flex: 1, position: 'relative', overflow: 'hidden' }}>
          <SessionStoreContext.Provider value={store}>
            <PdfViewer key={session.id} sessionId={session.id} />
          </SessionStoreContext.Provider>
        </main>
      ) : (
        <DropZone onFiles={(files) => void handleDroppedFiles(files)} fileInputId="pdf-upload-input" />
      )}
    </div>
  );
};

export const App: React.FC = () => {
  return (
    <I18nProvider>
      <AppContent />
    </I18nProvider>
  );
};
