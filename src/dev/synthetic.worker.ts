/// <reference lib="webworker" />
// Phase 1H / H2b.1: builds the synthetic demo/test PDF (`?synthetic=N`, "100-Page
// Demo") off the main thread. Dev server only since H5 (see DevTools.tsx). On the main thread, compiling MuPDF and writing 100
// pages was one long task of 65-80 ms at CPU 4x right after the page loaded (part of
// the CI failure of `viewer.spec.ts` at 3c48a05, ADR-002). Loaded only when used.
//
// The helper is imported inside the handler, as in pdf.worker.ts: MuPDF waits for its
// WebAssembly with a top-level await, and a handler set after that await misses the
// message the page posts right after creating the worker.

import type { SyntheticPdfOptions } from './synthetic-pdf';

export type SyntheticRequest = SyntheticPdfOptions;
export type SyntheticReply = { ok: true; buffer: ArrayBuffer } | { ok: false; error: string };

self.onmessage = async (event: MessageEvent<SyntheticRequest>) => {
  try {
    const { createSyntheticPdf } = await import('./synthetic-pdf');
    const buffer = createSyntheticPdf(event.data);
    self.postMessage({ ok: true, buffer } satisfies SyntheticReply, [buffer]);
  } catch (err) {
    self.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    } satisfies SyntheticReply);
  }
};
