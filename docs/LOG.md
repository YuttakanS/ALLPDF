# Project Activity Log

## Dependencies Added

- `mupdf` (^1.28.1): MuPDF WebAssembly build for client-side PDF document manipulation and rendering.
- `react` (^19.0.0): UI component library for building the application shell and viewer UI.
- `react-dom` (^19.0.0): React DOM renderer for mounting the client UI.
- `@eslint/js` (^9.21.0): ESLint standard JavaScript recommended configuration.
- `@playwright/test` (^1.50.1): End-to-end browser automation and security testing framework.
- `@types/node` (^22.13.5): TypeScript type definitions for Node.js APIs used in configs and tests.
- `@types/react` (^19.0.10): TypeScript type definitions for React components.
- `@types/react-dom` (^19.0.4): TypeScript type definitions for React DOM.
- `@vitejs/plugin-react` (^4.3.4): Official Vite plugin enabling JSX transform and Fast Refresh.
- `eslint` (^9.21.0): Pluggable linting utility for maintaining code quality.
- `eslint-config-prettier` (^10.0.1): Turns off conflicting ESLint formatting rules in favor of Prettier.
- `eslint-plugin-react-hooks` (^5.1.0): ESLint rules enforcing React hooks contracts and dependency arrays.
- `eslint-plugin-react-refresh` (^0.4.19): Validates components for safe React Fast Refresh.
- `prettier` (^3.5.2): Code formatting tool ensuring consistent code styling across the codebase.
- `typescript` (^5.7.3): TypeScript compiler for static type checking with strict flags.
- `typescript-eslint` (^8.24.1): Tooling allowing ESLint to parse and lint TypeScript files in flat config.
- `vite` (^6.2.0): Next-generation frontend tooling providing dev server and Rollup production builds.
- `vite-plugin-pwa` (^0.21.1): Generates Service Worker and Web App Manifest for offline PWA operation.
- `vitest` (^3.0.7): Fast, Vite-native unit and integration test runner.

## Verification Results

1. **`pnpm install`**: Passed.
   - Pinned Node LTS (`22` in `.nvmrc`, `>=22.0.0` in `package.json` engines).
   - Package manager: `pnpm@12.15.0`.
   - `pnpm-workspace.yaml` configured with `allowBuilds: esbuild: true`.

2. **`pnpm check`** (`pnpm lint && pnpm typecheck && pnpm test`): Passed.
   - `eslint .`: 0 errors, 0 warnings.
   - `tsc --noEmit`: 0 errors.
   - `vitest run`: 3 test files passed (3 tests total: Thai word segmentation, worker transferable zero-copy round-trip, MuPDF in-memory PDF spike). Duration: ~370ms.

3. **`pnpm build`**: Passed.
   - Vite built production client bundle in `dist/`.
   - PWA Service Worker (`dist/sw.js`, `dist/workbox-9c191d2f.js`) generated.
   - Precached 4 app-shell entries (220 KiB); large models, fonts, and WASM binaries excluded from precache.

4. **`pnpm test:e2e`**: Passed.
   - Chromium headless launched against `vite preview` on `http://127.0.0.1:4173`.
   - Verified UI renders and `window.crossOriginIsolated === true` under COOP/COEP isolation headers.

## Feasibility Spike: MuPDF WASM

- `mupdf@1.28.1` was imported and executed in a worker context.
- Successfully created a memory-backed PDF document (`new mupdf.PDFDocument()`), inserted a blank page (`doc.addPage([0, 0, 612, 792], 0, mupdf.PDFObject.Null, new mupdf.Buffer())`), and verified `doc.countPages() === 1`.
- Vite's ES module worker format and asset pipeline successfully resolved the package and top-level await modules.

## Open Questions

- None at the completion of initial scaffolding.

## Phase 1.1: Engine Facade & Worker Protocol (`branch: phase-1`)

### What Was Done
- Implemented `PdfDocument` facade (`src/engine/PdfDocument.ts`) exposing `open(buffer, options)`, `pageCount`, `pageSize(pageIndex)`, and `close()`.
- Implemented Web Worker message protocol (`src/shared/protocol.ts`) and worker message processing loop (`src/workers/pdf.worker.ts`) executing all MuPDF WASM interactions in dedicated worker threads.
- Enforced zero-copy `Transferable` transfers for document buffers across thread boundaries (`buffer.byteLength === 0` verified upon transfer).
- Implemented typed errors (`src/shared/errors.ts`): `EncryptedNeedsPasswordError`, `WrongPasswordError`, `CorruptFileError`, `TooLargeError` (configurable ceiling, default 200 MB), and `UnsupportedError`, with serialization across postMessage boundaries.
- Implemented in-memory synthetic PDF test generator (`tests/helpers/synthetic-pdf.ts`) supporting arbitrary page counts, dimensions, rotations, and RC4-128 encryption.
- Added comprehensive unit tests in `tests/unit/engine-facade.test.ts`:
  - Verified `buffer.byteLength === 0` immediately upon transfer to worker.
  - Verified `EncryptedNeedsPasswordError` on encrypted PDF without credentials.
  - Verified `WrongPasswordError` on invalid password.
  - Verified successful decryption and page counting with correct password.
  - Verified `CorruptFileError` on damaged/invalid buffers.
  - Verified `TooLargeError` when exceeding configured memory limit.
  - Verified 500-page synthetic PDF opens metadata-only without page rendering.
  - Verified `pageSize(i)` correctly returns dimensions in points honoring `/Rotate` (90°) and `CropBox`.
  - Verified memory and document release on `close()` (active document count dropped from 2 to 0, subsequent calls rejected, `mupdf.emptyStore()` called).

### Test Verification Results
- `pnpm check` (`eslint .`, `tsc --noEmit`, `vitest run`):
  - ESLint: 0 errors, 0 warnings.
  - Typecheck: 0 errors.
  - Vitest: 4 test files passed, 12 tests passed (440ms).
- `pnpm test:e2e`:
  - 1 passed (1.1s) on Chromium.
- `pnpm build`:
  - Production bundle & PWA service worker built cleanly (438ms).

### Dependencies Added
- None (leveraged existing dependencies).

### Open Questions
- None.

## Phase 1.2: Tile Renderer + Viewer (`branch: phase-1`)

