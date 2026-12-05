/**
 * Compile-time build flags, replaced by Vite/Vitest `define` (see vite.config.ts).
 *
 * `__ALLPDF_METRICS__` enables dev/test instrumentation (worker render counters,
 * request-queue tracking, `window.__ALLPDF_DEBUG__`). It is `true` in `vite dev`,
 * `vite build --mode metrics` and Vitest, and `false` in the production build,
 * where every guarded branch is removed as dead code.
 */
declare const __ALLPDF_METRICS__: boolean;
