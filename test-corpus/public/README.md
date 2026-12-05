# Public Test Corpus (`test-corpus/public/`)

Synthetic test PDFs only. No personal documents, no confidential records, no fonts
that are not free.

- Every PDF here is made by `scripts/build-corpus.ts` (`pnpm corpus`). Do not edit or
  add a PDF by hand: change the script and run it.
- `MANIFEST.json` lists every file: what it is for, its source and license, its pages,
  its fonts, the text a reader sees (the answer for extraction and OCR tests), its
  size and SHA-256.
- The font is Sarabun (`test-corpus/fonts`, SIL Open Font License 1.1).
- `tests/unit/corpus.test.ts` builds the corpus again and fails when a file here or
  the manifest differs, or when a file lost the property it is here for.
