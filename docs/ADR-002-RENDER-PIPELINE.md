# ADR-002: Render pipeline (Phase 1H / H2)

Status: part 1 (H2a, main thread) accepted; part 2 (H2b, worker, rotation and canvas size) written with H2b, waiting for review.

## Context

H0 found that a tile on the page is rendered many times (bug c: 8 renders per tile when a
100-page file opens, 4 per tile while scrolling or zooming) and that a long task of
85–140 ms appears when a file opens. Until H2a, both causes were only inferred from
reading the code. H2a measured them before changing anything.

## Part 1 — measured causes (H2a, step ก)

### How it was measured

- Code: `phase-1h` at commit `8ba64e7` (render path as on `3010059`, plus counters that
  exist only in the metrics build).
- Counters in `PageView.tsx` (metrics build only, `window.__ALLPDF_DEBUG__.renders()`):
  - `tile.effect:<deps>`: each run of the tile effect, with the dependencies that changed
    since the previous run
  - `tile.request:<kind>`: each request to the worker, by kind:
    - `inFlight`: the same tile was still being rendered for an earlier run
    - `afterDiscard`: an earlier result was thrown away
    - `afterEvict`: the tile was cached and then evicted
    - `first`: the tile was never requested before
  - `tile.result:<what>`: what happened to each finished tile
- Probe: `tests/perf/h2a-probe.mjs`, run against an unminified metrics build (`vite build
  --mode metrics --minify false`, served on port 4175). It does the same open / scroll /
  zoom steps as `perf-baseline.spec.ts`. With `--trace` it records a Chrome trace
  (`toplevel`, `devtools.timeline`, `v8.execute`, CPU profiler) and breaks each long
  main-thread task down by trace event and JavaScript function.
- Setup: one machine (Windows 11, headless Chromium from Playwright), runs one at a time,
  2026-12-05.

### Cause of bug c (duplicate tile renders): measured

The tile effect in `PageView.tsx` re-ran while its tiles were still being rendered. Each
re-run:

1. marked the earlier run's requests as stale (`isSubscribed = false`), so their results
   were closed and not cached;
2. asked the worker again for every tile that was not in the cache yet, which included
   all tiles still in flight.

The effect re-ran on every finished tile:

1. A finished tile called `onTileRendered`.
2. `onTileRendered` set React state in `ViewerViewport`, which re-rendered the viewport.
3. The re-render created a new `onTileRendered` arrow, which is a dependency of the
   effect.

| Opening a 100-page file, DPR 1, 6 runs | Value |
|---|---|
| Unique tiles | 24 |
| Requests to the worker | 177–195 |
| … of these for a tile still in flight (`inFlight`) | 153–171 (all duplicates; `afterDiscard` and `afterEvict` were 0) |
| Results thrown away by the effect cleanup | 159–177 |
| Tile effect runs where `onTileRendered` was the only changed dependency | 36–38 of 38–40 |
| Renders per tile / most renders of one tile | 7.38–8.13 / 18–19 |

The same mechanism dominates scroll and zoom:

| Phase | Duplicate requests that were `inFlight` | Renders per tile | Most renders of one tile |
|---|---|---|---|
| Scroll, 500 pages (3 runs) | 1,589–1,792 of 2,174–2,377 (73–75 %) | 3.72–4.06 | 21 |
| Zoom to 400 %, 500 pages (3 runs) | 1,746–1,843 of 2,422–2,519 (72–73 %) | 3.58–3.73 | 31–39 |
| Open, 100 pages, DPR 2 (3 runs) | — | 19.26–22.76 | 49–55 |
| Zoom to 400 %, 100 pages, DPR 2 (3 runs) | 5,844–7,435 of 8,417–10,008 (69–74 %) | 3.27–3.89 | 57–87 |

During zoom the effect also re-ran for `canvasW + canvasH + scale + generation`. That is
correct (the canvas changes); the duplicates came from the in-flight re-requests on top.
Each re-run also filled the whole canvas white before it drew the cached tiles again
(`tile.draw:cached` 187 times for 24 tiles at open). This is visible as flicker.

**Fast and slow open groups (H0: 1.8 and 8.0 renders per tile): not reproduced, cause
unknown.** In 9 runs today (6 with the browser-style file hand-over, 3 with
`setInputFiles`), open renders per tile were 6.17–8.13, a single group. The removed
mechanism above explains the high group; I did not find what produced the 1.8 group.

