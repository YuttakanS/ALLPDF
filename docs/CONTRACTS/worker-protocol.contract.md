# Worker Protocol Contract (`src/shared/protocol.ts`)

The main thread (`src/engine/worker-client.ts`) and the PDF worker
(`src/workers/pdf.worker.ts`) talk in request/response messages. The types live in
`src/shared/protocol.ts` and `src/shared/errors.ts`; this document lists them, and
`tests/unit/contracts.test.ts` fails when a list here differs from the code.

## Envelopes

Every request gets exactly one response with the same `id` and `action`.

- `WorkerRequestEnvelope` { `id`, `action`, `payload` }
- `WorkerResponseEnvelope` { `id`, `action`, `success`, `result?`, `error?` }
- `SerializedPdfError` { `code`, `message`, `actualBytes?`, `maxBytes?`, `stale?` }

`success: true` carries `result`; `success: false` carries `error`. `actualBytes` and
`maxBytes` are set for `TooLarge`. `stale: true` marks a request that was dropped on
purpose (see Queue); the client turns it into a `StaleRequestError`, which callers
ignore.

Error codes: `EncryptedNeedsPassword`, `WrongPassword`, `CorruptFile`, `TooLarge`, `Unsupported`, `InternalError`

## Actions

Actions: `DOC_OPEN`, `DOC_PAGE_SIZES`, `DOC_CLOSE`, `PAGE_RENDER_TILE`, `PAGE_RENDER_THUMBNAIL`, `DOC_EXPORT_PAGES`, `DEBUG_METRICS`

### `DOC_OPEN`
- `DocOpenPayload` { `docId`, `buffer`, `password?`, `maxBytes?` }
- `DocOpenResult` { `docId`, `pageCount` }

The caller chooses `docId`. `buffer` is transferred. A file larger than `maxBytes`
(default 200 MB, `src/shared/limits.ts`) fails with `TooLarge`; a protected file
fails with `EncryptedNeedsPassword` without a password and `WrongPassword` with a
wrong one. Scripts inside the PDF are switched off (`disableJS()`).

### `DOC_PAGE_SIZES`
- `DocPageSizesPayload` { `docId` }
- `DocPageSizesResult` { `docId`, `sizes` }
- `PageSize` { `width`, `height`, `rotate` }

One request for all pages. Sizes are in points, of the CropBox, with the page's own
`/Rotate` applied. The worker measures in slices between other requests.

### `DOC_CLOSE`
- `DocClosePayload` { `docId` }
- `DocCloseResult` { `docId`, `closed` }

Frees the document at once (`destroy()`) and drops its queued requests. `closed` is
always true, also for an id that was not open (closing twice is not an error).

### `PAGE_RENDER_TILE`
- `PageRenderTilePayload` { `docId`, `pageIndex`, `rotation`, `tileX`, `tileY`, `tileW`, `tileH`, `scale`, `generation`, `priority` }
- `PageRenderTileResult` { `docId`, `pageIndex`, `tileX`, `tileY`, `tileW`, `tileH`, `scale`, `generation`, `bitmap?`, `rawBuffer?` }

`rotation` (0, 90, 180, 270) is the user's rotation; the worker renders the page
turned, and `tileX` / `tileY` are points in the turned page. `tileW` / `tileH` are
pixels, `scale` is zoom × device pixel ratio. The result carries `bitmap` (an
`ImageBitmap`, transferred) in a browser, or `rawBuffer` (RGBA) where `ImageBitmap`
does not exist (unit tests in Node).

### `PAGE_RENDER_THUMBNAIL`
- `PageRenderThumbnailPayload` { `docId`, `pageIndex`, `maxDim?` }
- `PageRenderThumbnailResult` { `docId`, `pageIndex`, `width`, `height`, `bitmap?`, `rawBuffer?` }

### `DOC_EXPORT_PAGES`
- `DocExportPagesPayload` { `pages` }
- `PageExportSpec` { `sourceDocId`, `sourcePageIndex`, `rotationDelta` }
- `DocExportPagesResult` { `buffer`, `warnings?` }
- `ExportWarning` { `code`, `docId` }

Builds one PDF from pages of any open documents, in the given order. `buffer` is
transferred. A warning names a code and the source document; the app makes the text
(`src/app/errors/export-warnings.ts`).

### `DEBUG_METRICS`
- `DebugMetricsPayload` { `reset?` }
- `WorkerMetricsSnapshot` { `activeDocCount`, `docOpens`, `tileRenders`, `tileRenderCounts`, `tileRenderMsTotal`, `tileRenderMsMax`, `thumbnailRenders`, `thumbnailRenderMsTotal`, `workerInFlight`, `workerInFlightPeak`, `openTimingMarks`, `requestsByAction`, `staleDropped` }

Dev and test builds only (`__ALLPDF_METRICS__`); a production build does not contain it.

## Queue

The worker handles one request at a time from a priority queue
(`src/workers/request-queue.ts`): open, close and export first, then tiles on screen
(`priority: 'visible'`), then page sizes, then tiles in the margin (`'edge'`), then
thumbnails. A request that has waited long moves up a class, so none starves. A queued
tile is dropped, with a `stale` error, once a tile request of a newer `generation`
arrives for the same document, and every queued request of a document is dropped when
the document is closed.

## Transfers

`ArrayBuffer` and `ImageBitmap` values cross the thread boundary in the transfer list
of `postMessage` (the document's bytes in, tiles, thumbnails and the exported file
out). The sender's buffer has `byteLength === 0` afterwards. If posting an answer
fails, the worker closes the bitmaps it was going to transfer and answers with an error.
