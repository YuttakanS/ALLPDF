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
  - UI modal dialog [`SplitDialog.tsx`](../src/app/viewer/SplitDialog.tsx) with live bilingual validation feedback and download triggers.
- **Unit & E2E Tests**:
  - Unit tests in [`tests/unit/merge-split.test.ts`](../tests/unit/merge-split.test.ts) (12 tests): verified bilingual error messages, range parsing, interval splitting, selection splitting, multi-doc merging order, per-file remove/undo, multi-doc export with mixed orientations, and `.zip` bundle integrity via `fflate.unzipSync`.
  - E2E acceptance test in [`tests/e2e/merge-split.spec.ts`](../tests/e2e/merge-split.spec.ts): verified merging A(3p) + B(5p) -> 8 pages, thumbnail virtualization, per-file collapse and remove with undo, out-of-bounds rejection in UI, and `.zip` archive download.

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
  - Unit tests in [`tests/unit/export-roundtrip.test.ts`](../tests/unit/export-roundtrip.test.ts):
    - Exported PDF reopened with our own engine (`PdfDocument.open`): page count, dimensions, and rotation deltas match.
    - Exported PDF reopened with `pdf.js` (`pdfjs-dist`): verified `doc.numPages`, metadata Title/Author (`เอกสารทดสอบภาษาไทย`), page dimensions, and page rotation.
    - Pixel-diff verification: compared rasterized baseline pixels against exported page with rotation applied. Measured pixel diff: **0.0000%** (0 different bytes), well within stated tolerance (< 0.05%).
  - E2E acceptance tests in [`tests/e2e/export-save.spec.ts`](../tests/e2e/export-save.spec.ts):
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
- **Accessible Keyboard Help Drawer ([`HelpDialog.tsx`](../src/app/viewer/HelpDialog.tsx))**:
  - Modal dialog documenting all keyboard shortcuts categorized by navigation, operations, and history.
  - Triggerable via toolbar button (`[data-testid="help-btn"]`), `F1`, or `?` key.
  - ARIA modal semantics and Escape key dismissal.
- **Visual Feedback & Toast System ([`ToastContainer.tsx`](../src/app/viewer/ToastContainer.tsx), [`ProgressIndicator.tsx`](../src/app/viewer/ProgressIndicator.tsx))**:
  - Floating non-blocking toast notifications for operations (rotate, delete, reorder, merge, split, export, undo/redo).
  - Indeterminate progress indicator with 500ms debounce threshold for long-running operations.
- **Mobile Responsive Layout**:
  - Automatic sidebar collapse on mobile viewports ($\le 768$ px, e.g. 375×667).
  - Slide-out bottom sheet drawer (`[data-testid="mobile-bottom-sheet"]`) on mobile screens.
  - Multi-touch pinch-to-zoom gesture tracking on the viewport container.
- **Acceptance & Verification**:
  - Unit tests in [`tests/unit/i18n.test.ts`](../tests/unit/i18n.test.ts): verified 100% key parity between Thai and English, interpolation, and character integrity.
  - E2E acceptance tests in [`tests/e2e/app-shell-ux.spec.ts`](../tests/e2e/app-shell-ux.spec.ts): verified Thai/English language toggle, help modal shortcut listings, toast feedback, and mobile viewport (375×667) bottom sheet behavior.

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

## Phase 1H / H1b.1: Review follow-ups for H1b (`branch: phase-1h`)

