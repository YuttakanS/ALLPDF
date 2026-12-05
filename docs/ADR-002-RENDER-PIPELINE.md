# ADR-002: Render pipeline (Phase 1H / H2)

Status: part 1 (H2a, main thread) accepted with this task; part 2 (H2b, worker) open.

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