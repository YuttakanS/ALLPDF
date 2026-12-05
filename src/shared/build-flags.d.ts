/**
 * Compile-time build flags, replaced by Vite/Vitest `define` (see vite.config.ts).
 *
 * `__ALLPDF_METRICS__` enables dev/test instrumentation (worker render counters,
 * request-queue tracking, render counters, `window.__ALLPDF_DEBUG__`). It is `true`
 * for the dev server (`vite`), `vite build --mode metrics` and Vitest, and `false`
 * for every other build (production, `--mode staging`, ...), where every guarded
 * branch is removed as dead code.
 */
declare const __ALLPDF_METRICS__: boolean;