Commits: `1796281` (PLAN, Headcode's edit), `8b17a60` (all 8 items with their tests).

| # | Item | Change | Test (new unless noted) |
|---|---|---|---|
| 1 | Drop while the password dialog is open | The dialog backdrop accepts dropped files (`onDropFiles`) and hands them to the same drop handling as the start screen, so the new file opens and the dialog closes. | `open-flow.spec.ts` "a file dropped while the password dialog is open wins": the drop is now dispatched at `document.elementFromPoint` in the middle of the window (the dialog). New test: drop on the backdrop corner with a document open. |
| 2 | Focus trap, focus return | Tab and Shift+Tab wrap inside the dialog. While a password is checked (field disabled), the dialog element (`tabIndex=-1`) holds focus. On close, focus goes back to the control that had it before the dialog opened, if it is still on the page. | e2e: 10 × Tab and 10 × Shift+Tab, `document.activeElement` inside the dialog after every key; after Escape, focus is back on the button. |
| 3 | Viewer shortcuts behind a dialog | `PdfViewer` ignores shortcuts while any `[role="dialog"][aria-modal="true"]` is in the page (password, help, split). | e2e, two tests: (a) click the dialog title, then Delete, Backspace, Ctrl+A, Delete; (b) Delete and Backspace while a wrong password is being checked (field disabled at that moment). Page count stays 3. |
| 4 | Export success toast | Shown only if the session is still live after `saveExport`. | `stale-results.test.ts`: the save finishes after another file was opened → no toast, busy flag of the new session kept. |
| 5 | PDF by header | `looksLikePdf`: MIME or extension, else the first 5 bytes (`file.slice(0, 5)`) equal `%PDF-`. `choosePdfToOpen` is async and reads headers only until the first PDF. The merge path (`addFiles`) uses the same check. | `open-choice.test.ts`: header cases, only `slice(0, 5)` is read (never `arrayBuffer` of the whole file, nothing when name/MIME already match), `report` with empty MIME is chosen, merge of `report`. e2e: `report` with empty MIME dropped on the start screen opens. |
| 6 | Worker test for freeing failed opens | The test counts MuPDF's own `destroy()` calls (`vi.spyOn(mupdf.PDFDocument.prototype, 'destroy')`): 1 after the missing password, 2 after a wrong one, still 2 after the right one. | `password-flow.test.ts` first test (assertions added). |
| 7 | Link or text dragged onto the page | The window listener also cancels `dragover`/`drop` of links and text that no target handled, except over text fields (dropping text into a field still works). | e2e: link and text drags on the header and in the middle, with and without a document open: `dragover` and `drop` defaults are cancelled, URL unchanged. |
| 8 | Formatting, autocomplete | `App.tsx:259` fixed; password field `autoComplete="new-password"`. | e2e (focus test) checks the attribute. |

### New tests fail on the code before the fix
Run against the code before the fix (`1796281` plus the new tests, `vite build`):
- Unit: 5 of the new unit tests failed:
  - `open-choice`, 4 tests: `looksLikePdf` missing ×2; `two.pdf` chosen instead of `report`; the merge skipped `report`.
  - `stale-results` export toast: 1 toast in the new session.
- E2E: 6 of 6 new or changed e2e tests failed:
  - centre drop: the file did not open
  - backdrop drop: the page count stayed `/ 3`
  - focus: `autocomplete` was `off`. Run again with that line removed, 9 of the 20 Tab/Shift+Tab presses left the dialog (`BODY`, the demo button).
  - shortcuts: `/ 2`
  - `report`: did not open
  - link/text: defaults not cancelled
- Later split: the shortcut test was split into "input enabled" and "while checking". Both failed when only the viewer guard was removed: `/ 0` after Ctrl+A + Delete, and `/ 2`.
- Item 6: the fix already existed (H1b), so the test was checked against it with the two `doc.destroy()` calls removed from `pdf.worker.ts`. It failed with "expected destroy to be called 1 times, but got 0". The worker file was restored afterwards (no diff).

### Existing tests changed
- `open-flow.spec.ts`:
  - The test "a file dropped while the password dialog is open wins" drops at `elementFromPoint` instead of on `drop-zone` (required by PLAN item 1). It now also checks that the drop's default was cancelled.
  - The `dropFiles` helper accepts a selector, a point or `'center'`.
  - No other assertion changed.
- `open-choice.test.ts`: `choosePdfToOpen` is async now, so its two existing tests `await` it. The helper builds real `File` objects. Their assertions are unchanged.
- `password-flow.test.ts`: the first test gained the `destroy` assertions.

### Deviations
- The header check also applies to files merged into the viewer (`use-viewer-commands.ts` `addFiles`). Reviewer Nit 2 named the same check there.
- `App.tsx` numbers each file choice and drop. A drop whose header check finishes after a later choice does nothing (the check is async now).
- `pnpm exec prettier --check` fails on most source files at `HEAD` as well (the code was never formatted with the repo's Prettier settings). So only the reported line was fixed, by hand. No file was reformatted.

### Bundle (production)
- `index` 311.09 kB (96.49 kB gzip), was 310.59 kB.
- `PasswordDialog` 3.59 kB (1.64 kB gzip), was 2.69 kB.
- `pdf.worker` 6.12 kB (unchanged).

## Phase 1H / H2a: Tile scheduler on the main thread (`branch: phase-1h`)

Commits:
| Commit | Content |
|---|---|
| `8ba64e7` | (ก) measurement: counters in the old `PageView` (metrics build only), `tests/perf/h2a-probe.mjs`, ADR-002 part 1 |
| `cda94cb` | (ข) `tile-scheduler.ts` and its unit tests; `TileCache.set` returns whether it stored the bitmap |
| `becf4f7` | (ค) `PageView`, session and viewport use the scheduler; test c unmarked; new H2a e2e |
| `ceb5d57` | (ง) scroll through `requestAnimationFrame`; binary search for the current page and the visible pages |
| `a7a64eb` | tile counter reads the store (decided by measurement) |
| `775702d` | `perf-baseline.spec.ts`: DPR 2 open and scroll numbers, app-only open (`open-app-*`) |
| (this commit) | ADR-002 results table, LOG |

### Measured causes (details and numbers in ADR-002 part 1)
- **Bug c.** The tile effect re-ran on every finished tile. `ViewerViewport` set React state per tile and passed a new `onTileRendered` arrow, which is an effect dependency.
  - Each re-run threw away the results of the requests still in flight and requested those tiles again.
  - Opening 100 pages: 153–171 of 177–195 requests were for tiles already in flight; 159–177 results were thrown away.
  - The same mechanism causes 72–75 % of the requests during scroll and zoom.
- **H0's fast and slow open groups.** Not reproduced in 9 runs today (6.08–8.13 renders per tile). The cause of H0's 1.8 group is unknown.
- **Open long task.** The 85–140 ms task is Playwright's `setInputFiles` decoding the file inside the page, in the same task as the change event.
  - Chrome trace, 500 pages: 97–101 ms of 137–140 ms is Playwright's injected function; app code is 1.3–2.0 ms.
  - With the file handed over like a browser does: no long task and no long animation frame over 50 ms, before or after H2a. Longest app task 35–43 ms (traced), mostly a 34 ms layout after the viewer mounts.

### Criteria
| Criterion | Result | Evidence |
|---|---|---|
| Test c passes without `test.fail()` | Pass | e2e ×3; also with `H0_UNMARKED=1` |
| Renders per tile ≤ 1.1 at open, scroll and zoom (100 and 500 pages, DPR 1 and 2) | Pass: 1.00 everywhere | `pnpm test:perf` ×3 (100 and 500 at DPR 1; 100 at DPR 2 with open, scroll, zoom); e2e H2a tests at DPR 1 and 2 assert it |
| Open renders per tile not split into two groups in 6 solo runs | Pass: 1.00 in 6 of 6 | `h2a-probe.mjs --pages 100 --runs 6 --deliver input` (before: 6.08–8.13) |
| No tile rendered more than twice | Pass: at most 1 | perf ×3, e2e asserts ≤ 2 |
| e2e measures the long task when opening 500 pages | Pass, not an expected failure: 0 long tasks | `h0-bugs.metrics.spec.ts` test g (browser-style hand-over), e2e ×3; perf `open-app-500` ×3 |
| Toolbar and sidebar render only on page change | Pass | `render-counts.metrics.spec.ts` ×3: toolbar 4, sidebar 4 for 4 page changes (viewport 60, was ~102–105) |
| Tests d and e still expected failures | Pass | With `H0_UNMARKED=1`: d 144 of 144 samples white (as before), e no toast |
| Every visible tile sharp at the current zoom after scroll and after zoom stop | Pass | New e2e at DPR 1 and 2. For every mounted page, the zoom of its tiles equals the current zoom and no wanted tile is missing (`__ALLPDF_DEBUG__.tiles()`). No white sample in the visible part of any visible page. |
| Scheduler keeps no memory per off-screen tile | Pass | Unit test: a cancelled queued tile leaves `pending`. Only queued and in-flight tiles are held. |
| Off-screen tile requests cancelled before they reach the worker | Pass | At most 4 requests at the worker. Unit test: a cancelled tile is never sent. Probe: 6 of 24 tiles cancelled before sending at open. |
| No allocation per scroll event | Pass (by reading) | Passive native listener that only schedules one frame. `handleScroll` runs at most once per frame. Not measured with an allocation profiler. |
| Tile counter: React state or store | Moved to the store | 3 alternating runs per way, same numbers (ADR-002 decision 5) |

### Before / after (3 `pnpm test:perf` runs per side, same day, solo; full table in ADR-002)
| Metric | Before (`8b17a60`) | After |
|---|---|---|
| Renders per tile, 100 p: open / scroll / zoom | 7.38–8.13 / 3.93–3.97 / 3.34–3.84 | 1.00 / 1.00 / 1.00 |
| Renders per tile, 500 p: open / scroll / zoom | 6.71–8.13 / 3.79–3.91 / 3.14–3.50 | 1.00 / 1.00 / 1.00 |
| Renders per tile, DPR 2: open / scroll / zoom | 19.19–22.01 / 1.77–1.89 / 2.50–2.87 | 1.00 / 1.00 / 1.00 |
| Most renders of one tile (any phase) | up to 58 | 1 |
| First page complete: 100 p / 500 p / DPR 2 | 298–323 / 299–319 / 1,098–1,335 ms | 139–148 / 144–147 / 168–190 ms |
| Queue drain after scroll (includes 600 ms quiet window): 100 p / 500 p / DPR 2 | 829–844 / 860–999 / 1,986–2,470 ms | 657–674 / 656–658 / 692–693 ms |
| Queue drain after zoom: 100 p / 500 p / DPR 2 | 1,742–1,947 / 1,327–1,633 / 5,749–6,827 ms | 826–857 / 639–809 / 691–694 ms |
| Long tasks: app open (100 / 500 p), scroll, zoom | 0 | 0 |
| `setInputFiles` task at open (harness), 100 / 500 p | 88–95 / 128–131 ms | 86–96 / 130–131 ms |
| Canvas at 400 %: DPR 1 / DPR 2 | 31.0 / 124.1 MB | unchanged (H2b) |

### Files
- New:
  - `src/app/viewer/tile-scheduler.ts`
  - `tests/unit/tile-scheduler.test.ts` (10)
  - `docs/ADR-002-RENDER-PIPELINE.md`
  - `tests/perf/h2a-probe.mjs` (measurement tool, not in the PLAN list)
- Changed, in the PLAN list:
  - `PageView.tsx`, `ViewerViewport.tsx`, `tile-cache.ts`, `Toolbar.tsx`
  - `session-store.ts`
  - `h0-bugs.metrics.spec.ts`, `perf-baseline.spec.ts`
- Changed, outside the PLAN list:
  - `src/app/state/selectors.ts`: the binary search lives where `findLayoutAt` was.
  - `src/app/viewer/PdfViewer.tsx`: guard comment only.
  - `tests/helpers/perf-probe.ts`: new helpers.
  - `tests/unit/session-store.test.ts`: binary search tests.

### Existing tests changed
- `h0-bugs.metrics.spec.ts`: test c lost its `test.fail()` line; the assertion is unchanged. Three tests were added.
- `perf-baseline.spec.ts` (measures only, asserts no targets):
  - The DPR 2 test now scrolls through the document and back to the top before zooming.
  - New `open-app-*` tests.
  - The before side was measured with this same spec, so the comparison is fair. The DPR 2 numbers are not directly comparable with the H0–H1b tables.
- No other e2e assertion changed.

### Deviations
- Test c was unmarked in (ค), the commit that fixes it, not in (จ), so that every commit passes `pnpm test:e2e`.
- The open long-task e2e (test g) is a normal passing test, not an expected failure. The measurement shows the app's open has no long task over 50 ms. The number reported as "open long task" since H0 is the test harness (ADR-002). Headcode should decide whether this settles the "open ≤ 50 ms" criterion of H2b.
- Rotation is part of the tile key, as required. Before H2a, a rotated page reused its cached tiles; now its visible tiles are rendered once more at the new key. The canvas keeps the old pixels until the new tiles cover them, so no white flash. Bug d is unchanged (144 of 144 white samples, still an expected failure).

### Bundle (production)
- `index` 314.21 kB (97.61 kB gzip). After H1b.1 it was 311.09 kB (96.49 kB gzip): +3.1 kB, +1.1 kB gzip.
- `PasswordDialog` 3.59 kB and `pdf.worker` 6.12 kB, unchanged.
- No metrics markers in the production or staging build (`__ALLPDF_DEBUG__`, `countRender`, `openTimingMarks`, `tileDebugPages`, `noteDebugScheduler`, `tileRenderCounts`, `workerInFlight`: 0 matches).

### Test Verification Results
- `pnpm check`: pass, 17 files / 87 tests.
- `pnpm build`: pass. Staging build (`vite build --mode staging`, temporary output folder, deleted afterwards): pass, same `index` hash as production, no markers.
- `pnpm test:e2e` ×3, one at a time: 36 passed / 0 failed each run (chromium 24, metrics 12).
- `pnpm test:perf` ×3 after (5 passed each) and ×3 before (5 passed each).
- `H0_UNMARKED=1` metrics: c passes; d and e fail for the old reasons.

### Moved to H2b
- Bug d: culling and rendering in rotated coordinates (rotation in the worker matrix).
- Canvas limit: 124.1 MB per page canvas at 400 % and DPR 2.
- Worker priority queue and dropping old generations in the worker.
- `destroy()` of `Pixmap`/`Page`.
- `DOC_PAGE_SIZES`: open still sends 500 page-size requests for 500 pages.

### Not checked
- Real user scrolling or pinch-zoom on a touch device; other browsers.
- Allocation per scroll event (checked by reading the code only).
- Linux/CI.
- The 23–24 ms `V8.InvokeApiInterruptCallbacks` in the traced change task (probably the profiler starting).

### Dependencies Added
- None.

## Phase 1H / H2a.1: Follow-ups from the H2a review (`branch: phase-1h`)

Commits:
| Commit | Content |
|---|---|
| `27a634c` | F1 and `?` close the Help dialog again; other shortcuts stay blocked while a dialog is open |
| `b72c3fd` | Tile retry with back-off, request timeout, scheduler `stats` only in the metrics build, 500-page renders-per-tile e2e |
| `363d50a` | Formatting in files H2a touched (blank line, end-of-file newlines) |

### Criteria
| Criterion | Result | Evidence |
|---|---|---|
| F1 / `?` close Help; other shortcuts still blocked while a dialog is open | Pass | `tests/e2e/help-keys.spec.ts` (new). The F1/`?` part failed before the fix; the "Delete is blocked" part already passed before (it guards existing behaviour). |
| A failed tile is asked again a limited number of times, with a delay, then stops | Pass | `tile-scheduler.ts`: 2 retries, 250 ms x failure count. Reproduced first: e2e in `h0-bugs.metrics.spec.ts` (`failNextTiles(2)`, failure answered after 200 ms) left 2 tiles missing on the old code; passes now. Unit tests: a failed tile is rendered again on its own and drawn; a tile that always fails is retried the set number of times, then given up; a tile cancelled while it waits for a retry is not sent again. |
| A request the worker never answers does not hold one of the 4 slots forever | Pass | 15 s timeout per request at the worker (no timer for queued tiles; one shared retry timer). Unit tests: the slot is freed after the timeout; an answer after the timeout but before the retry is used (no second render); queued tiles have no timers. |
| Scheduler `stats` not in the production bundle | Pass | `stats` is null outside metrics builds, updates behind `__ALLPDF_METRICS__`. `prod-bundle.spec.ts` checks the new marker names; 0 matches in production and staging builds. |
| e2e asserts renders per tile ≤ 1.1 at 500 pages | Pass | `h0-bugs.metrics.spec.ts` (new test; it also passed on the code before, it is a new guard, not a fix) |
| Formatting in files H2a touched | Pass | `363d50a`; no repo-wide Prettier run |

### Existing tests changed
- `tests/unit/tile-scheduler.test.ts`: the existing test "a failed render …" now passes `{ maxRetries: 0 }` (it tests the give-up path, which now comes after the retries); reads of `stats` use `s.stats?.` because `stats` can be null. Assertions unchanged.
- `tests/e2e/prod-bundle.spec.ts`: more marker names in the list.

### Fragile on a slower machine (CI)
- The retry e2e: the forced failure is answered after 200 ms and the test polls up to 10 s.
- The 15 s request timeout: a tile that really takes longer than 15 s (very slow device, huge page) is retried; it is not lost.

## Phase 1H / H2b: Worker pipeline, rotation in the worker, canvas limited to the window (`branch: phase-1h`)

Commits:
| Commit | Content |
|---|---|
| `8c67df6` | (ก) measurement tools: `tests/perf/h2b-probe.mjs`, `tests/perf/h2b-pixels.mjs`; "before" measured on `a8822ea` |
| `f99a9fe` | (ข) `request-queue.ts`: priority classes, aging, generation drop; typed protocol |
| `dd86c42` | (ค) `destroy()` of MuPDF objects on every path |
| `afac50f` | (ง) `DOC_PAGE_SIZES` in time slices |
| `5ac1424` | (จ) rotation in the worker matrix, culling and tile key in displayed coordinates, test d unmarked, pixel tests |
| `e3e98f2` | (ฉ) page canvas covers only the viewport window rows |
| (this commit) | (ช) "after" numbers, ADR-002 part 2, LOG; `h2a-probe.mjs --throttle` |

### Criteria
| Criterion | Result | Evidence |
|---|---|---|
| Test d passes without `test.fail()` | Pass | e2e; it failed (expected) on every run before (ข)–(ง) and passes since (จ) |
| Pixel test 90/180/270 at 400 %: no white, image = turned 0° image | Pass | `rotation.metrics.spec.ts`: visible part 0 white samples for each turn; image compare on portrait, landscape and file `/Rotate 90` (method and limits in ADR-002 part 2) |
| Opening 500 pages sends 1 page-size request; merging uses the same path | Pass | Unit `page-sizes.test.ts`; e2e "opening a 500-page file sends one page-size request; merging a file sends one more"; probe: 27 messages (was 526) |
| 2000 pages do not delay the first tile | Pass | First page complete 112–142 ms (before 119–125 ms); unit test: a tile sent during the sizes is answered first |
| Old-generation requests dropped before render; priority order; thumbnails never starved | Pass | `request-queue.test.ts`, `worker-dispatcher.test.ts` |
| Every dropped request is answered; no scheduler slot leaks | Pass | Unit tests: every request answered exactly once (handled or dropped, `stale: true`); a stale answer frees the slot and is re-sent with the current generation while the tile is wanted (code limit: 3 re-sends), and forgotten when not |
| `destroy()` on `Pixmap`/`Page` on every path, also on error, never twice, nothing in use | Pass | `worker-destroy.test.ts` counts calls per object; it failed before (ค) with 0 destroy calls. Worker heap after 507 tiles: 22.0 MB (before 54.9 MB) |
| Renders per tile ≤ 1.1 in all cases incl. 500 pages | Pass: 1.00 | e2e (100/500 pages, DPR 1 and 2, canvas-window test), probe scroll 1.00 |
| Scroll 1 → 500, queue empty within 1 s | Pass: 22–24 ms | probe ×3 |
| 400 % DPR 2 backing store ≤ 256 MB | Pass: 57.4 MB top, 89.6 MB page border | probe ×3; e2e `canvas-window.metrics.spec.ts` asserts ≤ 256 MB and smaller than a whole page |
| No white bands, no jumping, tiles never in the wrong place when the canvas moves | Pass | `canvas-window.metrics.spec.ts`: tall page scrolled in 240 px steps down and up: canvas moved, no white sample on screen at any step (going up without waiting for the worker), same picture going down and up and on a brand-new canvas. Checked that the test catches errors: copying the shared rows 1 px off, copying them to the wrong place, or drawing tiles 2 px off each make it fail. |
| Long task at open, 500 pages, CPU 6x, re-measured | Measured: 50, none, 59 ms (before 54, 57, 58) | Belongs to the viewer mount on the main thread (React render + `PageView` canvas setup), not the worker; details in ADR-002 part 2. At normal CPU: 0 long tasks. |
| Unrotated images unchanged | 12 of 14 identical; 2 differ because the before build drew them wrong | `h2b-pixels.mjs`; see ADR-002 part 2 |
| Test e still an expected failure | Pass | e2e |
| Protocol fully typed, no `any` | Pass | `WorkerActionMap`, `WorkerPayload<A>`, `WorkerResult<A>`; `pnpm check` (lint + tsc) |
| Export, split, thumbnails, undo/redo of rotation still work | Pass | existing e2e unchanged and passing |

### Before / after (details and notes in ADR-002 part 2)
| Metric | Before (`a8822ea`) | After |
|---|---|---|
| Messages at open, 500 / 2000 pages | 526 / 2,026 | 27 / 27 |
| First page complete, 100 / 500 / 2000 pages | 109–126 / 107–115 / 119–125 ms | 104–119 / 115–125 / 112–142 ms |
| Worker idle after open, 500 / 2000 pages | 163–172 / 243–248 ms | 133–138 / 140–166 ms |
| Queue drain after fast scroll | 24–26 ms | 22–24 ms |
| MuPDF heap after 507 tiles | 54.9 MB | 22.0 MB |
| Canvas at 400 %, DPR 1 top / border | 29.6 / 59.2 MB | 16.7 / 29.6 MB |
| Canvas at 400 %, DPR 2 top / border | 118.3 / 236.7 MB | 57.4 / 89.6 MB |
| CPU 6x, 500 pages: long task | 54–58 ms | 50 / – / 59 ms |

### Files
- New: `src/workers/request-queue.ts`, `tests/unit/request-queue.test.ts`, `tests/unit/worker-dispatcher.test.ts`, `tests/unit/worker-destroy.test.ts`, `tests/unit/page-sizes.test.ts`, `tests/e2e/rotation.metrics.spec.ts`, `tests/e2e/canvas-window.metrics.spec.ts`, `tests/perf/h2b-probe.mjs`, `tests/perf/h2b-pixels.mjs`.
- Changed, in the PLAN list: `tile-scheduler.ts`, `PageView.tsx`, `pdf.worker.ts`, `protocol.ts`, `worker-client.ts`, `PdfDocument.ts`, `docs/ADR-002-RENDER-PIPELINE.md`.
- Changed, outside the PLAN list:
  - `src/app/state/session-store.ts`: raises the generation on zoom/model change; loads all sizes with one request.
  - `src/app/viewer/ViewerViewport.tsx`: passes the on-screen range to `PageView` (for visible vs edge priority).
  - `src/shared/errors.ts`: `StaleRequestError`.
  - `tests/helpers/perf-probe.ts`: `whiteSamplesInVisiblePart` samples over the page container (a canvas may cover part of the page) and takes the rotation.
  - `tests/perf/h2a-probe.mjs`: `--throttle`.
- `tile-cache.ts` (in the PLAN list) did not need a change.

### Existing tests changed
- `tests/e2e/h0-bugs.metrics.spec.ts`: test d lost its `test.fail()`; assertion unchanged. New tests added (page-size requests).
- `tests/unit/stale-results.test.ts`: stubs `pageSizes` instead of `pageSize` (the store now asks for all sizes at once); assertions unchanged.
- `tests/unit/tile-scheduler.test.ts`: the base object of the existing tile-key test has the new `pageWidth`/`pageHeight`; assertions unchanged.
- `tile` payloads in unit tests gained `rotation: 0`.
- No other e2e assertion changed.

### Fragile on a slower machine (CI)
- `canvas-window.metrics.spec.ts` step test: about 45 s here (24 steps, each waits for the worker), timeout 240 s. "No white going up" waits 3 frames and relies on the tile cache (128 MB) still holding the page's tiles.
- `rotation.metrics.spec.ts` image test: 4000 x 3600 viewport; limits leave about 4x room over the values measured here; another GPU/rasterizer could differ more at edges.
- Page-size slice tests use a slice budget of 0, so their order does not depend on speed.

### Deviations
- `DOC_PAGE_SIZE` (one page) kept next to `DOC_PAGE_SIZES`.
- The stale answer uses error code `InternalError` with `stale: true`, not a new code, so no new user-facing message is needed.
- The tile key also holds the page size in device px (needed so a tile rendered before the real page size was known is never reused).
- Columns are not culled (no horizontal window in the viewer yet); the canvas is limited by rows.
- 2 of the 14 unrotated screen images differ from the before build, because the before build drew them wrong (ADR-002 part 2). Headcode decides whether this meets "unrotated images unchanged".

### Bundle (production)
- `index` 317.98 kB (98.99 kB gzip), was 314.21 kB (97.61 kB gzip): +3.8 kB, +1.4 kB gzip.
- `pdf.worker` 10.07 kB, was 6.12 kB. `PasswordDialog` 3.59 kB unchanged.
- No metrics markers in production or staging builds.

### Not checked
- Real devices, touch scrolling, other browsers; Linux/CI.
- DPR other than 1 and 2 (fractional DPR places the canvas at fractional CSS px).
- The layout of a page wider than the viewer at 400 %: the page wrapper is centred with `left: 50%` and `translateX(-50%)`, so its left part is probably outside the scrollable area (seen in the code, not tested). H2b does not change this layout.

### Dependencies Added
- None.

## Phase 1H / H2b.1: Follow-ups from the H2b review and the CI failure at `3c48a05` (`branch: phase-1h`)

Commits:
| Commit | Content |
|---|---|
| `cb42c8d` | PLAN: H2b.1 tasks and the page-size rule for tests |
| `17ecbbf` | (0) CI: long task when the viewer comes up — font stack, SVG icons, synthetic PDF in a worker |
| `30caee5` | (1, S1) no tile request before the page size is known |
| `4ae47c1` | (2, S2) picture of non-Letter pages right after opening equals MuPDF tiles |
| `ab21baf` | (3, S3) turned pages at 400 % equal MuPDF tiles pixel for pixel |
| `9356407` | (4, S4) page canvas as row strips |
| `f0d984b` | (5, S5) wide pages scroll to both edges; zoom keeps the page in view |
| `f136949` | (6) nits: worker queue survives a reply it cannot post; `DOC_PAGE_SIZE` removed; end-of-file newlines |
| `cbcb043` | ADR-002 part 3, LOG, PLAN status |
| (this commit) | review follow-ups: A4 first-page numbers, 500-page render test, bitmap closed on a failed post, zoom anchor from a pending zoom |

### Criteria
| Criterion | Result | Evidence |
|---|---|---|
| CI on `origin/phase-1h` passes | Pending | Checked after Headcode pushes |
| `viewer.spec.ts` at CPU 4×, 5 runs in a row | Pass: 5/5 (also 5/5 at 6× then; re-measured in H3 at 6×: 51–57 ms in the first jump, ADR-002 part 4) | `ALLPDF_CPU_THROTTLE=4 … --repeat-each 5`; long tasks after load before/after in ADR-002 part 3 |
| Failure message lists every long task | Pass | `viewer.spec.ts`: `{startMs, durationMs}` per task |
| Renders per tile ≤ 1.1 (Letter, A4, A4L, A5; 100 and 500 pages; DPR 1 and 2) | Pass: 1.00 everywhere | `page-size-probe.mjs`; e2e `page-sizes.metrics.spec.ts` (A4, A4L at 100 pages; A4 at 500 pages DPR 1) fails when the `sizeKnown` gate is removed (1.22 / 1.17 at DPR 1, 1.67 at 500 pages). On `3c48a05` as built it would report 1.00: that build counted the tile pixel size in the key, so the extra renders did not show |
| Picture e2e fails on `a8822ea`, passes on HEAD | Pass | 8 of 8 fail on `a8822ea` (24,811–118,951 px differ), 0 px differ on HEAD |
| Turned pages: per-block limit ≤ 3 and a test that catches one misplaced tile | **Deviation** | Exact comparison with MuPDF reference instead (block mean of a correct page reaches 10.3); unit test `image-diff.test.ts` shows the misplaced tile is caught. See ADR-002 part 3 |
| Pictures still right after the canvas change (rotate, scroll, zoom, resize) | Pass | `rotation.metrics.spec.ts` (exact at 0/90/180/270), `canvas-window.metrics.spec.ts`, `page-sizes.metrics.spec.ts`, full e2e |
| Wheel at 400 % DPR 2, 60 down / 60 up, 3 runs: no long task > 50 ms | Pass: 0 / 0 | `wheel-probe.mjs`; also 0 at DPR 1 and at 100/250/300 % DPR 2 |
| Backing store at 400 % DPR 2 ≤ 256 MB, no white bands | Pass: 57.4 / 99.2 MB | `canvas-window.metrics.spec.ts` |
| Horizontal scroll to both edges at 200 % and 400 %, narrow pages centred, no vertical jump on zoom | Pass | `horizontal-scroll.spec.ts` (fails on the old code: left edge 119 / 940 px out of reach, page 3 after zoom) |
| Unit: a `postMessage` that throws does not hold up the next request | Pass | `worker-answer.test.ts` (fails without the fix: "queue stopped") |

### Files
- New: `src/app/viewer/icons.tsx`, `src/workers/synthetic.worker.ts`, `tests/e2e/page-sizes.metrics.spec.ts`, `tests/e2e/horizontal-scroll.spec.ts`, `tests/helpers/tile-checks.ts`, `tests/helpers/reference-tiles.ts`, `tests/helpers/image-diff.ts`, `tests/unit/image-diff.test.ts`, `tests/unit/worker-answer.test.ts`, `tests/perf/trace-analysis.mjs`, `tests/perf/viewer-scroll-probe.mjs`, `tests/perf/page-size-probe.mjs`, `tests/perf/wheel-probe.mjs`.
- Changed, in the PLAN list: `selectors.ts`, `session-store.ts`, `PageView.tsx`, `ViewerViewport.tsx`, `pdf.worker.ts`, `protocol.ts`, `PdfDocument.ts`, `rotation.metrics.spec.ts`, `tests/helpers/*`, `tests/perf/*`, ADR-002.
- Changed, outside the PLAN list:
  - `index.html` (one font stack), `App.tsx`, `Toolbar.tsx`, `ThumbnailSidebar.tsx`, `HelpDialog.tsx`, `SplitDialog.tsx`, `ToastContainer.tsx`, `PdfViewer.tsx`: SVG icons instead of emoji, no inline font family (cause 1 of the CI long task).
  - `th.ts`, `en.ts`: emoji prefixes removed from 3 strings (the icon is drawn by the component).
  - `worker-client.ts`: `pageSize()` removed. `docs/CONTRACTS/worker-protocol.contract.md`: `DOC_PAGE_SIZES` instead of `DOC_PAGE_SIZE`.

### Existing tests changed
- `viewer.spec.ts`, `page-sizes.metrics.spec.ts`, `canvas-window.metrics.spec.ts`: a page can have several canvases now; locators take `.first()`, canvas top is the top of the first strip. Assertions unchanged. `viewer.spec.ts` also got the optional CPU throttle and the long-task list in its message.
- `rotation.metrics.spec.ts`: the whole-image limits stay; the exact comparison is added.
- `h0-bugs.metrics.spec.ts`: helpers moved to `tile-checks.ts`; the two `DOC_PAGE_SIZE` absence checks removed (the action no longer exists).
- `engine-facade.test.ts`, `export-roundtrip.test.ts`, `worker-destroy.test.ts`, `page-sizes.test.ts`: `pageSizes()` / `DOC_PAGE_SIZES` instead of the removed one-page call; `worker-destroy` expects 9 loaded pages (3 measured instead of 1).

### Fragile on a slower machine (CI)
- `horizontal-scroll.spec.ts` waits for the smooth scroll to stop (scrollTop unchanged for 5 frames) before it measures.
- The exact picture tests depend on the browser drawing an `ImageBitmap` 1:1 into the canvas; another GPU path that filters would fail them (not seen here, DPR 1 and 2).

### Deviations
- S3: exact reference comparison instead of the per-block limit (ADR-002 part 3). Reviewer decides.
- Wheel at CPU 4× still has long tasks (69–77 per direction, longest 146–164 ms, before 476–587 ms); the plan's criterion is at normal CPU.

### Bundle (production)
- `index` 320.64 kB (100.15 kB gzip), was 317.98 kB (98.99 kB gzip).
- `pdf.worker` 9.74 kB, was 10.07 kB. New `synthetic.worker` 0.24 kB; the synthetic PDF builder (92 kB) is still a lazy chunk of the production build, loaded only with `?synthetic=` (moved out of production in H5).

### Not checked
- Real devices, touch scrolling, other browsers; Linux/CI until the push.
- Zoom anchoring with pinch zoom (there is none yet) and with fit-width/fit-page on a page wider than the view.

### Dependencies Added
- None.

## Phase 1H / H3: Memory and lifecycle (`branch: phase-1h`)

Commits:
| Commit | Content |
|---|---|
| `da4a999` | `DOC_CLOSE` frees the MuPDF document at once |
| `3b9572f` | thumbnail cache: LRU with a 16 MB ceiling |
| `af9271b` | a merged document that nothing can show again is closed |
| `9b8781b` | size ceilings: 200 MB a file, 400 MB a session, refused before reading |
| `32fc091` | probe: worker heap over open/close rounds |
| `161a6bd` | rotation placeholder without copying pixels; pages centred by layout |
| (this commit) | ADR-002 part 4, LOG, PLAN status; `h2a-probe.mjs --hide` |

### Criteria
| Criterion | Result | Evidence |
|---|---|---|
| Unit: 20 rounds of open and close, documents in the worker back to 0 | Pass | `worker-close.test.ts`: count back to the start after every round, 20 `destroy()` calls, each document once (before: 0 calls) |
| Documents closed when the session ends | Pass (since H1a) | `session-store.test.ts` (existing) |
| Documents closed when removed and no longer in the undo history | Pass | `session-store.test.ts`: merge undone + redo dropped; remove step pushed out of a 3-step history; a merge still loading and the primary document stay open |
| `DOC_CLOSE` calls `destroy()` on the `PDFDocument` | Pass | `worker-close.test.ts`; closing twice or an unknown id destroys nothing |
| Thumbnail cache within its ceiling with 2,000 pages | Pass: ≤ 16.0 MB, ≤ 302 bitmaps | `thumbnail-cache.metrics.spec.ts` (before: 52.6 MB after 948 thumbnails; the "before" figure was measured once on the build before the fix and is not reproduced by the committed spec: the reviewer's run of that spec counted about 570 thumbnail requests, so read it as approximate) |
| Files over 400 MB together: a warning, no crash | Pass (unit) | `size-limits.test.ts`: the file that would pass 400 MB is not read and not added, a warning toast names it, the next file still merges. Not run with real 400 MB files |
| Warning when one file is too large | Pass | `size-limits.test.ts`: merge → warning toast; open → `TooLarge` message, file not read |
| Cause of the mount work at CPU 6× | Measured, not changed | ADR-002 part 4: no long task after open any more; the layout left is the first text layout of the toolbar (about half) and the sidebar |
| Long task when turning a page at 400 % DPR 2 (from the H2b.1 review, N3) | Fixed: 4–6 of 56–107 ms per 4 turns → 0 | `wheel-probe.mjs --rotate 4`, 3 runs; `rotation-placeholder.metrics.spec.ts` |
| Performance: worker heap before / after closing | 38.3 → 32.7 MB after 10 rounds | `h3-close-probe.mjs`, 2 runs each; ADR-002 part 4 |

### Files
- New: `src/shared/limits.ts`, `tests/unit/worker-close.test.ts`, `tests/unit/size-limits.test.ts`, `tests/e2e/thumbnail-cache.metrics.spec.ts`, `tests/e2e/rotation-placeholder.metrics.spec.ts`, `tests/perf/h3-close-probe.mjs`.
- Changed, in the PLAN list: `ThumbnailSidebar.tsx`, `tile-cache.ts` (`deleteWhere`), `session-store.ts`, `pdf.worker.ts`.
- Changed, outside the PLAN list:
  - `src/engine/page-model/*`: `referencedDocIds()` on commands, the command manager and the model.
  - `document-opener.ts`, `use-viewer-commands.ts`, `App.tsx`: size checks before reading; `th.ts`, `en.ts`: 2 new messages.
  - `PageView.tsx`, `ViewerViewport.tsx`: rotation placeholder and centring (review item N3 of H2b.1, moved to H3 in PLAN).
  - `tests/perf/wheel-probe.mjs` (`--rotate`), `tests/perf/h2a-probe.mjs` (`--hide`), `tests/e2e/prod-bundle.spec.ts` (one more marker).
- `src/shared/errors.ts` (in the PLAN list) did not need a change: `TooLargeError` was there.

### Existing tests changed
- `session-store.test.ts`: the fake thumbnail bitmap has a width and a height (the cache counts bytes). Assertions unchanged.
- `prod-bundle.spec.ts` (one more marker) and `tile-cache.test.ts` (one more case): additions only.
- No other existing test changed.

### Fragile on a slower machine (CI)
- `thumbnail-cache.metrics.spec.ts`: 60 scroll steps over 2,000 pages, about 20 s here, timeout 180 s.
- `rotation-placeholder.metrics.spec.ts` compares screenshots pixel for pixel at DPR 1 (the worker's tile answers are held back by a wrapper around `Worker`). Another compositor could round a turned layer differently.

### Deviations and corrections
- **Correction to H2b.1.** ADR-002 part 3 and the H2b.1 LOG said `viewer.spec.ts` passes 5/5 at CPU 6×. Re-measured now on the H2b.1 build and the H3 build: at 6× the first scroll jump has a task of 51–57 ms in most runs, and the spec fails 4 of 5 runs. At 4× (the criterion of H2b.1) it passes 5/5. Details in ADR-002 part 4.
- The 400 MB case is tested with files that report their size, not with 400 MB of bytes.
- The size of a merged file counts until the document is closed; a document whose pages are all deleted but can be restored still counts.

### Bundle (production)
- `index` 324.02 kB (101.05 kB gzip), was 320.64 kB (100.15 kB gzip).
- `pdf.worker` 9.93 kB, was 9.74 kB.

### Not checked
- Real devices and other browsers; a real file near 200 MB (memory use of MuPDF for such a file is not measured).
- The rotation placeholder at DPR 2 and at fractional DPR on screen (the long-task probe ran at DPR 2; the picture test at DPR 1).
- A rotation while a page is scrolled so that only a part of its old canvases exists: the placeholder covers that part only (the rest is white until the tiles come), as before.

### Dependencies Added
- None.

## Phase 1H / H4: Errors and UX (`branch: phase-1h`)

Commits:
| Commit | Content |
|---|---|
| `0ff2246` | failed and dropped commands tell the user; export name from the file |
| `2827f1c` | export warnings name the file and come from i18n |
| `a1c2422` | App text through i18n; the error banner can be closed |
| `6cfbc18` | split and help dialogs modal for the keyboard; Delete needs focus in the pages |
| (this commit) | LOG, PLAN status |

### Criteria
| Criterion | Result | Evidence |
|---|---|---|
| e2e: merging a broken file → an error toast | Pass | `command-feedback.spec.ts` (toast with the file name, `role=alert`; the good file of the same choice still merges); `h0-bugs.metrics.spec.ts` bug e passes without its expected-failure marker |
| Unit: no hard-coded Thai or English text in `src/app/**/*.tsx` | Pass | `no-hardcoded-text.test.ts`: TypeScript parser over every component; a self-test shows it finds each kind. Before the fix it listed 7 texts in `App.tsx` and 1 in `ProgressIndicator.tsx` |
| Export of `รายงาน.pdf` is offered as `รายงาน_แก้ไข.pdf` | Pass | `command-feedback.test.ts` (unit), `command-feedback.spec.ts` (download name in the browser) |
| Toast with the reason when merge / export / split fails | Pass | `command-feedback.test.ts`: reason = the i18n text of the error code, never the engine's message |
| Outline warning with the file name, not the internal id | Pass | `export-warnings.test.ts`, e2e in `command-feedback.spec.ts` |
| Export with no page left tells the user | Pass | unit + e2e |
| Export / split dropped because another file was opened tells the user, without holding up the new file | Pass | `command-feedback.test.ts`, `stale-results.test.ts` |
| Error banner has a close button | Pass | `dialogs-and-keys.spec.ts` |
| Delete / Backspace only with the focus in the viewer or the sidebar | Pass | `dialogs-and-keys.spec.ts` |
| Split and Help dialogs: Escape, focus trap, focus return, same helper as the password dialog | Pass | `dialogs-and-keys.spec.ts`; `use-modal-dialog.ts` is used by all three; the password dialog's own tests (`open-flow.spec.ts`) pass unchanged |

### Files
- New: `src/app/errors/export-warnings.ts`, `src/app/viewer/use-modal-dialog.ts`, `tests/unit/command-feedback.test.ts`, `tests/unit/export-warnings.test.ts`, `tests/unit/no-hardcoded-text.test.ts`, `tests/e2e/command-feedback.spec.ts`, `tests/e2e/dialogs-and-keys.spec.ts`.
- Changed, in the PLAN list: `App.tsx`, `PdfViewer.tsx`, `SplitDialog.tsx`, `pdf.worker.ts`, `th.ts`, `en.ts`.
- Changed, outside the PLAN list: `use-viewer-commands.ts` (where merge / export / split run since H1a), `session-store.ts` (error toasts stay 8 s), `ToastContainer.tsx` (type `error`), `HelpDialog.tsx`, `PasswordDialog.tsx` (uses the shared helper), `ProgressIndicator.tsx`, `ViewerViewport.tsx` and `ThumbnailSidebar.tsx` (`tabIndex`), `src/shared/protocol.ts` (`ExportWarning` is `{ code, docId }`), `tests/helpers/synthetic-pdf.ts` (`outline` option).

### Existing tests changed
- `stale-results.test.ts`: the two cases "export / split finishing after a new file was opened" expected no toast in the new session; H4 asks for exactly one (the cancel message). They now expect that one toast and nothing else changed. The fixture warning has the new shape.
- `help-keys.spec.ts` "Delete while Help is open": clicks a page first, because Delete now needs the focus in the pages. Assertions unchanged.
- `h0-bugs.metrics.spec.ts`: the expected-failure marker of bug e is removed (the bug is fixed; the test body is unchanged). It was the last marker, so the `H0_UNMARKED` switch is removed.

### Behaviour changes a user can notice
- A merge with one bad file no longer stops at that file: the files after it are still added.
- Delete / Backspace with the focus on a toolbar button, or nowhere, no longer removes a page.
- The default export name is `<file>_แก้ไข.pdf` (English: `<file>_edited.pdf`); a document without a file name (demo) keeps `เอกสาร_ส่งออก.pdf` in Thai and gets `exported_document.pdf` in English.
- Thai texts no longer carry the English in brackets ("เปิดไฟล์ PDF (Open)" → "เปิดไฟล์ PDF"); the outline warning shows one language.

### Deviations
- The split dialog's validation messages come from `src/engine/split/range-parser.ts` as Thai + English pairs and are still shown in both languages. They are outside `src/app/**/*.tsx`; moving them to i18n changes the parser's result type and its tests. Left for H6.
- Thumbnails cannot be reached with Tab (the sidebar takes the focus on a click only). Keyboard access to thumbnails was not in H4.

### Bundle (production)
- `index` 329.67 kB (102.39 kB gzip), was 324.02 kB (101.05 kB gzip) after H3.
- `pdf.worker` 9.69 kB, was 9.93 kB.

### Not checked
- Screen readers (roles and names are set; nothing was listened to).
- The save dialog of `showSaveFilePicker` (the e2e removes it and checks the download name).
- Other browsers and real devices.

### Dependencies Added
- None (`typescript`, already a dev dependency, is imported by one unit test).

## Phase 1H / H3 + H4: review round 1 (`branch: phase-1h`)

Independent review of `ba31ff7..df5be75` (a separate agent; it read the code, ran the suites and tried mutations in a copy). No blocker. Its findings and what was done:

| # | Finding | Done |
|---|---|---|
| 1 | Closing the browser's save dialog showed "Export failed" (since `0ff2246`) | Fixed in `0c4f189`: `AbortError` gives no toast; unit test |
| 2 | A merged file that opens but whose page sizes cannot be read: toast with an empty name, the batch stopped, the document stayed open and counted | Fixed in `0c4f189`: refused by name, unregistered and closed, the next file merges; unit test |
| 3 | The placeholder picture tests were A4 portrait only (rule: also landscape and mixed) | Fixed in `b07dbca`: + A4 landscape 90 / 270 / 180 and a mixed file; 0 different pixels in each |
| 4 | No test could fail for the guard that keeps the primary document open | Fixed in `b07dbca`: new case; it fails with the guard taken out |
| 5 | The export warning lost its file name once H3 closed that document | Fixed in `0c4f189`: the name is taken when the export runs; unit test |
| 6 | Two merges at once could pass 400 MB together | Fixed in `0c4f189`: a file counts from the start of its merge; unit test, fails without the reservation |
| 7 | `TooLarge` could read "200.0 MB, maximum 200.0 MB" | Fixed in `0c4f189`: the file's size is rounded up |
| 8 | No test exactly at the ceilings | Added: exactly 400 MB allowed, 200 MB + 1 byte and 400 MB + 1 byte refused |
| 9 | "Delete while Help is open" passes without the dialog guard, because the focus is in the dialog anyway | Not changed. The guard stays in the code as a second line; `open-flow.spec.ts` has the same limit |
| 10 | LOG said "no other existing test changed" (two had additions); "948 thumbnails" not reproduced | LOG and ADR corrected |
| 11 | The text check does not see English strings given to a component's own props; the split download is always `split_document.zip` | Not changed: no such string exists today; the split names (parts and zip) come from the range parser and go with its move to i18n in H6 |
| 12 | Suspicion: placeholder branch with an unchanged rotation would use a wrong transform | The branch now needs a changed rotation (`b07dbca`) |
| 12 | Suspicion: a split in several parts fails if a merged document is closed in between | Not changed: the result is the "split failed" toast; closing needs an undo and an edit while the split runs |

Not re-measured by the reviewer (the builder's figures only): the worker heap rounds and the CPU 6× measurements.

After the fixes: `pnpm check` clean, unit 162 / 162, e2e 85 / 85. Bundle `index` 330.65 kB (102.67 kB gzip), `pdf.worker` 9.69 kB.

## Phase 1H / H5: PWA, offline and basic security (`branch: phase-1h`)

Commits:
| Commit | Content |
|---|---|
| `50509dc` | demo button and test PDF generator in the dev server only |
| `5af62ab` | `disableJS()` for every opened document |
| `44d5145` | PWA icons |
| `96a32a5` | the engine's WASM cached at first use; offline e2e |
| `53743f5` | Content-Security-Policy; no request to another origin |
| (this commit) | LOG, PLAN status |

### Criteria
| Criterion | Result | Evidence |
|---|---|---|
| e2e: first load → network cut → reload → open and export a PDF | Pass | `offline.spec.ts`: the test serves `dist` itself and stops its server (nothing answers for the page, the workers or the service worker); then reload, open a mixed-size file (A4 portrait, A4 landscape, A5), a tile is drawn, export downloads a PDF. A second case opens the first file before the service worker is ready |
| Production bundle has no code from `tests/` | Pass | `no-test-code-in-src.test.ts` (no file in `src` refers to `tests/`); `prod-bundle.spec.ts` (no generator chunk, no demo button, `?synthetic=3` opens nothing). The build lost the `synthetic-pdf` chunk (92.5 kB) and its worker |
| e2e: no request leaves the origin | Pass | `csp.spec.ts`: every request of a whole session (open, zoom, rotate, merge, help, split, export, service worker install) is same-origin; no CSP violation |
| Performance: the WASM (10.4 MB) is cached at first use, not at install | Pass | `offline.spec.ts`: no `.wasm` request until a file is opened; precache is 12 entries, 433 KiB, without the WASM |
| Icons `pwa-192.png`, `pwa-512.png` | Done | drawn by `scripts/build-icons.mjs` with MuPDF; two runs give identical files |
| `disableJS()` at every open | Pass | `worker-disable-js.test.ts`: once per open, before the password check; `enableJS` never |
| Content-Security-Policy in `public/_headers` | Done | `security-headers.test.ts`; `vite preview` sends the file's headers, so all 90 e2e tests run under the policy |

### Decisions
- **Where the WASM is cached.** The service worker answers `.wasm` CacheFirst from the cache `allpdf-wasm`. The PDF worker also puts the WASM it fetched into that cache once MuPDF has loaded (`src/workers/wasm-cache.ts`), because on a first visit the service worker usually does not control the page yet when the first file is opened: the fetch would bypass it and the app would not work offline after that visit. Without that fill the second offline case fails; without the service worker route both fail.
- **The second fetch.** Filling the cache fetches the WASM URL again (`cache.add`). With normal cache headers on hashed assets the browser answers it from its HTTP cache; where the host sends none, the first visit downloads the WASM twice. Not measured on a real host.
- **`import.meta.env.DEV`** gates the dev tools, as PLAN says. `vite build --mode metrics` is not DEV, so the metrics build has no demo tools either; no test needs them.
- **CSP.** `style-src` allows inline because React writes `style` attributes and two `<style>` elements exist (`index.html`, the spinner). Everything else is `'self'`; scripts may compile WebAssembly (`'wasm-unsafe-eval'`) but not eval. The dev server does not send the CSP (hot reload uses inline script).

### Files
- New: `src/dev/DevTools.tsx`, `src/workers/wasm-cache.ts`, `src/shared/cache-names.ts`, `src/shared/headers-file.ts`, `src/vite-env.d.ts`, `scripts/build-icons.mjs`, `public/pwa-192.png`, `public/pwa-512.png`, `tests/e2e/offline.spec.ts`, `tests/e2e/csp.spec.ts`, `tests/helpers/static-server.ts`, and unit tests `no-test-code-in-src`, `worker-disable-js`, `wasm-cache`, `security-headers`.
- Moved: `tests/helpers/synthetic-pdf.ts` → `src/dev/synthetic-pdf.ts` (the old path re-exports it), `src/workers/synthetic.worker.ts` → `src/dev/synthetic.worker.ts`.
- Changed: `vite.config.ts`, `public/_headers`, `src/app/App.tsx`, `src/workers/pdf.worker.ts`, the perf probes (import path; `viewer-scroll-probe.mjs` opens by file input).

### Existing tests changed
- Nine e2e specs opened `/?synthetic=N` on the production build (`app-shell-ux`, `dialogs-and-keys`, `export-save` ×2, `help-keys`, `merge-split`, `page-operations`, `thumbnails`, `viewer`). They now open the same file (same generator, 612 × 792 blank pages) through the file input with `openBlankPdf`. Their assertions are unchanged, except:
  - `export-save.spec.ts`: the opened file has a name now (`เอกสาร.pdf`), so the expected export name is `เอกสาร_แก้ไข.pdf` (H4 rule) instead of `เอกสาร_ส่งออก.pdf`. The NFC check is unchanged.
- `open-flow.spec.ts` (focus returns after the password dialog): starts from the Open button instead of the demo button.
- `viewer.spec.ts` at CPU 4× after the change: 5/5.

### Behaviour changes a user can notice
- No "100-page demo" button and no `?synthetic=N` on the deployed site.
- "Open PDF" in the header is a real button: reachable with Tab, opens the file chooser with Enter or Space.
- After one visit in which a PDF was opened, the site works without a network.

### Bundle (production)
- `index` 329.91 kB (102.38 kB gzip); `pdf.worker` 10.10 kB (was 9.69 kB); the `synthetic-pdf` chunk (92.5 kB) and `synthetic.worker` are gone.
- Precache: 12 entries, 433 KiB.

### Not checked
- A real host: that `_headers` is applied as written, and the cache headers it sends for `/assets/*`.
- Installing the PWA on a phone or desktop (the icons were looked at as files only), other browsers.
- Updating from one deployed version to the next while offline copies exist (old WASM files are removed by the cache fill; not tested across two real builds).
- A PDF that actually carries JavaScript: no such file is in the corpus. MuPDF does not run scripts unless asked; the test checks that the switch is set, not that a script is blocked.

### Dependencies Added
- None.

## Phase 1H / H6: Documents and leftover code (`branch: phase-1h`)

Commits:
| Commit | Content |
|---|---|
| `1c712d3` | CONTRACTS rewritten from the code, checked by a unit test |
| `33226a5` | Phase 0 spike workers and their types removed |
| `75a922f` | R7a wording, TASKS ticked, LOG links relative |
| `11ff3e6` | `.gitattributes` (LF everywhere), `.prettierignore` (documents) |
| `1caa72f` | the whole repository formatted with prettier, nothing else in the commit |
| `a575b78` | `prettier --check` in `pnpm check` and in CI |

### Criteria
| Criterion | Result | Evidence |
|---|---|---|
| `prettier --check .` passes and CI runs it | Pass | `pnpm format:check`: "All matched files use Prettier code style!"; step "Check Formatting (prettier)" in `ci.yml`; first in `pnpm check` |
| No field name in CONTRACTS that is not in `protocol.ts` | Pass | `tests/unit/contracts.test.ts`: every listed type exists with exactly the listed fields, all 7 actions are covered, error codes and the public members of `PdfDocument` match. It failed 4 / 4 on the old documents |
| `pnpm check` passes | Pass | format, lint, typecheck, unit 192 / 192 |
| R7a | Done | `docs/BRIEF.md` has the approved wording; `docs/ARCHITECTURE.md` says the same; `README.md` not changed (PLAN: only when R7c is live) |
| `docs/TASKS.md` ticked | Done | Phase 0, Phase 1 and the 1H items |
| LOG links to `D:/_Projects/ALLPDF` | Done | 10 links made relative |
| Spike files | Removed | `mupdf.worker.ts`, `roundtrip.worker.ts`, `shared/types.ts`: nothing imported them |

### Decisions and deviations
- **Documents are not formatted by prettier** (`*.md` in `.prettierignore`). Prettier pads every table to its widest cell; `PLAN.md` and `docs/LOG.md` have wide tables with Thai text and would become unreadable in a diff. `prettier --check .` passes with that exception, which is a narrower reading of "the whole repo" than PLAN's wording.
- **`.gitattributes`: `* text=auto eol=lf`.** The repository already held LF only; on Windows the working copy had CRLF in 43 files, which `prettier --check` reports as wrong. With LF in every working copy the check gives the same answer locally and in CI.
- **Format commit**: 90 files, made by `prettier --write .` run until nothing changed (four files needed a second pass). `pnpm check` and all 90 e2e tests pass on the formatted tree.
- **Not done, was noted for H6 in the H4 log**: the split dialog's validation messages stay as Thai + English pairs in `range-parser.ts`. `merge-split.spec.ts` (Phase 1) asserts that both languages are shown, so the bilingual message is the specified behaviour there, not a leftover.

### Dependencies Added
- None.

## Phase 1H / H7: Thai test corpus (`branch: phase-1h`)

Commit `73772db`.

### Criteria
| Criterion | Result | Evidence |
|---|---|---|
| Running the script again gives the same files | Pass | `tests/unit/corpus.test.ts`: a fresh build equals the committed files (13 since the exit gate) byte for byte and the committed manifest; a second build in the same process gives the same hashes. Also run twice from the command line and compared |
| Every file has an entry in MANIFEST | Pass | same test: the PDFs in the folder and the manifest's list are the same set; each entry has a source, a license and the answer text |

### The files (`test-corpus/public`, 741 kB together)
| File | For |
|---|---|
| `thai-embedded-subset.pdf` | Thai font embedded as a subset, correct ToUnicode; A4 portrait + landscape |
| `thai_embedded_sample.pdf` | the file of `export-roundtrip.test.ts` (Thai title, Letter portrait, Letter landscape with `/Rotate 90`) |
| `thai-not-embedded.pdf` | font named, not embedded |
| `thai-tounicode-missing.pdf` | no ToUnicode map |
| `thai-tounicode-wrong.pdf` | a well-formed ToUnicode map that is wrong |
| `thai-pua-glyphs.pdf` | extraction gives Private Use Area code points (U+F700–F71A) |
| `thai-scanned.pdf` | a picture of the text page (150 dpi, grey), no text: known answer for OCR |
| `thai-form.pdf` | two text fields and a check box |
| `thai-annotations.pdf` | a highlight and a note with Thai contents |
| `thai-password.pdf` | protected (password in the manifest) |
| `mixed-sizes.pdf` | seven sizes and rotations |
| `pages-2000.pdf` | 2,000 pages, portrait and landscape in turn (573 kB) |

### Found and fixed
- **`thai_embedded_sample.pdf` embedded Tahoma.** The file committed in Phase 1 (`db0dfab`, 952 kB) carried the whole Tahoma font, which is not a free font; the corpus rule and the folder's README forbid that. The script makes the file again with Sarabun and the properties the round-trip test checks; that test passes unchanged. **The old file is still in the git history** (history is not rewritten here; removing it from history is a decision for the owner).

### Limits
- **No shaping.** Text is placed glyph by glyph from the font's character map. Marks over tall consonants are not moved as a shaper would move them. The extracted text is right; the picture is what an unshaped layout gives.
- **PUA file**: the PUA code points are in the ToUnicode map only; the glyphs drawn are the normal ones. An old font would also draw the shifted glyph variants.
- **Scanned file**: a clean rendering, not a real scan (no skew, noise or paper).
- **Protected file**: RC4 128 bit, chosen because it has no random part. MuPDF writes a random second document identifier on every save; the script overwrites it in the saved bytes with a fixed value of the same length.
- **Not embedded file**: see review round 1 below; it is a simple TrueType font with TIS-620 codes since `e5bda20`. What is drawn depends on the viewer's own Thai font.
- No file with a font subset whose ToUnicode is damaged at the stream level (truncated, bad syntax); "wrong" here means well-formed and false.

### Dependencies Added
- No package. Asset: `test-corpus/fonts/Sarabun-Regular.ttf` (90 kB, SIL Open Font License 1.1, from `github.com/google/fonts`, `ofl/sarabun`), with `OFL.txt`. Used by the corpus script only; not shipped in the app.

## H5 + H6 + H7: review round 1 (`branch: phase-1h`)

Independent reviewer (a separate agent, read only) on `f15bd60..a6e0e63`. It ran `pnpm check`, `pnpm build`, all e2e (90 / 90) and the corpus script; it opened all 12 corpus files with MuPDF and pdf.js, and reproduced the format commit `1caa72f` from its parent with prettier alone. **No blocker.**

### Should-fix: fixed
| Finding | Fix | Commit |
|---|---|---|
| The PUA table had YO YING and THO THAN the wrong way round (U+0E0D gave U+F700). A normaliser tuned to the corpus would have swapped the two letters in real documents. The test built its reverse map from the same table, so it could not see it | Now U+0E0D -> U+F70F, U+0E10 -> U+F700 (Windows Thai fonts, HarfBuzz `hb-ot-shaper-thai.cc`). Table written with escapes. The test has its own table of the 16 pairs | `e5bda20` |
| `thai-not-embedded.pdf` was an Identity-H font without a font program: no substitute font can draw it, and real files are not like that | A simple TrueType font, TIS-620 codes, `/Encoding` with `/Differences` naming each Thai glyph, widths, descriptor, ToUnicode. 4 kB | `e5bda20` |
| The license fields declared CC0, which only the owner can decide; the scanned file said "no third-party content" though it shows glyphs of Sarabun | The files are "covered by the repository's license"; the scanned file names Sarabun (OFL). A test refuses "CC0" and "public domain" | `e5bda20` |
| `keepWasmCached` deleted every other entry of the `allpdf-wasm` cache; a second WebAssembly module (Phase 1.5) would have lost its offline copy at every start of the PDF worker | Only earlier versions of the same file (same name without the content hash) are removed. Test first | `f0fdfe2` |
| `worker-protocol.contract.md` said `closed` is false for an id that was not open; the worker always answers true | Sentence corrected | `0eb4ed9` |

### Nits: fixed
- The demo button's label was still in `th.ts` / `en.ts` and shipped: now a literal in `src/dev/DevTools.tsx`; `prod-bundle.spec.ts` looks for it (failed before) (`3f114e9`).
- The manifest lists ZapfDingbats for the form. The font check scans every object of every file, not the fonts of the first three pages, and compares the manifest's font list with the file.
- pdf.js opens all 12 files in `corpus.test.ts` and must read the same first-page text as MuPDF (for the file without ToUnicode: must not read the text).
- `engines.node` is 22.18 (the corpus script runs as TypeScript). `REVIEW.md` removed from `.prettierignore`.

### Not fixed, recorded
- **Offline after an update that changes the WASM.** The WASM file name carries a content hash, so a wrong binary is never served. But when a new version with a new MuPDF is deployed and the user visits online *without opening a PDF* and then goes offline, the new code asks for a WASM that was never fetched: opening a PDF fails until the next online use. Fetching 10.4 MB at every update for users who may not open a file was the trade-off chosen in H5; it stands. To revisit when the engine version changes for the first time.
- **`contracts.test.ts` checks names, not meaning.** It covers type names, field names and optionality, the action list, error codes and the members of `PdfDocument`. Prose, field types, method signatures and defaults can drift without the test failing (the DOC_CLOSE sentence above was such a case). Types not reachable from `WorkerActionMap` are not required to be listed.
- `csp.spec.ts` listens for `securitypolicyviolation` on the document only; a violation inside a worker would show as a broken feature or a console message. Whether Playwright's request listener sees the service worker's own fetches was not confirmed.
- `offline.spec.ts` proves a reload in the same browser context with the server stopped; not a browser restart, not an update between two builds. The reviewer did not re-run its two mutation checks.
- `.gitattributes` does not rewrite an existing working copy: a Windows clone made before `11ff3e6` needs a fresh checkout of its `.ts` files to pass `prettier --check`.
- The corpus bytes depend on the MuPDF version in `pnpm-lock.yaml`. After a MuPDF update `corpus.test.ts` fails until `pnpm corpus` is run and the result committed; that is intended.
- Manifest icons have no `purpose`; `sw.js` lists the two icons twice (12 precache entries, 10 files).
- Reviewer's suspicions, not verified: Resource Timing may not yet hold the `.wasm` entry when the worker reads it (then no offline copy is made in that session); a tab left open across a deploy asks for old hashed chunks; a change to `_headers` alone reaches a cached `index.html` only when `index.html` changes.
- Not checkable here: a real static host's `_headers` handling, PWA install, other browsers, a PDF that carries JavaScript.

### Decisions for the owner
1. **License of the corpus files.** They are now stated as covered by the repository's license. A wider grant (e.g. CC0) is the owner's to make.
2. **The Tahoma file in history.** `thai_embedded_sample.pdf` of `db0dfab` is reachable from `origin/phase-1` and `origin/phase-1h`. Removing it needs a history rewrite and a force push, which the working rules forbid.

### Results after the fixes
`pnpm check`: prettier, lint, typecheck, unit 194 / 194. e2e 90 / 90. `node scripts/build-corpus.ts` leaves the tree unchanged.

## Phase 1H: exit gate (`branch: phase-1h`)

PLAN: "the shared performance targets pass with a corpus that has content, no bug left from the check list, offline works".

### Performance targets on corpus files
`tests/e2e/exit-gate.metrics.spec.ts` (metrics build, Chromium, this machine, no CPU throttling). The corpus got `thai-100-pages.pdf` for this (100 A4 pages of Thai text, embedded subset font, portrait and landscape in turn): it had no file with both content and many pages.

| Target | `thai-100-pages.pdf` | `pages-2000.pdf` | `mixed-sizes.pdf` |
|---|---|---|---|
| First page within 2 s | 126 ms | 123 ms | 130 ms |
| No long task over 50 ms while scrolling and zooming (to 400 %) | none | none | none |
| Renders per visible tile at most 1.1 (open / scroll / zoom to 250 %) | 1.0 / 1.0 / 1.0 | 1.0 / 1.0 / 1.0 | 1.0 / 1.0 / 1.0 |
| Canvas backing store at most 256 MB (250 % / 400 %) | 18 / 31 MB | 18 / 31 MB | 28 / 47 MB |

Other targets, where they are checked:
| Target | Evidence |
|---|---|
| Tile cache at most 128 MB | a fixed ceiling in `tile-cache.ts` (`TILE_CACHE_BYTES`), unit tested |
| 200 MB per file / 400 MB in all, with a polite message | H3: `limits.ts`, unit tests and `command-feedback` tests |
| Initial JS at most 250 kB gzip (without WASM) | build output: `index` 102.35 kB gzip, `pdf.worker` about 4 kB |
| No request to another origin | `csp.spec.ts` and the CSP `connect-src 'self'` |

### Bugs from the check list
The H0 list has no `test.fail` marker left (`h0-bugs.metrics.spec.ts`, since H4). Review findings of H0 to H7 are fixed or recorded with a reason in the review sections above.

### Offline
`offline.spec.ts`: a reload with the server stopped opens a PDF, also when the first visit never had the service worker in control.

### Limits of this measurement
- One machine, one browser (Chromium), no CPU throttling here. At CPU 4x `viewer.spec.ts` passes 5 / 5; at 6x the first scroll jump has tasks of 51 to 57 ms (H3 log).
- The corpus pages are text on white paper. No file with large pictures or heavy vector drawings is in the corpus, so render time per tile is far below what a scanned book gives. `thai-scanned.pdf` is one page.
- The first-page time is from the file input's change event to "no tile of page 1 missing", not to the browser's paint.

**Result: Phase 1H exit gate passed.** Open for the owner: the two decisions in "H5 + H6 + H7: review round 1".