### What Was Done
- **Tile Size Benchmark & ADR**: Evaluated 256×256 vs 512×512 tiles in MuPDF WASM (0.12ms vs 0.21ms per tile). Selected 256×256 px to guarantee tiles fit inside CPU L2 cache (256 KB per RGBA tile) and to provide fine-grained LRU eviction. Recorded in `docs/ADR-001-TILE-SIZE.md`.
- **LRU Tile Cache (`src/app/viewer/tile-cache.ts`)**: Implemented byte-bounded LRU cache with a default 128 MB budget (tracks `width * height * 4`). Evicted `ImageBitmap`s are immediately closed via `bitmap.close()`. Unit tested in `tests/unit/tile-cache.test.ts`.
- **Tile Rendering Protocol (`src/shared/protocol.ts`, `src/workers/pdf.worker.ts`)**: Added `PAGE_RENDER_TILE` action to worker. Renders tile with `mupdf.DrawDevice` and Compose matrix, transfers `ImageBitmap` zero-copy to main thread.
- **Virtualized Vertical Viewer (`src/app/viewer/`)**:
  - Implemented `PdfViewer` and `PageView` with viewport intersection culling (+ 1 viewport margin buffer).
  - Implemented generation token cancellation on scroll/zoom.
  - Canvas draws tiles via `drawImage(bitmap, dx, dy)` with zero main-thread `getImageData` calls.
  - Zoom controls: Fit-Width, Fit-Page, 25%–400%, keyboard shortcuts (`+`, `-`, `Ctrl+0`), and pinch/wheel zoom with `ctrlKey`.
  - Page number input and smooth scrolling.
- **E2E Acceptance Test (`tests/e2e/viewer.spec.ts`)**:
  - Opened 100-page synthetic PDF.
  - First page visible quickly (< 2000ms).
  - Virtualization confirmed: live page containers in DOM remained capped at <= 8 pages throughout continuous vertical scrolling to page 100.
  - Long Tasks API monitored: 0 long tasks over 50 ms attributable to application code during scrolling.
  - Zoom in/out and Fit Width verified.

### Test Verification Results
- `pnpm check`:
  - ESLint: 0 errors, 0 warnings.
  - Typecheck: 0 errors.
  - Vitest: 5 test files, 15 tests passed (577ms).
- `pnpm build`:
  - Production bundle & PWA service worker built cleanly (1.02s).
- `pnpm test:e2e`:
  - 2 passed (2.7s) on Chromium (`smoke.spec.ts` and `viewer.spec.ts`).

### Dependencies Added
- None (leveraged existing dependencies).

### Open Questions
- None.

## Phase 1.3: Thumbnail Sidebar (`branch: phase-1`)

### What Was Done
- **Thumbnail Rendering Protocol (`src/shared/protocol.ts`, `src/workers/pdf.worker.ts`)**: Added `PAGE_RENDER_THUMBNAIL` action. Renders whole-page low-resolution views (max dimension 140px, ~60 KB per thumbnail) off-thread, transferring `ImageBitmap` back to the main thread.
- **Virtualized Thumbnail Sidebar (`src/app/viewer/ThumbnailSidebar.tsx`)**:
  - Virtualized vertical thumbnail list with fixed 170px item slots. Computes visible range + 2 item buffer.
  - Even with a 500-page document, the number of mounted thumbnail items in the DOM is strictly bounded ($\le 15$ items; measured: 7 items).
  - High-priority viewport protection: thumbnail requests are scheduled at low priority via `requestIdleCallback` (with `setTimeout` fallback), ensuring thumbnail rendering never contends with main-viewport tile requests.
  - Synchronized active-page highlight ring (`rgb(26, 115, 232)` / `#1a73e8`).
  - Click-to-jump handler scrolling the main viewport smoothly to the clicked page.
  - Sidebar toggle button in `PdfViewer` toolbar (`☰ หน้าตัวอย่าง`).
- **E2E Acceptance Test (`tests/e2e/thumbnails.spec.ts`)**:
  - Opened 500-page synthetic PDF.
  - Verified main-viewport first page render latency remained undegraded: **316 ms** with thumbnails active.
  - Verified thumbnail DOM node count stayed capped at **7 items** (asserted $\le 15$).
  - Verified scrolling down sidebar to page 50, clicking thumbnail 50, and confirming main viewport and toolbar page number updated to 50.
  - Verified sidebar toggle hide/show.

### Test Verification Results
- `pnpm check`:
  - ESLint: 0 errors, 0 warnings.
  - Typecheck: 0 errors.
  - Vitest: 5 test files, 15 tests passed (556ms).
- `pnpm build`:
  - Production bundle & PWA service worker built cleanly (1.03s).
- `pnpm test:e2e`:
  - 3 passed (3.1s) on Chromium (`smoke.spec.ts`, `viewer.spec.ts`, `thumbnails.spec.ts`).

### Dependencies Added
- None (leveraged existing dependencies).

### Open Questions
- None.

## Phase 1.4: Page Model & Operations (`branch: phase-1`)

### What Was Done
- **Non-Destructive Page Model (`src/engine/page-model/`)**:
  - Implemented `PageListModel` managing an ordered flat array of `PageEntry`: `{ id, sourceDocId, sourcePageIndex, rotationDelta, deleted }`. Source PDF byte buffers remain immutable until export.
  - Implemented `CommandManager` adhering to the Command Pattern for undo/redo with configurable history limit (default 100).
  - Concrete commands: `RotatePagesCommand` (supports 90° CW, -90° CCW, 180°), `DeletePagesCommand`, `RestorePagesCommand`, `MovePagesCommand` (before/after reordering), `MovePagesRelativeCommand` (up/down).
  - Multi-page operation support: `extractSelection`, `selectAll`, `clearSelection`, range-based shift-selection, and toggle ctrl/cmd-selection.
- **UI Integration in Viewer & Sidebar**:
  - `PageView.tsx`: Dynamic layout bounds considering 90°/270° orientation swaps, CSS transforms for immediate rotation responsiveness.
  - `ThumbnailSidebar.tsx`: Multi-selection visual cues (checkbox, background tint, active/selected highlight borders), HTML5 drag-and-drop reordering with live model updates.
  - `PdfViewer.tsx`: Undo (`Ctrl+Z`), Redo (`Ctrl+Y`), Rotate 90° CW/CCW/180°, Delete (`Delete`), Move Up/Down toolbar controls and keyboard shortcuts.
- **Exhaustive Unit Tests (`tests/unit/page-model.test.ts`)**:
  - Verified initial state, rotation accumulation modulo 360°, deletion and active page filtering, move reordering, relative move up/down, and full undo/redo round-trip returning to identical original state.
- **E2E Acceptance Test (`tests/e2e/page-operations.spec.ts`)**:
  - Verified 90° CW, 180°, and -90° CCW rotations in both main canvas and thumbnail.
  - Verified multi-step undo/redo restoring rotations.
  - Verified page deletion updating active count (`/ 10` -> `/ 9`), removing DOM container, and undo restoring it.
  - Verified keyboard Move Down / Move Up reordering.
  - Verified HTML5 drag-and-drop reorder and undo.
  - Verified shift multi-select delete and undo.

