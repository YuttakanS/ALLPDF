# PDF Engine Contract (`src/engine`)

`PdfDocument` (`src/engine/PdfDocument.ts`) is the main-thread handle of one document
open in the PDF worker. Parsing, measuring, rendering and export run in the worker;
the handle only sends requests (`docs/CONTRACTS/worker-protocol.contract.md`).
`tests/unit/contracts.test.ts` fails when the lists below differ from the code.

## `PdfDocument`

Members: `docId`, `pageCount`, `isClosed`, `client`, `open()`, `pageSizes()`, `renderTile()`, `renderThumbnail()`, `exportPages()`, `close()`

- `PdfDocument.open(buffer, options?)` opens a PDF. `buffer` is transferred to the
  worker (its `byteLength` is 0 afterwards).
- `OpenPdfOptions` { `password?`, `maxBytes?`, `transport?`, `client?`, `isolated?` }
  - `client`: the worker to open the document in. Documents that are merged or
    exported together must share one. Default: the app's single shared worker.
  - `transport` / `isolated`: a worker of its own for this document; it is terminated
    when the document is closed or fails to open.
- `pageSizes()` returns every page size in one request.
  - `PageSize` { `width`, `height`, `rotate` }
  - Points, of the CropBox, with the page's own `/Rotate` applied.
- `renderTile(payload)` and `renderThumbnail(pageIndex, maxDim?)` return a bitmap
  (transferred).
- `exportPages(pages)` builds one PDF from pages of any documents open in the same
  worker.
- `close()` frees the document in the worker at once. It is safe to call twice. Every
  other method throws once the document is closed.

## Errors

A failed request rejects with a `PdfEngineError` subclass (`src/shared/errors.ts`)
whose `code` is one of:

Error codes: `EncryptedNeedsPassword`, `WrongPassword`, `CorruptFile`, `TooLarge`, `Unsupported`, `InternalError`

- `EncryptedNeedsPassword`: the PDF is protected and no password was given.
- `WrongPassword`: the password was not accepted.
- `CorruptFile`: the file cannot be parsed as a PDF.
- `TooLarge`: the file is over the ceiling (200 MB a file; the app also keeps the files
  of a session under 400 MB, `src/shared/limits.ts`).
- `Unsupported`: a feature the engine does not handle.
- `InternalError`: anything else. Also the code of `StaleRequestError`, the rejection of
  a request that was dropped on purpose (a newer render generation, a closed document);
  callers ignore it and it is never shown.

User-facing text for each code comes from i18n (`src/app/errors/error-messages.ts`);
the engine's own message is never shown.

## Memory

- A document holds memory in the worker until `close()`. The app closes every document
  of a session when the session ends, and a merged document as soon as nothing can show
  it again (`src/app/state/session-store.ts`).
- Bitmaps returned by `renderTile` and `renderThumbnail` belong to the caller, which
  must `close()` them.