### Cause of the open long task: measured — it is the test harness, not the app

The long task reported since H0 as "the open long task" (`longTasksAtFileInput` in
`perf-baseline.spec.ts`: 89/129 ms in H0, 85–124 ms after H1b) is the task that contains
the file `<input>` change event. Playwright's `setInputFiles` builds the `File` inside the
page from the bytes it was sent, in that same task.

Chrome trace of opening the 500-page file with `setInputFiles`, 3 runs:

| Part of the long task | Time |
|---|---|
| Whole task | 137–140 ms |
| CDP message that carries the file (`Receive mojo message`, self time) | ~129 ms |
| JavaScript: Playwright's injected `setInputFiles` (inclusive) | 97–101 ms |
| Unattributed native time (`(program)`) | ~30 ms |
| App code (React change handler, `handleFileChange`, opener start) | 1.3–2.0 ms |

When the page gets a `File` the way a browser does after the user picks one — the
`File` is built before the measurement, then set on the input and the change event
fires — the app's open has no long task:

| Opening, browser-style hand-over | Long tasks > 50 ms after the change | Long animation frames > 50 ms | Longest main-thread task (trace) |
|---|---|---|---|
| 500 pages, traced, 3 runs | 0 | 0 | 35–43 ms (a 34 ms `Layout` after the viewer mounts) |
| 500 pages, untraced, 3 runs | 0 | 0 | — |
| 100 pages, untraced, 6 runs | 0 | 0 | — |

In the traced runs the change task took 25–26 ms. 23–24 ms of that is
`V8.InvokeApiInterruptCallbacks`, probably the CPU profiler starting; I did not verify
this.

What follows:

- The open long-task criterion is measured by an e2e that hands the file over the browser
  way: `h0-bugs.metrics.spec.ts`, test g.
- `perf-baseline.spec.ts` keeps `longTasksAtFileInput` for comparison with H0, labelled as
  harness cost.
- The main-thread part of the open has nothing over 50 ms to fix in H2a. The 34 ms
  layout after mount is the largest piece left.

## Decision (part 1, H2a)

1. **Tile scheduler per session** (`src/app/viewer/tile-scheduler.ts`):
   - One request per tile key; asking again joins the request that is queued or in flight.
   - A finished tile goes into the tile cache first, then to the listeners, which draw it.
   - At most 4 requests at the worker at a time; the rest wait on the main thread.
     The worker renders one tile at a time, so 4 keeps it busy and lets a tile that left
     the screen be cancelled before it is sent.
   - A cancelled queued tile is removed, so no memory is kept for off-screen tiles.
   - On session end, queued tiles are dropped and late results are closed.
2. **Tile key** = session, document, page, rotation, zoom, device pixel ratio, column,
   row. A result for another session or zoom has another key, so it is never drawn on the
   current page.
3. **PageView** keeps the canvas between effect runs:
   - It fills white only when the canvas is new or resized (zoom, DPR).
   - On a rotation the old pixels stay until the tiles for the new key cover them.
   - It draws a tile once.
   - It keeps one ticket per wanted tile and cancels the tickets of tiles that leave the
     viewport window.
   - Re-renders no longer request anything.
4. **Scroll**: a passive native listener stores the position in a `requestAnimationFrame`
   callback, with no allocation per event. The current page and the visible page range
   are found by binary search.

5. **Tile counter**: `TileCounter` reads `tileRenderCount` from the store (H1a kept a
   batched React-state copy). Measured with `h2a-probe.mjs`, 3 alternating runs per way,
   100 pages at DPR 2 and 500 pages at DPR 1, open + scroll + zoom. Both ways gave the
   same results:
   - renders per tile 1.00
   - queue drain: scroll 623–640 ms, zoom 792–993 ms
   - no long tasks
   - the same viewport and toolbar render counts

   So the copy was removed.

## Part 1 — results (before / after H2a)

How the numbers were taken:
- Date and runs: 2026-12-05, same machine, `pnpm test:perf` run alone, 3 runs per side.
- Before: commit `8b17a60`, the render path as on `3010059`. It was exported with
  `git archive`, built with `node …/vite.js build --mode metrics` in a temp folder,
  served on port 4174, and measured with this commit's `perf-baseline.spec.ts`.