### Test Verification Results
- `pnpm check`:
  - ESLint: 0 errors, 0 warnings.
  - Typecheck: 0 errors.
  - Vitest: 6 test files, 22 tests passed (594ms).
- `pnpm build`:
  - Production bundle & PWA service worker built cleanly (1.09s).
- `pnpm test:e2e`:
  - 4 passed (3.3s) on Chromium (`smoke.spec.ts`, `viewer.spec.ts`, `thumbnails.spec.ts`, `page-operations.spec.ts`).

### Dependencies Added
- None (leveraged existing dependencies).

### Open Questions
- None.

## Phase 1.5: Merge and Split (`branch: phase-1`)

### What Was Done
- **Multi-Document PDF Engine & Worker Protocol (`src/engine/`, `src/workers/`)**:
  - Enhanced worker protocol with `DOC_EXPORT_PAGES` action for off-thread page grafting across multiple documents.
  - Native MuPDF page grafting (`dstDoc.graftPage(-1, srcDoc, pageIndex)`) preserving mixed page sizes and rotation deltas.
  - Shared `WorkerClient` session allowing documents in the same context to merge and export without thread serialization overhead.
- **Merge Features (`src/app/viewer/`, `src/engine/page-model/`)**:
  - File picker (`➕ รวมไฟล์ (Merge)`) and drag-and-drop file ingestion into `PageListModel`.
  - Each file retains its distinct `sourceDocId`.
  - Document manager in sidebar showing active open documents, per-file collapse/expand toggles, and per-file removal commands with undo/redo support.
