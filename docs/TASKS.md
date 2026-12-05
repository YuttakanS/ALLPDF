# Project Tasks Roadmap

## Phase 0: Foundation + Architecture + Thai Test Corpus
- [x] Initial repository scaffolding (pnpm, Vite, React, TS, Vitest, Playwright, ESLint, Prettier)
- [x] COOP/COEP isolation & Web Worker / WASM configuration
- [x] Smoke tests (Intl Thai segmentation, Worker round-trip with Transferable, MuPDF spike, Playwright crossOriginIsolated)
- [x] Phase 0 Architecture specifications & typed contracts (`docs/CONTRACTS`, checked against the code since 1H / H6)
- [x] Curate synthetic Thai test corpus (public domain / synthetic PDFs covering edge cases) — 1H / H7 (`pnpm corpus`, `test-corpus/public/MANIFEST.json`)

## Phase 1: Viewer & Basic Manipulation
- [x] Tile rendering engine with virtualization
- [x] Merge, split, rotate, reorder, delete pages

## Phase 1H: Hardening (details and evidence: `PLAN.md`, `docs/LOG.md`)
- [x] H0 Measurements and bug confirmation
- [x] H1 Sessions, opening files, passwords (H1a, H1b and their review rounds)
- [x] H2 Render pipeline (H2a, H2b, H2b.1; `docs/ADR-002-RENDER-PIPELINE.md`)
- [x] H3 Memory and lifecycle
- [x] H4 Errors and UX
- [ ] H5 PWA, offline and basic security — built, in review
- [ ] H6 Documents and leftover code — built, in review
- [ ] H7 Thai test corpus — built, in review

## Phase 1.5: Thai Text Foundation
- [ ] HarfBuzz WASM shaping integration
- [ ] Thai word segmentation and line breaking
- [ ] ToUnicode CMap repair & PUA remapping
- [ ] OFL font embedding (Noto Sans Thai, Sarabun)

## Phase 2: Annotations, Signatures, Forms, Redaction
- [ ] Vector annotations & digital signatures
- [ ] Form filling & flattening
- [ ] True content redaction (destructively removing underlying vector/text streams)

## Phase 3: Thai OCR to Searchable PDF
- [ ] WASM SIMD image preprocessing
- [ ] Thai OCR model benchmarking & integration
- [ ] Invisible text layer generation (render mode 3)

## Phase 4: Text Editing
- [ ] Redact old text run + insert shaped text in embedded font
