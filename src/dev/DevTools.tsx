import React, { useCallback, useEffect } from 'react';
import type { DocumentOpener } from '../app/state/document-opener';
import type { SyntheticReply, SyntheticRequest } from './synthetic.worker';

/**
 * Phase 1H / H5: tools of the dev server only (App loads this module behind
 * `import.meta.env.DEV`, so a production build does not contain it): the "100-page
 * demo" button and `?synthetic=N`, which open a generated PDF.
 */

/**
 * Builds the synthetic PDF in its own short-lived worker (H2b.1): on the main thread
 * it was a long task right after the page loaded.
 */
function createSyntheticInWorker(options: SyntheticRequest): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./synthetic.worker.ts', import.meta.url), {
      type: 'module',
    });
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

const DevTools: React.FC<{ opener: DocumentOpener }> = ({ opener }) => {
  const loadSynthetic = useCallback(
    (pageCount: number) =>
      opener.open({
        name: null,
        read: () => createSyntheticInWorker({ pageCount, width: 612, height: 792 }),
      }),
    [opener]
  );

  // `?synthetic=100` opens a generated file at once
  useEffect(() => {
    const count = parseInt(new URLSearchParams(window.location.search).get('synthetic') ?? '', 10);
    if (!isNaN(count) && count > 0) void loadSynthetic(count);
  }, [loadSynthetic]);

  return (
    <button
      onClick={() => void loadSynthetic(100)}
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
      {/* Dev server only: not a translated text, so nothing of it ships */}
      100-page demo
    </button>
  );
};

export default DevTools;