- After: `775702d`.
- Values are min–max over the 3 runs.
- "Queue drain" is `waitForWorkerIdle`: the time from the end of the input until the
  queue has been empty for 600 ms, so it includes those 600 ms.

| Metric | Before | After |
|---|---|---|
| **100 pages, DPR 1** | | |
| Renders per tile: open / scroll / zoom to 400 % | 7.38–8.13 / 3.93–3.97 / 3.34–3.84 | 1.00 / 1.00 / 1.00 |
| Most renders of one tile: open / scroll / zoom | 18–19 / 19–20 / 31–38 | 1 / 1 / 1 |
| First page fully drawn | 298–323 ms | 139–148 ms |
| Queue drain after scroll / after zoom | 829–844 / 1,742–1,947 ms | 657–674 / 826–857 ms |
| Queue peak: open / scroll / zoom | 50–53 / 92–104 / 134–153 | 8–12 / 4 / 4 |
| **500 pages, DPR 1** | | |
| Renders per tile: open / scroll / zoom | 6.71–8.13 / 3.79–3.91 / 3.14–3.50 | 1.00 / 1.00 / 1.00 |
| Most renders of one tile: open / scroll / zoom | 17–19 / 20–21 / 30–36 | 1 / 1 / 1 |
| First page fully drawn | 299–319 ms | 144–147 ms |
| Queue drain after scroll / after zoom | 860–999 / 1,327–1,633 ms | 656–658 / 639–809 ms |
| **100 pages, DPR 2** | | |
| Renders per tile: open / scroll / zoom | 19.19–22.01 / 1.77–1.89 / 2.50–2.87 | 1.00 / 1.00 / 1.00 |
| Most renders of one tile: open / scroll / zoom | 51–53 / 43–45 / 44–58 | 1 / 1 / 1 |
| First page fully drawn | 1,098–1,335 ms | 168–190 ms |
| Queue drain after scroll / after zoom | 1,986–2,470 / 5,749–6,827 ms | 692–693 / 691–694 ms |
| **Long tasks > 50 ms** | | |
| Open, file handed over like a browser (`open-app-*`), 100 / 500 pages | 0 / 0 | 0 / 0 |
| Open, Playwright `setInputFiles` task (harness, see part 1), 100 / 500 pages | 88–95 / 128–131 ms | 86–96 / 130–131 ms |
| Scroll / zoom (all three set-ups) | 0 / 0 | 0 / 0 |
| **Memory** | | |
| Canvas backing store at 400 %: DPR 1 / DPR 2 (one page canvas) | 31.0 / 124.1 MB | 31.0 / 124.1 MB (unchanged; limit is H2b) |
| Tile cache entries after zoom to 400 % (100 / 500 pages) | 219–246 / 202–250 | 546 / 546 (128 MB cap unchanged) |
| JS heap after zoom (100 / 500 pages) | 12.7–13.4 / 15.2–16.1 MB | 12.7–15.2 / 16.1–19.3 MB |

Notes on the table:
- **Tile cache after zoom.** More tiles are kept because a tile that was rendered is
  now always cached. Before, most results were closed as stale. The cache keeps its
  128 MB limit.
- **JS heap.** The ranges overlap. They are one sample each, taken after the zoom.
- **Open renders per tile in 6 solo runs** (`h2a-probe.mjs --pages 100 --runs 6
  --deliver input`):
  - Before: 6.08–8.13.
  - After: 1.00 in all 6 runs (18 tiles rendered, 6 cancelled before they were sent).
  - Neither side split into two groups.
  - The 6 cancelled tiles were wanted only by the first layout, which used the default
    viewport height before the real one was measured. The old code rendered them too.
- **Bundle (production `index`).**
  - Before (`8b17a60`): 311.09 kB, gzip 96.49 kB.
  - After: see LOG "Phase 1H / H2a".

## What part 2 (H2b, worker) still has to do

Measured after H2a:
- **Rotated page at 400 % has white areas (bug d).** Test d still fails as expected.
  Tile culling still uses unrotated coordinates.
  - Rotation is now part of the tile key, so rotating a page renders its visible tiles
    once again at the new key.
  - The canvas keeps its pixels until those tiles arrive (no white flash).
  - H2b moves the rotation into the worker's matrix.
