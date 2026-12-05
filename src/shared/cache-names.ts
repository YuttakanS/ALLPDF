/**
 * Phase 1H / H5: Cache Storage name of the engine's WebAssembly file. The service
 * worker (vite.config.ts, CacheFirst for `.wasm`) reads from it and the PDF worker
 * writes to it after first use (src/workers/wasm-cache.ts).
 */
export const WASM_CACHE_NAME = 'allpdf-wasm';