- **Split Pipeline & Validation (`src/engine/split/`)**:
  - Range parsing and validation (`parsePageRanges`): handles ranges (`1-3`), open-start (`-4`), open-end (`8-`), and single pages (`5`).
  - Strict validation: out-of-bounds page numbers and inverted ranges (`start > end`) are strictly rejected with bilingual Thai/English error feedback—never clamped silently.
  - Split by interval (`splitEveryNPages`) and split by selection (`splitSelectedPages`).
  - Split execution (`executeSplit`): single output yields a `.pdf`; multi-group output is bundled into a single `.zip` archive via `fflate`.
  - UI modal dialog [`SplitDialog.tsx`](file:///D:/_Projects/ALLPDF/src/app/viewer/SplitDialog.tsx) with live bilingual validation feedback and download triggers.
- **Unit & E2E Tests**:
  - Unit tests in [`tests/unit/merge-split.test.ts`](file:///D:/_Projects/ALLPDF/tests/unit/merge-split.test.ts) (12 tests): verified bilingual error messages, range parsing, interval splitting, selection splitting, multi-doc merging order, per-file remove/undo, multi-doc export with mixed orientations, and `.zip` bundle integrity via `fflate.unzipSync`.
  - E2E acceptance test in [`tests/e2e/merge-split.spec.ts`](file:///D:/_Projects/ALLPDF/tests/e2e/merge-split.spec.ts): verified merging A(3p) + B(5p) -> 8 pages, thumbnail virtualization, per-file collapse and remove with undo, out-of-bounds rejection in UI, and `.zip` archive download.

### Test Verification Results
- `pnpm check`:
  - ESLint: 0 errors, 0 warnings.
  - Typecheck: 0 errors.
  - Vitest: 7 test files, 34 tests passed (720ms).
- `pnpm build`:
  - Production bundle & PWA service worker built cleanly (1.07s).
- `pnpm test:e2e`:
  - 5 passed (3.5s) on Chromium (`smoke.spec.ts`, `viewer.spec.ts`, `thumbnails.spec.ts`, `page-operations.spec.ts`, `merge-split.spec.ts`).

### Dependencies Added
- `fflate`: Fast, lightweight, zero-dependency browser and Node compression library used for client-side `.zip` packaging of multi-file split outputs.

### Open Questions
- None.

## Phase 1.6: Export / Save and Round-Trip Verification (`branch: phase-1`)

### What Was Done
- **Worker PDF Assembly & Metadata Preservation (`src/workers/pdf.worker.ts`, `src/engine/export/`)**:
  - Grafts page trees and rotation deltas into a clean output document.
  - Preserves document `/Info` dictionary (Title, Author, Subject, etc.) from primary source document, supporting full Unicode/Thai strings.
  - Outline loss detection: inspects source documents and emits structured warnings (`OUTLINES_DROPPED`) when bookmarks/outlines cannot be safely preserved across merged/reordered pages.
- **Filename Normalization & Sanitization (`src/engine/export/filename.ts`)**:
  - Enforces Unicode NFC normalization so Thai character combinations, vowels, and tone marks survive intact.
  - Sanitizes only invalid Windows and POSIX filename characters (`[<>:"/\\|?*\x00-\x1F]`), leaving Thai text and spaces intact.
- **Save As & Download Fallback (`src/engine/export/download.ts`)**:
  - Uses the File System Access API (`showSaveFilePicker`) when available for native browser "Save As" file dialogs.
  - Seamless fallback to Blob + object URL download anchor.
- **Public Test Corpus (`test-corpus/public/thai_embedded_sample.pdf`)**:
  - Generated valid synthetic corpus PDF containing embedded TrueType font (Tahoma), mixed page dimensions (612x792 portrait, 792x612 landscape), page rotation, and Thai metadata.
- **Mandatory Round-Trip Acceptance Tests**:
  - Unit tests in [`tests/unit/export-roundtrip.test.ts`](file:///D:/_Projects/ALLPDF/tests/unit/export-roundtrip.test.ts):
    - Exported PDF reopened with our own engine (`PdfDocument.open`): page count, dimensions, and rotation deltas match.
    - Exported PDF reopened with `pdf.js` (`pdfjs-dist`): verified `doc.numPages`, metadata Title/Author (`เอกสารทดสอบภาษาไทย`), page dimensions, and page rotation.
    - Pixel-diff verification: compared rasterized baseline pixels against exported page with rotation applied. Measured pixel diff: **0.0000%** (0 different bytes), well within stated tolerance (< 0.05%).
  - E2E acceptance tests in [`tests/e2e/export-save.spec.ts`](file:///D:/_Projects/ALLPDF/tests/e2e/export-save.spec.ts):
    - Verified modified document export, Thai filename survival (`เอกสาร_ส่งออก.pdf`), download interception, and round-trip verification through `pdf.js`.
    - Verified File System Access API `showSaveFilePicker` integration when available.

### Test Verification Results
- `pnpm check`:
  - ESLint: 0 errors, 0 warnings.
  - Typecheck: 0 errors.
  - Vitest: 8 test files, 38 tests passed (658ms).
- `pnpm build`:
  - Production bundle & PWA service worker built cleanly (885ms).
- `pnpm test:e2e`:
  - 7 passed (3.4s) on Chromium across 6 test suites.

### Dependencies Added
- `pdfjs-dist` (devDependencies only): Standard PDF reference implementation used exclusively in unit and E2E round-trip acceptance tests to verify that exported PDFs conform to the PDF specification and render identically across engines.

### Open Questions
- None.

## Phase 1.7: App Shell and UX: Localization & Accessibility (`branch: phase-1`)

### What Was Done
- **Type-Safe i18n System (`src/app/i18n/`)**:
  - Full externalization of all UI strings with 100% key parity across Thai (default) and English.
  - Parameterized string interpolation (e.g. `{count}`, `{n}`, `{filename}`).
  - Persisted locale switching via `localStorage` with fallback to `th`.
  - Zero hard-coded user-facing strings remaining in component trees.
- **Accessible Keyboard Help Drawer ([`HelpDialog.tsx`](file:///D:/_Projects/ALLPDF/src/app/viewer/HelpDialog.tsx))**:
  - Modal dialog documenting all keyboard shortcuts categorized by navigation, operations, and history.
  - Triggerable via toolbar button (`[data-testid="help-btn"]`), `F1`, or `?` key.
  - ARIA modal semantics and Escape key dismissal.
- **Visual Feedback & Toast System ([`ToastContainer.tsx`](file:///D:/_Projects/ALLPDF/src/app/viewer/ToastContainer.tsx), [`ProgressIndicator.tsx`](file:///D:/_Projects/ALLPDF/src/app/viewer/ProgressIndicator.tsx))**:
  - Floating non-blocking toast notifications for operations (rotate, delete, reorder, merge, split, export, undo/redo).
  - Indeterminate progress indicator with 500ms debounce threshold for long-running operations.
- **Mobile Responsive Layout**:
  - Automatic sidebar collapse on mobile viewports ($\le 768$ px, e.g. 375×667).
  - Slide-out bottom sheet drawer (`[data-testid="mobile-bottom-sheet"]`) on mobile screens.
  - Multi-touch pinch-to-zoom gesture tracking on the viewport container.
- **Acceptance & Verification**:
  - Unit tests in [`tests/unit/i18n.test.ts`](file:///D:/_Projects/ALLPDF/tests/unit/i18n.test.ts): verified 100% key parity between Thai and English, interpolation, and character integrity.
  - E2E acceptance tests in [`tests/e2e/app-shell-ux.spec.ts`](file:///D:/_Projects/ALLPDF/tests/e2e/app-shell-ux.spec.ts): verified Thai/English language toggle, help modal shortcut listings, toast feedback, and mobile viewport (375×667) bottom sheet behavior.

### Test Verification Results
- `pnpm check`:
  - ESLint: 0 errors, 0 warnings.
  - Typecheck: 0 errors.
  - Vitest: 9 test files, 42 tests passed (635ms).
- `pnpm build`:
  - Production bundle & PWA service worker built cleanly (896ms).
- `pnpm test:e2e`:
  - 8 passed (3.5s) on Chromium across 7 test suites.

### Dependencies Added
- None (leveraged React 19 + TypeScript native context).

### Open Questions
- None.

## Phase 1H / H0: Baseline and measurement tools (`branch: phase-1h`)

H0 measures and adds tools only. It fixes no bug.

### What Was Done
- **Worker counters, dev/test only** (`src/workers/pdf.worker.ts`, `src/shared/protocol.ts`, `src/engine/worker-client.ts`): new `DEBUG_METRICS` action returns renders per tile key, tile render time (sum/max), thumbnail renders, successful `DOC_OPEN` count, open document count, worker in-flight requests, and the main-thread request queue (now/peak). Exposed as `window.__ALLPDF_DEBUG__.metrics(reset?)`.
  - Every use is guarded by the compile-time flag `__ALLPDF_METRICS__` (`src/shared/build-flags.d.ts`): `false` only for the production build (`vite build`), `true` for `vite dev`, `vite build --mode metrics` and Vitest.
  - Proof of zero production cost: production `pdf.worker` (6,094 B) and `index` (297,110 B) chunks have the same byte length as a build of `phase-1`; only minifier names differ. `tests/e2e/prod-bundle.spec.ts` fails if any metrics marker appears in the served production JS.
- **Metrics build for e2e**: `pnpm build:metrics` → `dist-metrics/`, served on port 4174. Playwright projects: `chromium` (production `dist`, existing specs), `metrics` (`*.metrics.spec.ts`), `perf` (`perf-baseline.spec.ts`, runs after the other two, one test at a time).
- **Synthetic content PDF** (`tests/helpers/synthetic-pdf.ts`): `createSyntheticPdf({ content: true })` gives every page a tinted full-page background, ~45 text lines (Helvetica / Helvetica-Bold), one of 8 raster images (320×240), and vector art (grid, bezier pie, line series). Deterministic (seeded PRNG). No pixel is pure white, so tests treat pure white canvas pixels as "not drawn". Blank mode is unchanged. 100 pages = 1.81 MB, 500 pages = 2.63 MB, generated in ~80 / ~150 ms.
- **Perf baseline** (`tests/e2e/perf-baseline.spec.ts`, helpers in `tests/helpers/perf-probe.ts`): prints one `[H0-PERF]` JSON line per test and attaches it to the HTML report.
- **Bug confirmation** (`tests/e2e/h0-bugs.metrics.spec.ts`): one test per suspected bug, asserting the correct behaviour, marked `test.fail()`. Run with `H0_UNMARKED=1` to see the raw failures. Two control tests must pass.
- Unit tests: `tests/unit/synthetic-pdf.test.ts`, `tests/unit/worker-metrics.test.ts`.

### Baseline: commands before H0 (branch `phase-1h` = `phase-1` + PLAN.md, fresh `pnpm install`)
| Command | Result | Time |
|---|---|---|
| `pnpm check` | pass: lint 0 errors, typecheck 0 errors, 9 files / 42 tests | 8.6 s |
| `pnpm build` | pass (warnings only: `node:fs` / `module` externalized by mupdf) | 9.2 s |
| `pnpm exec playwright install chromium` | pass (chromium-1248 already installed) | 0.5 s |
| `pnpm test:e2e` run 1 | **fail: 1 failed / 7 passed** — `viewer.spec.ts:75` expected 0 long tasks > 50 ms, received 1 | 5.5 s |
| `pnpm test:e2e` runs 2–4 | pass: 8 / 8 | 3.8 s each |
| `viewer.spec.ts` alone, 1 worker, ×3 | pass ×3 | 2.4 s each |

The failure is intermittent (1 of 4 full runs). Not fixed in H0. Likely cause (not proven): that test opens `/?synthetic=100`, which builds the demo PDF with MuPDF on the main thread (`App.tsx:30`, H5), while other specs run in parallel.

### Commands after H0
| Command | Result | Time |
|---|---|---|
| `pnpm check` | pass: 11 files / 47 tests | 5 s |
| `pnpm build` | pass | 5 s |
| `pnpm test:e2e` ×3 | pass ×3: 20 / 20 (chromium 9, metrics 8 incl. 6 expected failures, perf 3) | 41–42 s |

### Performance baseline
*Corrected in H0.1 after review: numbers re-measured with `pnpm test:perf` (one Playwright worker, nothing else running), 5 runs. The first H0 table mixed runs where the DPR 2 test ran in parallel and used medians of a bimodal value.*

Setup: headless Chromium 1.64.1 (Playwright), 1280×720 viewport, DPR 1 unless noted, production React, metrics build. Machine: Intel Core i7-14700KF, 32 GB RAM, Windows 11. Values: median (min–max) of 5 runs. Targets from PLAN.md section 2.

| Metric | 100 pages | 500 pages | Target |
|---|---|---|---|
| File size | 1.81 MB | 2.63 MB | — |
| Open, slow group (5 of 5 runs here): first tile / first page fully drawn | 169 (165–181) / 303 ms (289–323) | 180 (162–194) / 318 ms (287–343) | page ≤ 2,000 ms |
| Open, slow group: renders per tile (max for one tile) | **8.04** (8.00–8.13), up to 19× | **8.08** (7.96–8.08), up to 19× | ≤ 1.1 |
| Open, fast group (0 of 5 runs here; also seen with one worker, see note below; corrected in H1a.1) | ~114 ms, 1.67 renders per tile | ~115–125 ms, 1.33–2.04 renders per tile | — |
| Renders per tile, scroll top→bottom (20 steps, 100 ms apart) | **4.08** (4.04–4.16), 2,389 renders / 585 tiles | **4.13** (4.04–4.20), 2,418 / 585 | ≤ 1.1 |
| Renders per tile, zoom 100→400% (20 clicks) | **3.81** (3.36–4.24), 2,576 / 676, one tile up to 32× (28–38) | **3.88** (3.75–4.14), 2,626 / 676, up to 35× | ≤ 1.1 |
| Worker queue peak (main-thread pending requests): open / scroll / zoom | 50 / 90 / 133 | 50 / 99 / 138 | — |
| Queue empty after scroll stops (idle wait − 600 ms quiet window) | 243 ms (226–416) | 228 ms (212–446) | ≤ 1,000 ms (H2) |
| Queue empty after zoom stops | 989 ms (730–1,023) | 1,095 ms (724–1,177) | — |
| Tile render time in worker, avg / max | 1.0 ms / 18.4 ms | 1.0 ms / 18.3 ms | — |
| Long tasks > 50 ms: open / scroll / zoom | **open 1 × 89 ms (88–90), not met** / 0 / 0 | **open 1 × 129 ms (125–134), not met** / 0 / 0 | 0 |
| Page canvas backing store at 400%, DPR 1 | 31.0 MB (1 canvas) | 31.0 MB (1 canvas) | ≤ 256 MB |
| All canvases at 400%, DPR 1 | 31.4 MB | 31.4 MB | — |
| Tile cache at 400% | not measured in bytes (265 entries, toolbar counter) | not measured in bytes (256 entries) | ≤ 128 MB |
| JS heap at end | 12.7 MB | 16.1 MB | — |

DPR 2, 100 pages, zoom to 400% (5 runs): page canvas backing store **124.1 MB** for one page canvas; renders per tile 3.00 (2.64–3.33), 7,726 renders / 2,573 tiles, one tile up to 61× (47–71); queue peak 892; queue empty after 5.5 s (4.8–6.2); 0 long tasks during zoom; first page fully drawn 1,190 ms (577–1,256).

Notes on the numbers:
- Open is bimodal. Run alone (`pnpm test:perf`), all 10 open measurements (5 runs × 2 sizes) here fell in the slow group. *Corrected in H1a.1:* the earlier claim that the fast group appears only when another test runs in parallel is withdrawn. The Reviewer ran `perf --workers=1` alone at `d6ba8ad` and got the fast group in 1 of 6 measurements (500 pages: first page complete 102 ms, 2.13 renders per tile). The cause of the fast group is unknown. File size has no effect: 100 and 500 pages give the same numbers.
- The open long task contains the file `<input>` change event and grows with file size (89 ms for 1.8 MB, 129 ms for 2.6 MB). Part of it is probably Playwright's `setInputFiles` building the file inside the page, but this is not proven, so it counts against the target: **not met**.
- "Renders per tile" = worker tile renders ÷ distinct tile keys in that phase. It covers every tile the viewer requested (visible area ± 1 viewport buffer).
- Synthetic pages are light (1 ms per tile). Real scanned or vector-heavy PDFs will render much slower per tile, so the 4–8× duplicate renders will cost proportionally more there.
- Canvas memory was taken only at 400% after zooming from the top (one page canvas mounted). Peak canvas memory at other zoom levels and scroll positions was not measured.

### Suspected bugs a–f (`tests/e2e/h0-bugs.metrics.spec.ts`)
Every test fails at its final assertion when run unmarked (`H0_UNMARKED=1`); setup steps pass.

| Item | Result | Test | Evidence (unmarked failure) |
|---|---|---|---|
| a) Second file via Open still shows the first file (`App.tsx:160`, `PdfViewer.tsx:79`) | **Confirmed bug** | `a) opening a second file with Open shows the new file [H1]` | toolbar expected `/ 5`, received `/ 3` |
| b) Drop on the empty start screen does not open (`App.tsx:158`) | **Confirmed bug** | `b) dropping a PDF on the empty start screen opens it [H1]` + control `b-control)` (passes: same drop event merges into an open viewer) | no page container after 5 s |
| c) Tiles rendered repeatedly (`PageView.tsx:134`, `PdfViewer.tsx:960`) | **Confirmed bug** (symptom: duplicate renders on a static view; cause by code reading: new `onTileRendered` arrow per render reruns the effect and drops in-flight results) | `c) each visible tile is rendered at most ~once on a static view [H2]` | renders per tile 4.67, expected ≤ 1.1 |
| d) Page rotated 180° at 400% shows white area (`PageView.tsx:72`) | **Confirmed bug** | `d) page rotated 180 degrees, zoom 400%: visible part fully drawn [H2]` + control `d-control)` (passes: 0° at 400% fully drawn) | 144 of 144 visible sample points pure white |
| e) Merge of a broken file gives no message (`PdfViewer.tsx:369`) | **Confirmed bug** | `e) merging a broken file shows an error message to the user [H4]` | console shows `Failed to open PDF for merge`, no toast or error banner within 3 s |
| f) Worker document not closed when a new file is opened | **Confirmed bug** | `f) opening a new file closes the previous document in the worker [H1/H3]` | worker open documents expected 1, received 2 |

The task that fixes each bug removes its `test.fail()` marker (H1: a, b, f; H2: c, d; H4: e; H3 also covers f).

### Dependencies Added
- None.

### Open Questions
- The pre-existing `viewer.spec.ts` long-task assertion is intermittent (1 of 4 runs before H0, 0 of 3 after). Fix belongs with H5 (move the demo PDF off the main thread) or the test should stop counting app-load long tasks.
- `App.tsx` lazily imports `tests/helpers/synthetic-pdf.ts` for the demo button, so the new content-mode generator also lands in the lazy `synthetic-pdf` production chunk (88,186 → 91,986 B, loaded only by the demo button). H5 moves this file to dev-only.

## Phase 1H / H0.1: Review follow-ups for H0 (`branch: phase-1h`)

Review of H0 (round 1): pass with conditions, no Critical. All 7 follow-ups from PLAN.md §3 H0.1:

| # | Follow-up | Done |
|---|---|---|
| 1 | Baseline table: open row shows both groups with their renders per tile, no overall median | Yes. Re-measured 5 runs with `pnpm test:perf`; all 10 open measurements were in the slow group (~290–345 ms, ~8 renders per tile). The fast group is shown in its own row (H1a.1: it also occurs with one worker, cause unknown) |
| 2 | Long-task row includes the open task (89 / 129 ms) and says "not met" | Yes |
| 3 | Tile cache row: "not measured in bytes" | Yes |
| 4 | `vite.config.ts`: counters only for `command === 'serve' \|\| mode === 'metrics'` | Yes. `pnpm build --mode staging` output has 0 metrics markers; production `pdf.worker` chunk still 6,094 B |
| 5 | `data-testid` for the toolbar page count, used instead of `form span` `.last()` | Yes: `data-testid="page-count"` on the existing span (text unchanged); `h0-bugs.metrics.spec.ts` uses it. The older specs (`export-save`, `merge-split`, `page-operations`) still use `form span` and were not changed |
| 6 | `metricsStarts` cleared when a render throws | Yes: deleted in the request `catch`. New snapshot field `openTimingMarks`; `worker-metrics.test.ts` renders page 999 (throws) and expects 0 marks |
| 7 | `perf` project not in `pnpm test:e2e`; new script `test:perf` | Yes: `test:e2e` = `playwright test --project=chromium --project=metrics`; `test:perf` = `playwright test --project=perf --workers=1`; the `perf` project no longer depends on the other projects |

Corrected table: see "Phase 1H / H0 → Performance baseline" above (replaced in place).

Finding while re-measuring: in these 5 runs with one worker, all open measurements were in the slow group. *Corrected in H1a.1:* this does not show that the fast group needs a parallel test; the Reviewer saw it in 1 of 6 solo measurements. Its cause is unknown. H2 should remove duplicate renders and then check that open is no longer bimodal.

### Test Verification Results
- `pnpm check`: pass, 11 files / 47 tests.
- `pnpm build` and `pnpm build --mode staging`: pass; staging output has no metrics markers.
- `pnpm test:e2e`: 17 passed (chromium 9, metrics 8 incl. 6 expected failures). `perf` no longer runs here.
- `pnpm test:perf` ×5: 3 passed each time.

### Dependencies Added
- None.

## Phase 1H / H1a: Session store and document lifecycle (`branch: phase-1h`)

### What changed
- New `src/app/state/session-store.ts`: one `SessionStore` holds all viewer state (session, documents, page sizes, zoom, scroll, current page, selection, dialogs, toasts, busy state). React reads it with `useSyncExternalStore` (`useSessionSelector`); no new dependency. `setState` notifies only when a field really changes.
- New `src/app/state/selectors.ts`: memoized selectors (active pages, page layouts, total height, undo/redo, mobile).
- A session owns the page model (undo history), tile cache and thumbnail cache. `openSession()` ends the old session first: unsubscribes the model, clears toasts, empties the tile cache, closes thumbnail bitmaps and closes **every** document of the session in the worker (`DOC_CLOSE`), merged ones included.
- Removing a merged document from the session does **not** close it in the worker, so undo can bring its pages back. Documents close only when the session ends (H3 adds closing when no undo step needs them).
- `App.tsx` opens every file as a new session and passes the real file name; the demo PDF keeps the localized label. A file that fails to open leaves the current session.
- `PdfViewer.tsx`: 970 → 242 lines. Moved out: `Toolbar.tsx` (new), `ViewerViewport.tsx` (new), commands in `src/app/state/use-viewer-commands.ts` (new). `ThumbnailSidebar.tsx` reads the store; its thumbnail cache is now per session instead of module-level.
- Files beyond the PLAN list: `ViewerViewport.tsx`, `use-viewer-commands.ts`, `render-counters.ts`, `tests/e2e/render-counts.metrics.spec.ts`, `tests/e2e/session-lifecycle.spec.ts`; small changes in `constants.ts` (`MOBILE_MAX_WIDTH`), `viewer/index.ts`, `worker-client.ts` (debug hook merges instead of overwriting) and `tests/helpers/perf-probe.ts` (`getRenderCounts`).

### Render counters (metrics build only)
`src/app/state/render-counters.ts` counts renders of the toolbar, sidebar and page viewport under `if (__ALLPDF_METRICS__)`, exposed as `window.__ALLPDF_DEBUG__.renders()`. The production bundle has 0 markers (checked with `pnpm build` and `pnpm build --mode staging`).

`render-counts.metrics.spec.ts`: open a 100-page content PDF, scroll 60 steps of 50 px.

| | Scroll events | Current page changes | Toolbar renders | Sidebar renders |
|---|---|---|---|---|
| Before H1a (3 runs, test marked expected failure) | 60 | 4 | 104–105 | 104–105 |
| After H1a (every e2e run since the refactor) | 60 | 4 | 4 | 4 |

The page viewport still renders on every scroll event (102–105), as it must.

### Decisions and findings
- **Bug c kept on purpose.** The page list still re-renders when tiles finish and passes a new `onTileRendered` arrow, which re-runs the PageView tile effect. H2 replaces this. Tests c, d, e stay expected failures.
- **`useSyncExternalStore` renders synchronously.** Two places had to keep React state to match the behaviour before H1a:
  1. `App.tsx` mirrors only the session into React state. Mounting the viewer through a store subscription ran inside the file-open continuation, and Chrome then reported the next style/layout frame (~55 ms) as a long task: `viewer.spec.ts:75` failed in 5 of 5 full e2e runs (0 of 3 on `d6ba8ad`). The frame itself exists before and after H1a (long-animation-frame entries: 51–60 ms style and layout in both); only its reporting changed. H2 owns the open long task.
  2. The live tile counter and the page list track finished tiles in React state (batched). With a store subscription every finished tile caused a synchronous render that also flushed the page list, so bug c got worse: DPR 2 at 400% went from ~2.8 to 8.8 renders per tile and the queue drain from ~5 s to 18 s.
- Escape with nothing selected no longer notifies the store. Otherwise the synchronous re-render removed the help dialog's key listener during the same key event, and Escape did not close the dialog (`app-shell-ux.spec.ts`).
- The old viewer instance renders nothing once the store has moved to a new session, so it never requests the new session's pages before App remounts it.
- Production `index` chunk: 297,137 → 302,621 B (+5.5 KB, store and selectors). Worker chunk unchanged (6,094 B).

### Performance after H1a
Measured the same day against the commit before H1a (`d6ba8ad`, built in a temporary copy), 5 runs of `pnpm test:perf` each, median (min–max). The machine was slower than on the H0.1 day for both builds (scroll queue drain ~830 ms for both, logged 243 ms in H0.1), so compare the two columns, not with the H0 table.

| Metric (100 / 500 pages) | Before H1a (`d6ba8ad`) | After H1a |
|---|---|---|
| Open, first page complete | 295 (292–321) / 297 (283–321) ms | 291 (285–310) / 284 (279–295) ms |
| Open renders per tile | 8.08 / 8.13 | 8.13 / 8.13 |
| Open long task (file input) | 87 / 124 ms | 85 / 124 ms |
| Scroll renders per tile | 4.30 (4.03–4.38) / 4.27 (3.98–4.39) | 4.31 (3.91–4.37) / 4.27 (3.99–4.37) |
| Scroll queue peak / drain | 104, 838 ms / 96, 829 ms | 93, 842 ms / 98, 824 ms |
| Zoom renders per tile | 4.18 (3.97–4.36) / 4.01 (3.42–4.38) | 4.30 (4.06–4.42) / 4.01 (3.72–4.32) |
| Zoom max renders one tile | 38 / 36 | 37 / 33 |
| Zoom queue drain | 1,507 (1,328–1,700) / 1,460 (1,298–1,585) ms | 1,677 (1,313–1,759) / 1,461 (1,308–1,555) ms |
| Long tasks during scroll / zoom | 0 / 0 | 0 / 0 |
| Canvas at 400%, DPR 1 | 31.4 MB | 31.4 MB |
| Heap after zoom | 12.7 / 18.2 MB | 12.7 / 16.1 MB |
| DPR 2 at 400%: renders per tile | 3.00 (2.84–3.67) | 2.71 (2.40–3.30) |
| DPR 2 at 400%: queue drain | 5.4 (4.9–6.9) s | 4.5 (4.2–6.7) s |

All ranges overlap; no metric is worse beyond run-to-run noise. The 100-page zoom median is slightly higher (4.30 vs 4.18 renders per tile, 1.68 vs 1.51 s drain) with overlapping ranges.

### Test Verification Results
- `pnpm check`: pass, 12 files / 52 tests (new `session-store.test.ts`: 5 tests).
- `pnpm build`, `pnpm build --mode staging`: pass; no metrics markers in either output.
- `pnpm test:e2e` ×3 on the final commit: 19 passed each round, 0 failed (chromium 10, metrics 9; c, d, e and b still expected failures; a and f pass without `test.fail()`).
- Existing e2e specs: no assertion changed. Changed only `h0-bugs.metrics.spec.ts` (removed the `test.fail()` lines of a and f) and `render-counts.metrics.spec.ts` (removed its own expected-failure marker after the refactor).
- `pnpm test:perf` ×5: 3 passed each time.

### Dependencies Added
- None.

## Phase 1H / H1a.1: Review follow-ups for H1a (`branch: phase-1h`)

Review of H0.1 + H1a (round 1): pass with conditions, no Critical. The two React-state exceptions, the Escape change and the bundle growth were accepted. Follow-ups:

| # | Follow-up | Done |
|---|---|---|
| 1 | LOG: withdraw "the fast open group appears only with a parallel test" | Yes. Corrected in place in the H0 and H0.1 sections: the Reviewer saw the fast group in 1 of 6 solo measurements at `d6ba8ad`; the cause is unknown. No new cause is claimed |
| 2 | Merge/export/split results from an old session must not reach the new one | Yes. `createViewerCommands` (in `use-viewer-commands.ts`) remembers the session a command started in. If it changed, the command writes no state, busy flag or toast. A merge document opened for the old session is closed; once registered it closes with the old session. Decision: an old export or split result is dropped (not saved or downloaded), because the save picker or a download appearing after the user moved on to another file would be confusing |
| 3 | Open order: the file chosen last wins | Yes. Opening moved from `App.tsx` to `src/app/state/document-opener.ts` (`DocumentOpener`). Every open takes a ticket; an older open that finishes later is dropped and its document closed in the worker. The loading/error state also follows the latest ticket |
| 4 | Comment at the guard in `PdfViewer.tsx` | Yes. It explains the two sources of `session` and `tileRenderCount` and why the guard must stay |
| 5 | Overlapping e2e runs rebuilding `dist-metrics` | Fixed instead of documented: the metrics web server is now `tests/e2e/serve-metrics.mjs`. It takes `dist-metrics.lock` (git-ignored) holding its process id, builds and serves. A second run that starts while the lock is held by a live process stops with "Another test run ... is using dist-metrics"; a stale lock (dead process) is taken over. Tested: two `--project=metrics` runs started 1.5 s apart: the second was refused, the first passed 9/9 |

Tests (`tests/unit/stale-results.test.ts`, 6 tests; every slow step is a promise the test resolves itself, no timers):
- merge whose document open finishes after a new file was opened;
- merge whose page sizes arrive after a new file was opened;
- export and split finishing after a new file was opened (nothing saved or downloaded);
- open A (slow) then B (fast) → B; open A (fast) then B (slow) → A never shown, B;
- every case checks that the worker holds only the current session's documents.

All 6 were run against commit `40f36e8` (the behaviour-preserving extraction, before the fix) and failed: the new session's busy flag was cleared by the old merge (×2), export saved and split downloaded the old result, and the open that finished last won (×2). They pass after `880bc7e`.

Deviation from the PLAN file list: the tests are in a new file `stale-results.test.ts` instead of `session-store.test.ts`, and `document-opener.ts` is new. `App.tsx` mirrors the opener state into React state the same way it mirrors the session (see H1a).

## Phase 1H / H1b: Drop zone, password dialog and error messages (`branch: phase-1h`)

### What changed
- **Error messages** (`src/app/errors/error-messages.ts`): one i18n key per `ErrorCode` in `src/shared/errors.ts`, in Thai and English. TooLarge includes both sizes. The engine's own (technical, English) message is never shown. A failed open shows the localized text in the existing `error-toast` banner.
- **Drop zone** (`src/app/viewer/DropZone.tsx`): replaces the empty start screen. Highlight while dragging; hint in the current language with the other language underneath (as before); a "choose file" control opens the same file input as the header button.
- **No browser takeover**: a window listener cancels the default action of any file drop that no drop target handled (header, banners, toolbar), so the browser never opens a dropped file in place of the app. Drop targets (drop zone, viewer merge) call `preventDefault` first and keep working.
- **One open path**: Open button, drop zone, demo PDF and password dialog all go through `DocumentOpener` and its ticket (H1a.1 #3). A file opened or dropped while the password dialog is open wins: the dialog closes and a password check still running is dropped (its document is closed).
- **Password dialog** (`src/app/viewer/PasswordDialog.tsx`), loaded with `React.lazy` (own chunk, 2.7 kB, requested only when a protected file is opened): focus in the password field, Enter submits, Escape or Cancel cancels, dialog role with `aria-modal`, `aria-labelledby`, `aria-describedby`, a `<label>` for the field, wrong password shown with `role="alert"` and `aria-invalid`, then the field is cleared and focused for another try. Texts in th/en.
- **Password handling**: the password exists only in the dialog's input state until submit, then as an argument to `PdfDocument.open` → worker for that one open. It is not stored in the opener, the session store, errors, toasts, logs or `window.__ALLPDF_DEBUG__`. Checked by unit test (opener fields, store state, all console output) and e2e (DOM, localStorage/sessionStorage, browser console).
- **Worker**: on a missing or wrong password the parsed MuPDF document is now destroyed before the error is returned, so retries do not leave documents in worker memory (small change in `pdf.worker.ts`, outside the PLAN file list).

### Chosen behaviour for drops
| Dropped on the start screen | Result |
|---|---|
| One PDF | Opens (password dialog if protected) |
| Several files | The first PDF in drop order opens; a notice names it and counts the files not opened ("one file at a time") |
| No PDF among them | Nothing opens; notice "The dropped file is not a PDF"; current state unchanged |
| A protected file, then Cancel | Back to the empty start screen, or the document that was open stays |
| A broken file | Localized error; the document that was open stays |

"PDF" means MIME type `application/pdf` or a `.pdf` extension. Dropping on the open viewer still merges (unchanged; merge errors are H4).

### Tests
- Unit: `error-messages.test.ts` (4; reads the `ErrorCode` union from the source so a new code without both languages fails), `open-choice.test.ts` (3), `password-flow.test.ts` (5).
- E2E: `tests/e2e/open-flow.spec.ts` (8, production build). The protected PDF is generated in the test with MuPDF (`createSyntheticPdf({ password })`, RC4-128); no binary fixture, no network.
- `h0-bugs.metrics.spec.ts`: test b passes; its `test.fail()` line was removed, nothing else changed. c, d, e are still expected failures and still fail with `H0_UNMARKED=1`.

### Bundle (production)
| Chunk | After H1a (`b8ca27e`) | After H1b |
|---|---|---|
| `index` | 302,621 B (93.77 kB gzip) | 310,591 B (96.25 kB gzip) |
| `PasswordDialog` (lazy) | — | 2,691 B (1.22 kB gzip) |
| `pdf.worker` | 6,094 B | 6,118 B |

### Performance
H1b does not touch the render pipeline. Same day, 2 runs each of `pnpm test:perf`: the post-H1a commit `b8ca27e` (built in a temporary copy and served on port 4174) and H1b.

| Metric (100 / 500 pages) | After H1a (`b8ca27e`) | After H1b |
|---|---|---|
| Open, first page complete | 280–294 / 254–279 ms | 277–282 / 255–256 ms |
| Open renders per tile | 8.13 / 7.38–8.13 | 8.13 / 7.38–7.54 |
| Open long task (file input) | 84–85 / 123–125 ms | 86 / 123–124 ms |
| Scroll renders per tile | 4.36–4.37 / 4.36–4.43 | 4.40–4.43 / 4.36–4.52 |
| Scroll queue drain | 811–826 / 827–828 ms | 826–828 / 827 ms |
| Zoom renders per tile | 3.95–4.25 / 3.91–4.26 | 4.20–4.50 / 4.37–4.40 |
| Zoom queue drain | 1,309–1,464 / 1,255–1,510 ms | 1,511–1,634 / 1,465–1,494 ms |
| Long tasks during scroll / zoom | 0 / 0 | 0 / 0 |
| DPR 2 at 400%: renders per tile, drain | 2.79–2.90, 4.6–4.9 s | 2.44–2.67, 3.9–4.4 s |
| Canvas at 400% (DPR 1 / DPR 2) | 31.4 / 124.5 MB | 31.4 / 124.5 MB |

Zoom renders per tile are slightly higher in these 2 runs (ranges touch at 4.2–4.3). With 5 runs after H1a the same metric ranged 3.72–4.42, so 2 runs cannot separate this from noise; the H1b code paths do not run during zoom.

Note on the comparison setup: running `pnpm` inside a temporary copy whose `node_modules` is a junction to the project re-points the project's package links to the copy (pnpm re-links before running). It happened once here; `pnpm install --frozen-lockfile --offline` in the project restored the links, no files were lost and the lockfile did not change. The comparison build was then made with `node node_modules/vite/bin/vite.js` (no pnpm) and the junction was removed with `rmdir` before deleting the copy. It may also be what happened in the `node_modules` incident reported in H1a (not proven).

### Test Verification Results
- `pnpm check`: pass, 16 files / 70 tests.
- `pnpm build` and `pnpm build --mode staging`: pass; no metrics markers in either output.
- `pnpm test:e2e` ×4: 27 passed each round, 0 failed (chromium 18, metrics 9). The 4th round ran after `node_modules` was re-linked.
- `pnpm test:perf` ×2: 3 passed each time.
- Existing e2e specs: no assertion changed; only test b's `test.fail()` line was removed.

### Not checked
- A real drag from the desktop (tests dispatch synthetic drag events; a synthetic drop never triggers the browser's own navigation, so the tests check that the drop's default action is cancelled).
- Other browsers, screen readers, touch devices.
- AES-encrypted and owner-password-only PDFs from other producers (the generated test file uses RC4-128 with a user password).

### Dependencies Added
- None.