- **Canvas size.** One page canvas is 124.1 MB at 400 % and DPR 2. The ≤ 256 MB backing
  store criterion and the canvas limit belong to H2b.
- **Worker queue.**
  - The worker still renders requests in arrival order.
  - H2a limits it to 4 tiles at a time and cancels the rest before sending.
  - A priority queue and dropping old generations inside the worker belong to H2b, as do
    `destroy()` of `Pixmap`/`Page` and `DOC_PAGE_SIZES` (open still sends one page-size
    request per page: 500 for 500 pages).
- **Open long task.** Nothing over 50 ms is left on the main thread. The largest
  measured piece is a 34 ms layout after the viewer mounts. The 130 ms task in the
  `setInputFiles` numbers is the harness.

## Part 2 — worker pipeline, rotation and canvas size (H2b)

### Decisions

1. **Worker request queue** (`src/workers/request-queue.ts`, dispatcher in `pdf.worker.ts`).
   - Classes, most urgent first: open/close/export (`document`), on-screen tile
     (`visibleTile`), page sizes, tile in the margin around the screen (`edgeTile`),
     thumbnail. The main thread marks each tile `visible` or `edge` when it is sent.
   - Arrival order inside a class. Aging: each request that is served ahead of a waiting
     one adds to its age; after `DEFAULT_AGING_STEP` (8) such passes it moves up one class.
     So a thumbnail waits at most a bounded number of tiles, never forever (unit test).
   - Generations: the main thread raises the generation on every zoom and page-model
     change. A queued tile of an older generation of the same document is dropped before
     it is rendered. Every dropped request is answered (`StaleRequestError`: code
     `InternalError`, `stale: true`), so no promise and none of the scheduler's 4 slots
     is lost. A stale answer of a tile that is still wanted is sent again (at most 3 times,
     not counted as a failure).
   - `DOC_CLOSE` drops the document's queued work when it arrives and again after the
     close ran. The dispatcher yields between requests (MessageChannel), so a request that
     arrives during a long one is sorted in before the next one starts.
   - `DEBUG_METRICS` (metrics build only) is answered at once and not counted.
2. **`destroy()`.** Every MuPDF `Page`, `Pixmap` and `DrawDevice` a request creates, the
   export's pages, the destination document and its saved buffer are destroyed in
   `finally` blocks, exactly once, also when drawing throws. Pixels are copied out of the
   WebAssembly heap before the pixmap is destroyed. Objects that belong to the open
   document are not touched (unit tests spy on the prototypes and count the calls).
3. **`DOC_PAGE_SIZES`.** One request returns the sizes of all pages (the file's `/Rotate`
   applied). The worker measures in slices of 8 ms and puts the rest back in the queue, so
   a 2000-page file does not hold up the first tiles. Merged files take the same path.
   `DOC_PAGE_SIZE` stayed for single pages until H2b.1, which removed it (no caller).
4. **Rotation in the worker.** The tile request carries the page rotation (0/90/180/270).
   The worker turns the page with an exact quarter-turn matrix before the scale and the
   tile offset (`displayMatrix`), so tile coordinates are those of the page as displayed.
   The main thread has no CSS rotation any more; tile grid, culling and the tile key are
   in displayed coordinates. The key also holds the page size in device px. Export,
   split and thumbnails do not use this path (rotation there is unchanged).
5. **Canvas covers the viewport window only.** A page canvas covers the rows of tiles of
   the page inside the viewport window (the screen plus one screen above and below) plus
   2 rows above and below, not the whole page. It sits at its row inside the page. When
   the window leaves the covered rows, the canvas moves in the layout effect, before
   paint: rows both covers share are copied (inside the same canvas when the size is the
   same, else into a new canvas that replaces the old one, whose backing store is freed at
   once). Tiles are drawn at their place minus the canvas top at the time they arrive.
   Columns are not culled: the viewer has no horizontal window yet.
6. **Rotation placeholder.** On a rotation, the old (partial) canvas is drawn turned at
   its place on the new canvas until the new tiles arrive. The old element is still there
   when the new one is filled, so no extra copy is needed.

### How the turned image is compared (pixel test, `rotation.metrics.spec.ts`)

- Same zoom (400 %), DPR 1, viewport 4000 x 3600 so that the whole page is in the window
  and every tile is drawn.
- The pixels of the page at 0° are read from its canvas(es), placed as on screen. They are
  turned in the page by exact quarter turns (`setTransform` with 0/±1, no smoothing) and
  compared with the pixels of the page turned 90, 180 and 270° in the app.
- Documents: portrait 612 x 792, landscape 842 x 595, and a page with `/Rotate 90` in the
  file.
- MuPDF rasterizes the turned page itself, so anti-aliased edges of glyphs and lines can
  differ by a pixel. Criterion per turn: no white pixel at 0° or turned; mean of the
  largest channel difference ≤ 1 (of 255); share of pixels off by more than 64 ≤ 0.2 %.
- Measured: mean 0.02–0.22, share off by > 64 at most 0.052 % (about 4,200 of 8 million
  pixels, edge pixels), largest single difference 234–235. A page drawn in the wrong
  place or the wrong way round gives a mean of tens and a share of several percent, so
  the limits keep about 4x room and still catch a real error.

### Results (before / after H2b)

How the numbers were taken:
- Date: 2026-12-05, one machine (Windows 11, headless Chromium from Playwright), each run
  alone, 3 runs per side. Values are min–max.
- Before: `a8822ea` (H2a), built with `node …/vite.js build --mode metrics` in a temp
  folder. After: `e3e98f2`, metrics build. Both measured with `tests/perf/h2b-probe.mjs`
  (file handed to the input like a browser does; messages counted by wrapping `Worker`;
  worker heap through the DevTools protocol, WebAssembly memory = MuPDF's heap).
- "Idle" is the time from the file change until no worker request is outstanding.

| Metric | Before (`a8822ea`) | After |
|---|---|---|
| **Open** | | |
| Messages main → worker until idle, 100 / 500 / 2000 pages | 126 / 526 / 2,026 | 27 / 27 / 27 |
| Page-size requests, 500 pages | 500 (`DOC_PAGE_SIZE`) | 1 (`DOC_PAGE_SIZES`) |
| First page complete, 100 / 500 / 2000 pages | 109–126 / 107–115 / 119–125 ms | 104–119 / 115–125 / 112–142 ms |
| Worker idle after open, 100 / 500 / 2000 pages | 140–144 / 163–172 / 243–248 ms | 128–136 / 133–138 / 140–166 ms |
| 500 pages at CPU 6x: first page complete / idle | 580–614 / 750–797 ms | 477–573 / 503–592 ms |
| 500 pages at CPU 6x: long tasks (Long Tasks API) | 54, 57, 58 ms (one per run) | 50, none, 59 ms |
| Long tasks at normal CPU, 100 / 500 / 2000 pages | 0 | 0 |
| **Scroll** page 1 → 500 in 30 frames | | |
| Queue drain after the last scroll | 24–26 ms | 22–24 ms |
| Renders per tile / white samples on the last page | 1.00 / 0 | 1.00 / 0 |
| **Worker heap**, 500 pages, ≥ 500 tiles rendered (507) | | |
| MuPDF (WebAssembly) heap: before → after → after GC | 22.0 → 54.9 → 54.9 MB | 22.0 → 22.0 → 22.0 MB |
| Worker JS heap: before → after → after GC | 1.57 → 1.29 → 1.10 MB | 1.38–1.41 → 1.54 → 1.16 MB |
| **Canvas backing store at 400 %** (page canvases) | | |
| DPR 1: top of page 1 / page border (2 pages on screen) | 29.6 / 59.2 MB | 16.7 / 29.6 MB |
| DPR 2: top of page 1 / page border | 118.3 / 236.7 MB | 57.4 / 89.6 MB |
| **Rotated page at 400 %** (test d) | 144 of 144 samples white | 0 white; image matches (above) |

Notes:
- **First page complete** did not get slower for 2000 pages: the sizes come in 8 ms
  slices between tiles. The ranges of before and after overlap at 100–2000 pages.
- **Long task at CPU 6x** (Reviewer saw 56 ms). Traced with `h2a-probe.mjs --throttle 6
  --trace` on an unminified metrics build, 3 runs: the 50–62 ms task is React's first
  render of the viewer after the open (`performWorkUntilDeadline`: component render about
  35–40 ms, layout effects 12–16 ms, of which `PageView`'s canvas setup 10–14 ms). It is
  main-thread work from the viewer mount (H2a part), not the worker; at normal CPU it is
  about 8–10 ms (estimated as 50–62 ms / 6, not measured). It shows up in some runs only, before and after (Long Tasks API before
  54–58 ms in 3 of 3 runs, after in 2 of 3; without tracing in `h2a-probe` before 0 of 3,
  after 1 of 3, 53 ms).
- **Long animation frame at CPU 6x.** The same traces show a frame of 264–309 ms whose
  217–253 ms are browser style and layout after the viewer mounts (before H2b: 276–291 ms,
  230–246 ms). It is the 34 ms layout found in part 1 at normal CPU. The Long Tasks API
  does not report it. Not changed by H2b; not part of the H2b criteria.
- **Canvas.** The window is three screens high, so at the top of page 1 the cover is
  smaller than the page by the rows below the window. At a page border the two canvases
  together cover about the window (89.6 MB at DPR 2, limit 256 MB).
- **Unrotated images** (`tests/perf/h2b-pixels.mjs`, 14 scenarios, before build captured
  twice: identical both times): 12 identical pixel for pixel (zoom 100/250/400 %, top,
  middle, page border, DPR 1 and 2, landscape and `/Rotate 90` at 400 %). The 2 others
  (landscape and `/Rotate 90` documents at 100 %, top) differ because the before build
  draws them wrong: one tile stretched and a white band. Likely cause (from the code, not
  traced): tiles rendered while the page still had the default size were reused after
  the real size arrived, because the key had no page size. After H2b the key has the page
  size and the page is drawn right.
- **Bundle (production).** `index` 314.21 → 317.98 kB (97.61 → 98.99 kB gzip);
  `pdf.worker` 6.12 → 10.07 kB. No metrics markers in the production or staging build.

## Part 3 — review follow-ups (H2b.1)

### Decisions
1. **Viewer mount without long tasks (CI failure at `3c48a05`).** Two causes, both traced
   at CPU 4× (`tests/perf/viewer-scroll-probe.mjs --trace`, shared `trace-analysis.mjs`):
   - Layout font fallback when the viewer mounts: `FontCache::FallbackFontForCharacter`
     for emoji and symbols in the toolbar and the system font stack without Thai fonts.
     Fix: one font stack in `index.html` (Thai system fonts named) and stroke SVG icons
     (`src/app/viewer/icons.tsx`) instead of emoji. Traced layout 126 → 38 ms at 4×.
   - The synthetic test PDF (`?synthetic=`) was built on the main thread (65–80 ms at 4×).
     It is now built in a module worker (`src/workers/synthetic.worker.ts`).
2. **No tile request before the page size is known (S1).** `PageLayout.sizeKnown`;
   `PageView` waits for it. If the size request fails, every page of the document gets the
   default size (612×792) so the pages still draw.
3. **Page canvas as row strips (S4).** Each page has canvases of 2 tile rows (512 device
   px) for the window rows ± 2; strips that leave the range are freed, new ones are drawn
   from the tile cache. No pixel is copied between canvases. A rotation keeps the old
   strips as placeholder until the new tiles come.
4. **Horizontal scroll and zoom anchor (S5).** The page list is at least as wide as the
   widest page + 16 px on each side; pages are centred in it. A zoom keeps the point at
   the top of the view at the same place of its page and the horizontal centre at the
   same fraction of the width.
5. **Turned-image check (S3).** The plan asked for a per-block limit (mean difference
   ≤ 3 per 256×256 block). A correctly drawn landscape page turned 90° reached 10.3 in the
   block that holds the raster image (MuPDF samples images depending on the tile origin,
   so the turned picture is not the 0° picture turned). Instead, the screen is compared
   pixel for pixel with a reference built from MuPDF tiles of the turned page in Node
   (`tests/helpers/reference-tiles.ts`); the block mean is printed as information only.
   The unit test shows that one misplaced tile passes the whole-image limits and is caught
   by the exact comparison. **Deviation from the plan; Reviewer decides.**

### Results (before / after H2b.1)

Same machine as part 2, headless Chromium, 3 runs per value (min–max or per run).
Before = `3c48a05` (H2b) unless said otherwise.

| Metric | Before | After |
|---|---|---|
| `viewer.spec.ts` at CPU 4× / 6× | fails (long task after load) | 5/5 and 5/5 pass (6×: see the correction in part 4) |
| Long tasks after load, 100 pages, CPU 4× | 67–79 ms (`a8822ea` 64–79) | none |
| Long tasks after load, 100 pages, CPU 6× | 104–113 ms (`a8822ea` 102–113) | none (re-measured in H3: 51–57 ms, see part 4) |
| Renders per tile at open, Letter | 1.00 | 1.00 |
| Renders per tile at open, A4 / A4 landscape / A5 (100 and 500 pages, DPR 1 and 2) | 1.08–1.44 / 1.06–1.33 / 1.10–1.43 | 1.00 / 1.00 / 1.00 |
| First page complete, A4, DPR 1: 100 / 500 / 2000 pages (median of 5) | 258 / 347 / 568 ms | 264 / 332 / 552 ms |
| First page complete, A4, DPR 2: 100 / 500 pages (median of 5) | 341 / 383 ms | 310 / 360 ms |
| Picture right after opening (A4, A4L, A5, mixed with `/Rotate`), exact vs MuPDF | `a8822ea`: 8 of 8 fail (24,811–118,951 px differ) | 8 of 8 equal |
| Wheel at 400 % DPR 2, 60 down / 60 up: long tasks per direction | 10–11 / 7–8 (`a8822ea` 2–3 / 1) | 0 / 0 |
| Same, DPR 1 and 100 / 250 / 300 % at DPR 2 | — | 0 / 0 |
| Same at CPU 4×: longest task | 476–587 ms (`a8822ea` 433–458) | 146–164 ms |
| Canvas backing store at 400 % DPR 2, top / page border | 57.4 / 89.6 MB | 57.4 / 99.2 MB (limit 256) |
| Canvases per page | 1 | 1 per 2 tile rows in the window (largest 9.6 MB) |
| Widest page at 400 %: left part out of reach | 940 px (200 %: 119 px) | 0 |
| Page after zoom 200 → 250 % from page 4 | page 3 | page 4 |

Notes:
- **Remaining load task.** At CPU 6× a task of 86–97 ms remains during the initial page
  load (before `page.goto` returns, outside the test window). It goes with the viewer-mount
  work in H3.
- **Wheel at CPU 4×.** 69–77 long tasks per direction remain (each wheel step is a full
  frame of style, layout and paint at 4×); the longest task fell from about 0.5 s to
  0.15 s.
- **First page complete** did not get slower although no tile is asked until the page
  sizes have arrived: the sizes come in 8 ms slices, and the tiles asked at the default
  size before (which the worker rendered first) are gone (`page-size-probe.mjs`).
- **Rotation at 400 % DPR 2** (Reviewer N3): the placeholder draws each old strip onto
  each new strip it may overlap; the cost of one turn was not measured. Measure in H3.
- **Backing store** at a page border is a little higher (99.2 vs 89.6 MB) because strips
  cover 2 pad rows above and below the window; still far under 256 MB.

## Part 4 — memory, lifecycle and the mount work (H3)

### Decisions
1. **`DOC_CLOSE` frees the document.** The worker calls `destroy()` on the `PDFDocument`
   it closes (before: dropped from the map, freed by the garbage collector's finalizer).
2. **A merged document is closed when nothing can show it again**: no page of it is in
   the page list (deleted pages count, they can be restored) and no undo or redo step can
   bring one back (`ICommand.referencedDocIds()`). The primary document stays open until
   the session ends. Its page sizes, thumbnails and tiles go with it.
3. **Thumbnail cache**: least recently used first out, 16 MB (about 290 thumbnails),
   bitmaps closed when they leave. Before: every thumbnail ever shown was kept.
4. **Size ceilings** (`src/shared/limits.ts`): 200 MB a file, 400 MB for the files of a
   session together. Checked on the file's size before its bytes are read.
5. **Rotation placeholder without copying.** On a rotation the old canvases stay in the
   page under a CSS transform, below the new canvases, which are transparent until their
   tiles are drawn; the old ones are freed when every tile of the viewport window is
   drawn. Before (H2b.1), every old strip was drawn turned onto every new strip.
   - Measured with `wheel-probe.mjs --rotate 4` (A4, 400 %, DPR 2, 3 runs): 4–6 long
     tasks of 56–107 ms per 4 turns. With the placeholder switched off: none. Drawing only
     the part of each old strip that lands on the new strip: no change (58–102 ms), so the
     cost is per canvas-to-canvas draw, not per pixel. With the CSS placeholder: none.
   - While the tiles are on their way the page holds the old and the new canvases
     (at 400 % DPR 2 about twice the 60 MB of one window, under the 256 MB limit).
6. **Pages centred by layout** (a flex row), not with `left: 50%` + `translateX(-50%)`.
   With an odd page width the transform is half a pixel; the browser snaps it for upright
   content (screen = canvas, pixel for pixel, checked) but not for content under a
   rotation: the placeholder showed resampled (26 % of sampled pixels differed).

### Results (before / after H3)

Before = `ba31ff7` (end of H2b.1). Same machine, headless Chromium.

| Metric | Before | After |
|---|---|---|
| MuPDF destroy calls over 20 open/close rounds (unit) | 0 | 20, each document once |
| Worker WebAssembly heap after 10 rounds of opening a 2,000-page file (6.1 MB), 2 runs | 38.3 MB | 32.7 MB |
| — the same after round 1 / 2 / 3 / 5 | 22.0 / 31.9 / 31.9 / 38.3 MB | 22.0 / 26.6 / 32.7 / 32.7 MB |
| Thumbnail cache, 2,000 pages, whole sidebar scrolled (948 thumbnails shown) | 52.6 MB, 948 bitmaps | ≤ 16.0 MB, ≤ 302 bitmaps |
| Long tasks per 4 turns of a page, 400 % DPR 2 (3 runs) | 4–6 of 56–107 ms | 0 |
| Long tasks per 4 turns, 400 % DPR 1 | 0 | 0 |
| A file over 200 MB chosen for opening | read whole, sent to the worker, then refused | refused before reading |

Notes:
- **Thumbnail cache.** The ceiling (≤ 16.0 MB, ≤ 302 bitmaps) is what the committed spec checks; the "before" figure was measured once on the build before the fix and is not reproduced by the committed spec: the reviewer's run of that spec counted about 570 thumbnail requests, so read it as approximate.
- **Worker heap.** WebAssembly memory only grows, so the figure is the high-water mark.
  It still rises over the first rounds after H3, because the new file is opened before
  the session of the old one is closed (two documents for a moment); from round 3 on it
  stays level. Before H3 it rose again at round 5 and depended on when finalizers ran.
- **Viewer mount at CPU 6×, 500 pages** (`h2a-probe.mjs --throttle 6`, 3 runs): no long
  task after the file is chosen (H2b: 50–59 ms in 2 of 3 runs); the longest animation
  frame is 98–105 ms with 65–73 ms of style and layout (H2b: 264–309 ms with 217–253 ms).
  The change came with H2b.1 (font stack, SVG icons). What is left, measured by leaving
  parts out of the layout (`--hide`, traced, 2 runs each): layout 64–73 ms with
  everything; 34–38 ms without the toolbar; 48–51 ms without the sidebar; under 30 ms
  without both. So about half is the first text layout of the toolbar (about 20 buttons
  with Thai and Latin labels) and a quarter the sidebar. At normal CPU that is about
  11–12 ms (estimated as the 6× figure / 6). No fix: it is under one frame budget at
  4× and nothing in it is repeated work.
- **Initial page load at CPU 6×** (before a file is opened): one task of 92–99 ms, of
  which layout 114–120 ms when traced: the first text layout of the start screen. It is
  outside the window of `viewer.spec.ts`. Not changed.
- **Correction to part 3.** Part 3 says `viewer.spec.ts` passes 5/5 at CPU 6× and that
  there is no long task after load at 6×. Re-measured during H3, on the H2b.1 build and
  on the H3 build alike: at 6× the first scroll jump has a task of 51–57 ms in most runs
  (`viewer-scroll-probe.mjs`: 4–5 of 5 runs; the spec fails 4 of 5 runs one at a time),
  traced as compositor commit 21–25 ms plus 20 ms of `PageView` making the canvases of
  the pages that scroll in. It sits at the 50 ms line, so the earlier 5/5 was within run
  to run variation. At 4× (the criterion) the spec passes 5/5 and the probe shows no task
  in the test window (5 of 5 runs, both builds).
