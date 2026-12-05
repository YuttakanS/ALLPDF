# PLAN.md — ALLPDF (Thai-first PDF Web Toolkit)

แผนงานทั้งระบบตั้งแต่สถานะปัจจุบัน (จบ Phase 1 บน branch `phase-1`) จนถึง release 1.0
ผู้เขียน: Headcode · วันที่: 2026-12-05 · สถานะ: ผู้ใช้อนุมัติให้เริ่มแล้ว กำลังทำ Phase 1H (ดูหัวข้อ 12)

---

## 0. ขอบเขตและสมมติฐาน

### 0.1 "Full stack" ของโปรเจกต์นี้หมายถึงอะไร
`docs/BRIEF.md` กำหนดเป็นข้อบังคับว่า **client-only ไม่มี backend ไฟล์ไม่ออกจากเครื่อง** แผนนี้จึงตีความ "full stack" ว่าครอบคลุมทุกชั้นของแอป ไม่ใช่การเพิ่ม server

| ชั้น | เทคโนโลยี | โฟลเดอร์ |
|---|---|---|
| UI | React 19, i18n ไทย/อังกฤษ | `src/app` |
| App state | store ภายใน (ไม่เพิ่ม dependency) | `src/app/state` (ใหม่) |
| Engine facade | TypeScript บน main thread | `src/engine` |
| Workers | document worker, shaping, OCR pool | `src/workers` |
| WASM engines | MuPDF, HarfBuzz, OCR runtime, image preprocessing | `src/thai`, `src/ocr` |
| Storage ในเครื่อง | Cache API, IndexedDB | `src/storage` (ใหม่) |
| PWA / offline | vite-plugin-pwa, Workbox | `vite.config.ts` |
| Hosting | static (Cloudflare Pages) | `public/_headers` |
| CI / test | GitHub Actions, Vitest, Playwright | `.github`, `tests` |

ถ้าต้องการ server จริง (บัญชีผู้ใช้, เก็บไฟล์บน cloud, แชร์ลิงก์) จะขัดกับ BRIEF และต้องตัดสินใจก่อน — ดูหัวข้อ 11

ข้อยกเว้นที่ผู้ใช้อนุมัติ (2026-12-05): endpoint ตัวนับการใช้ฟีเจอร์บน Cloudflare Pages Function หนึ่งจุด รับเฉพาะชื่อเหตุการณ์และจำนวน ไม่รับไฟล์หรือข้อมูลจากไฟล์ — หัวข้อ 8.1 ข้อนี้แทนที่ถ้อยคำ "no analytics" ใน `docs/BRIEF.md`

### 0.2 ข้อเท็จจริงที่ตรวจแล้ว (อ่านจาก type declaration ของ package จริง)
- `mupdf@1.28.1` มี: `applyRedactions`, `createAnnotation` (Highlight, Ink, FreeText, Stamp, Redact ฯลฯ), `setStampImage`, `getWidgets`/`setTextValue`/`toggle`/`setChoiceValue`, `bake(annots, widgets)`, `enableJournal`/`beginOperation`/`undo`/`redo`, `disableJS`, `addFont`, `Font(name, data)`, `Text.showGlyph(font, trm, gid, uni)`, `toStructuredText`, `search`, `subsetFonts`, `destroy()`
- `mupdf@1.28.1` **ไม่มี** API เซ็นดิจิทัล (PKCS#7) และ **ไม่มี** OCR ในตัว
- ไฟล์ `mupdf-wasm.wasm` ขนาด 10.4 MB (3.6 MB หลัง brotli)
- `harfbuzzjs@1.6.4` ใช้ API v1 (`hb.Blob`/`Face`/`Font`/`Buffer`/`shape`) และมี `harfbuzz-subset.wasm` มาด้วย
- เวอร์ชันล่าสุดบน npm: `tesseract.js` 7.0.0, `onnxruntime-web` 1.31.1

### 0.3 สิ่งที่ยังไม่ได้ยืนยัน (ต้องพิสูจน์ใน spike ของแต่ละ phase)
- ข้อสังเกตบั๊ก/performance ของ Phase 1 มาจากการอ่านโค้ด ยังไม่ได้รัน
- วิธีเขียน glyph ที่ shape แล้วลง PDF ผ่าน MuPDF.js (T0)
- hook `$libmupdf_load_font_file` สำหรับ fallback font (T1)
- option string ของ `saveToBuffer` สำหรับ garbage collection (A5)
- ความแม่นยำ OCR ภาษาไทยของแต่ละ engine (O0)
- ตัวเลขเป้าหมาย performance ทั้งหมดในแผนเป็น **ค่าเสนอ** ต้องปรับหลังวัด baseline (H0)

---

## 1. สถาปัตยกรรมเป้าหมาย

```mermaid
flowchart TB
  UI[React UI + overlay tools] --> Store[App store / Command history]
  Store --> Facade[Engine facade]
  Facade --> DocW[Document worker: MuPDF]
  Facade --> ShapeW[Shaping: HarfBuzz]
  Facade --> OcrPool[OCR worker pool]
  OcrPool --> Pre[Preprocess WASM SIMD]
  DocW --> Fonts[Font manager]
  OcrPool --> Models[Model manager]
  Fonts --> Cache[(Cache API / IndexedDB)]
  Models --> Cache
  SW[Service worker] --> Cache
```

การตัดสินใจหลัก

1. **Document worker ตัวเดียวเป็นเจ้าของเอกสาร** ทั้ง render, แก้ไข และ export พร้อม priority queue และการทิ้งงานเก่า worker pool ใช้กับงาน CPU หนักที่แยกต่อหน้าได้ (OCR, preprocessing) เหตุผล: เอกสารที่แก้ไขได้ถ้ามีหลายสำเนาต้อง sync และใช้หน่วยความจำคูณจำนวน worker จะเพิ่ม render replica ก็ต่อเมื่อ benchmark ไฟล์จริงไม่ผ่านเป้า (ADR-002)
2. **Undo/redo รวมศูนย์ที่ `CommandManager`** การแก้เนื้อหา (annotation, form, redaction, ข้อความ) เป็น command ที่ครอบ `beginOperation`/`endOperation` ของ MuPDF journal การ undo เรียก `doc.undo()` ของเอกสารนั้น ลำดับเป็น LIFO เดียวกันทั้งระบบ (ADR-004)
3. **Tile cache ผูกกับเวอร์ชันของหน้า** cache key มี `pageVersion` เพิ่มทุกครั้งที่หน้าถูกแก้ จึงไม่ต้องล้าง cache ทั้งก้อน
4. **ทุก asset โหลดจาก origin เดียวกัน** (font, model, WASM) ไม่เรียก CDN ภายนอกตอนใช้งาน เพื่อความเป็นส่วนตัวและเพราะ COEP `require-corp`
5. **ฟีเจอร์หนักโหลดแบบ lazy** (shaping, annotation, OCR, text edit) bundle เริ่มต้นมีเฉพาะ viewer

---

## 2. กติการ่วมทุก Phase

**Definition of Done (จาก BRIEF)**
- `pnpm check` ผ่าน (lint + typecheck + unit test) และ `pnpm build`, `pnpm test:e2e` ผ่าน
- มี round-trip test ในงานที่เขียน PDF: เปิด → แก้ → บันทึก → เปิดใหม่ด้วย engine ของเราและ pdf.js
- สรุปการเปลี่ยนแปลงและคำถามค้างลง `docs/LOG.md`, ติ๊ก `docs/TASKS.md`

**วิธีทำงาน**
- หนึ่ง task = หนึ่ง commit/PR ขนาดเล็ก, branch ต่อ phase (`phase-1h`, `phase-1.5`, …)
- Builder ทำทีละ task ตามแผนนี้ → Reviewer ตรวจ → ถ้าไม่ผ่านส่งกลับแก้ต่อจนผ่าน ไม่จำกัดจำนวนรอบ (ผู้ใช้ยกเลิกเพดาน 3 รอบเมื่อ 2026-12-05) → งานที่ผ่าน review แล้ว Headcode push ขึ้น `origin` และดูผล CI
- งานแก้บั๊ก: เขียน test ที่ล้มก่อน แล้วค่อยแก้
- Dependency ใหม่: ต้องระบุเหตุผล, ขนาด, license (ต้องเข้ากับ AGPL-3.0; font ต้องเป็น OFL) ใน `docs/LOG.md`
- ข้อความ UI ทุกคำผ่าน i18n ครบทั้ง `th.ts` และ `en.ts`
- Test corpus: synthetic หรือ public domain เท่านั้น ห้ามเอกสารส่วนตัว
- ขนาดหน้าใน test: การเทียบภาพและการวัด render ต่อ tile ต้องมีหน้า A4 แนวตั้ง (ขนาดที่ผู้ใช้ไทยใช้มากที่สุด), A4 แนวนอน และเอกสารปนขนาด ไม่ใช้ Letter อย่างเดียว (บทเรียนจาก H2a: บั๊กภาพของหน้าที่ไม่ใช่ Letter หลุดทั้ง test และ review เพราะไฟล์ทดสอบเป็น Letter ทั้งหมด)

**เป้า performance รวม (ค่าเสนอ)**

| ตัวชี้วัด | เป้า |
|---|---|
| หน้าแรกของไฟล์ 100 หน้า | เห็นภายใน 2 วินาที |
| Long task บน main thread ระหว่าง scroll/zoom | ไม่มีเกิน 50 ms |
| จำนวน render ต่อ tile ที่มองเห็น | ไม่เกิน 1.1 ครั้ง |
| Tile cache | ไม่เกิน 128 MB |
| Canvas backing store รวม | ไม่เกิน 256 MB ทุกระดับซูม |
| ไฟล์เดียว / รวมทุกไฟล์ที่เปิด | 200 MB / 400 MB แล้วแจ้งเตือนอย่างสุภาพ |
| JS เริ่มต้น (ไม่รวม WASM) | ไม่เกิน 250 KB gzip |
| คำขอเครือข่ายออกนอก origin | 0 |

---

## 3. Phase 1H — เก็บงาน Phase 1 ให้แน่น

เป้าหมาย: viewer + page operations ใช้กับไฟล์จริงได้เสถียร ก่อนสร้างฟีเจอร์ที่ซับซ้อนกว่าทับลงไป
Branch: `phase-1h` · ขึ้นกับ: ไม่มี

### H0 Baseline และเครื่องมือวัด
- งาน: ติดตั้ง dependency รัน `pnpm check`, `pnpm build`, `pnpm test:e2e` บันทึกผลจริง; เพิ่มตัวนับใน worker (จำนวน render ต่อ tile, เวลา render, คิวค้าง) เปิดเฉพาะ dev/test; เพิ่ม PDF ทดสอบที่มีเนื้อหาจริง (ข้อความ + รูป + vector) แบบ synthetic
- ไฟล์: `src/workers/pdf.worker.ts`, `src/shared/protocol.ts`, `tests/helpers/synthetic-pdf.ts`, `tests/e2e/perf-baseline.spec.ts` (ใหม่), `docs/LOG.md`
- เกณฑ์เสร็จ: มีตาราง baseline ใน `docs/LOG.md` (เวลาหน้าแรก, render ต่อ tile, long task, หน่วยความจำ) สำหรับไฟล์ 100 และ 500 หน้าที่มีเนื้อหา; มี test ยืนยันบั๊กแต่ละข้อใน H1–H4 โดยทำเครื่องหมายเป็น expected-failure (`it.fails` ของ Vitest, `test.fail()` ของ Playwright) เพื่อให้ `pnpm check` ยังผ่าน แล้วถอดเครื่องหมายออกใน task ที่แก้บั๊กนั้น หรือบันทึกว่าข้อใดไม่เป็นบั๊กจริง; H0 ไม่แก้บั๊กใด
- Performance: ตัวนับต้องไม่มีต้นทุนใน production build

### H0.1 เก็บข้อพบจาก review ของ H0 (ทำเป็น commit แรกของงาน H1a)
- งาน:
  1. `docs/LOG.md` ตาราง baseline: แถวเปิดไฟล์แสดงทั้งสองกลุ่ม (เร็ว ~115–125 ms / ช้า ~290–345 ms) พร้อม render ต่อ tile ของแต่ละกลุ่ม ไม่ใช้ median รวม
  2. `docs/LOG.md` แถว long task: ใส่ long task ตอนเปิดไฟล์ (89 ms ที่ 100 หน้า, 128 ms ที่ 500 หน้า) ในแถวเดียวกัน และระบุว่ายังไม่ถึงเป้า
  3. `docs/LOG.md` แถว tile cache: เขียนว่า "ไม่ได้วัดเป็น byte"
  4. `vite.config.ts`: เปิดตัวนับเฉพาะ `command === 'serve' || mode === 'metrics'`
  5. เพิ่ม `data-testid` ให้ตัวเลขจำนวนหน้าใน toolbar แล้วใช้ใน test แทน `form span` `.last()`
  6. `metricsStarts` ใน worker: ล้างรายการเมื่อ render โยน error
  7. Project `perf` ของ Playwright: ไม่รันใน `pnpm test:e2e` ปกติ ย้ายไป script `test:perf`
- เกณฑ์เสร็จ: `pnpm build --mode staging` ไม่มีโค้ดตัวนับ; ตารางใน LOG ตรงกับผลรันซ้ำ 3 รอบ; `pnpm check`, `pnpm build`, `pnpm test:e2e` ผ่าน

### H1a Session store และวงจรชีวิตของเอกสาร
- งาน: แยก state ออกจาก `PdfViewer.tsx` (970 บรรทัด) เป็น store ที่ใช้ `useSyncExternalStore`; เปิดไฟล์ใหม่ต้องปิดเอกสารเก่าทุกฉบับใน worker แล้วสร้าง session ใหม่ (page model, selection, undo history, tile cache, thumbnail cache); ส่งชื่อไฟล์จริงเข้า session; พฤติกรรมอื่นของแอปต้องเหมือนเดิม
- ไฟล์: `src/app/state/session-store.ts` (ใหม่), `src/app/state/selectors.ts` (ใหม่), `src/app/App.tsx`, `src/app/viewer/PdfViewer.tsx`, `src/app/viewer/Toolbar.tsx` (ใหม่), `src/app/viewer/ThumbnailSidebar.tsx`, `tests/unit/session-store.test.ts` (ใหม่), `tests/e2e/h0-bugs.metrics.spec.ts`
- เกณฑ์เสร็จ: test a และ f ถอด `test.fail()` แล้วผ่าน; e2e เดิมทุกตัวผ่านโดยไม่แก้ assertion; ชื่อเอกสารหลักใน sidebar เป็นชื่อไฟล์จริง; `PdfViewer.tsx` เหลือไม่เกิน ~300 บรรทัด; unit test ของ store ครอบคลุมเปิด → แก้ → เปิดไฟล์ใหม่ → state กลับค่าเริ่มต้น
- Performance: component subscribe เฉพาะ slice ที่ใช้; ระหว่าง scroll toolbar และ sidebar render ใหม่เฉพาะเมื่อหน้าปัจจุบันเปลี่ยน ไม่ใช่ทุก scroll event (วัดด้วยตัวนับ render ใน build metrics); ตัวเลข baseline อื่นต้องไม่แย่ลง

- จุดที่ต่างจากแผนและรับแล้ว (review รอบ 1): ใช้ React state แทน store 2 จุด — `App.tsx` เก็บตัวระบุ session (mount ผ่าน store แบบ sync ทำให้ `viewer.spec.ts:75` ล้ม) และตัวนับ tile ใช้ state แบบ batch (ผ่าน store ทำให้ render ต่อ tile ที่ DPR 2 ขึ้นจาก 2.8 เป็น 8.8) ให้ H2 ทบทวนอีกครั้งตอนแก้บั๊ก c

### H1a.1 เก็บข้อพบจาก review ของ H1a (ทำเป็น commit แรกของงาน H1b)
- งาน:
  1. `docs/LOG.md` (บรรทัด ~357, 373, 416): ถอนข้ออ้างว่ากลุ่ม "เปิดเร็ว" เกิดเฉพาะตอนมี test อื่นรันขนาน — Reviewer รัน perf เดี่ยวที่ `d6ba8ad` แล้วยังพบกลุ่มเร็ว 1 ใน 6 ตัวอย่าง ให้เขียนว่าสาเหตุยังไม่ทราบ
  2. `src/app/state/use-viewer-commands.ts` (merge, export, split): จำ session ตอนเริ่มคำสั่ง async เมื่อคำสั่งจบถ้า session ปัจจุบันไม่ใช่ตัวเดิม ต้องไม่เขียน state, busy flag หรือ toast ลง session ใหม่ และเอกสารที่เปิดค้างเพื่อ merge ต้องถูกปิดใน worker
  3. `src/app/App.tsx` (เปิดไฟล์): ใช้ ticket นับลำดับ ไฟล์ที่ผู้ใช้เลือกล่าสุดเป็นผู้ชนะเสมอ ผลของการเปิดที่เก่ากว่าถูกทิ้งและเอกสารนั้นถูกปิดใน worker
  4. Comment ที่ guard ใน `PdfViewer.tsx` อธิบายว่า `session` และ `tileRenderCount` มีสองแหล่งเพราะอะไร
  5. `playwright.config.ts`: กันการรันซ้อนที่ build `dist-metrics` ทับกัน หรือเขียนข้อจำกัดนี้ใน LOG ถ้าแก้ไม่คุ้ม
- ไฟล์: `docs/LOG.md`, `src/app/state/use-viewer-commands.ts`, `src/app/state/session-store.ts`, `src/app/App.tsx`, `src/app/viewer/PdfViewer.tsx`, `tests/unit/session-store.test.ts`, `playwright.config.ts`
- เกณฑ์เสร็จ: unit test ที่ควบคุมลำดับ resolve ของ promise เอง (ไม่พึ่งเวลา) ครอบ 3 กรณี — merge/export/split ที่จบหลังเปิดไฟล์ใหม่ไม่เปลี่ยน session ใหม่และไม่ขึ้น toast; เปิดไฟล์ A (ช้า) แล้ว B (เร็ว) ได้ B; เปิด A (เร็ว) แล้ว B (ช้า) ได้ B; ทุกกรณี worker เหลือเอกสารของ session ปัจจุบันเท่านั้น; test ต้องล้มเมื่อรันกับโค้ดก่อนแก้ (ระบุในรายงานว่าลองแล้ว)
- Performance: ไม่เพิ่ม render; baseline ไม่แย่ลง

### H1b Drop zone, dialog รหัสผ่าน และข้อความ error
- งาน: drop zone ตอนยังไม่มีเอกสาร (และกัน browser เปิดไฟล์ทับหน้าเว็บ); dialog ถามรหัสผ่าน ลองใหม่ได้เมื่อรหัสผิด ยกเลิกได้; แปลง typed error ทุกชนิดเป็นข้อความ i18n ไทย/อังกฤษ
- ไฟล์: `src/app/viewer/DropZone.tsx` (ใหม่), `src/app/viewer/PasswordDialog.tsx` (ใหม่), `src/app/errors/error-messages.ts` (ใหม่), `src/app/App.tsx`, `src/app/i18n/th.ts`, `src/app/i18n/en.ts`, `tests/e2e/open-flow.spec.ts` (ใหม่), `tests/e2e/h0-bugs.metrics.spec.ts`
- เกณฑ์เสร็จ: test b ถอด `test.fail()` แล้วผ่าน; e2e ไฟล์ติดรหัส: รหัสผิด → ข้อความแจ้งและลองใหม่ได้, รหัสถูก → เปิดได้, ยกเลิก → กลับหน้าว่าง; ลากไฟล์ที่ไม่ใช่ PDF วาง → ข้อความแจ้ง และหน้าเว็บไม่ถูกแทนที่; error ทุก code ใน `src/shared/errors.ts` มีข้อความทั้งสองภาษา (unit test)
- Performance: รหัสผ่านไม่ถูกเก็บใน store หรือ log; dialog โหลดแบบ lazy

- จุดที่ต่างจากแผนและรับแล้ว (review รอบ 1): ไฟล์เพิ่ม `src/app/state/document-opener.ts`, `tests/e2e/serve-metrics.mjs`, `tests/unit/stale-results.test.ts`; แก้ worker ให้ปล่อยเอกสารเมื่อรหัสหายหรือผิด; ผล export/split ของ session เก่าถูกทิ้ง (การแจ้งผู้ใช้อยู่ใน H4)

### H1b.1 เก็บข้อพบจาก review ของ H1b (ทำเป็น commit แรกของงาน H2a แยกจาก commit ของ H2a)
- งาน:
  1. ลากไฟล์ PDF มาวางขณะ dialog รหัสผ่านเปิดอยู่ต้องใช้ได้จริง: backdrop ของ dialog (`PasswordDialog.tsx:65`) รับ drop ไว้จนไฟล์ไม่ถึง opener ให้ drop ที่ backdrop หรือที่ window listener (`App.tsx:34-48`) ส่ง PDF เข้า opener; แก้ test ใน `open-flow.spec.ts:116` ให้ยิง event ไปที่ element ที่ได้จาก `elementFromPoint` ณ จุดที่ผู้ใช้วางจริง ไม่ยิงไปที่ `drop-zone` ตรงๆ
  2. Dialog รหัสผ่าน: focus trap (Tab และ Shift+Tab วนอยู่ใน dialog) และคืน focus ให้ element ที่เปิด dialog เมื่อปิด
  3. คีย์ลัดของ viewer (`PdfViewer.tsx:57-89`) ไม่ทำงานขณะมี dialog เปิด (รหัสผ่าน, ช่วยเหลือ, split) — ตอนนี้กด Delete ขณะ dialog รหัสผ่านเปิดแล้วหน้าถูกลบ
  4. `use-viewer-commands.ts:161-162`: toast "export success" หลัง `saveExport` ต้องเช็ก session ก่อน
  5. `document-opener.ts:38`: ตรวจ PDF จาก header `%PDF-` เพิ่มจาก MIME และนามสกุล ไฟล์ PDF ที่ไม่มีนามสกุลและ MIME ว่างต้องลากมาเปิดได้
  6. `password-flow.test.ts:58`: test ของ worker ต้องล้มเมื่อถอดการ `destroy()` เอกสารที่เปิดไม่สำเร็จ (ตอนนี้นับ `getActiveDocCount()` ซึ่งไม่เคยนับเอกสารที่ล้มเหลว)
  7. ลากลิงก์หรือข้อความมาวางบนหน้าเว็บ: ยกเลิก default ไม่ให้ browser นำทางออก
  8. `App.tsx:259` จัดรูปแบบ; ช่องรหัสใช้ `autoComplete="new-password"`
- ไฟล์: `src/app/viewer/PasswordDialog.tsx`, `src/app/App.tsx`, `src/app/viewer/PdfViewer.tsx`, `src/app/state/use-viewer-commands.ts`, `src/app/state/document-opener.ts`, `tests/e2e/open-flow.spec.ts`, `tests/unit/password-flow.test.ts`, `tests/unit/stale-results.test.ts`, `tests/unit/open-choice.test.ts`
- เกณฑ์เสร็จ: e2e — drop ที่ `elementFromPoint` กลางจอขณะ dialog เปิด เปิดไฟล์ใหม่และ dialog ปิด; กด Tab 10 ครั้งและ Shift+Tab 10 ครั้ง `document.activeElement` อยู่ใน dialog ทุกครั้ง; หลังปิด dialog focus กลับไปที่ element เดิม; กด Delete ขณะ dialog เปิด (ทั้งตอน input ใช้ได้และตอนกำลังตรวจรหัส) จำนวนหน้าไม่เปลี่ยน; ไฟล์ PDF ชื่อ `report` MIME ว่าง ลากมาเปิดได้; ทุก test ใหม่ต้องล้มกับโค้ดก่อนแก้ (ระบุในรายงานว่าลองแล้ว)
- Performance: การอ่าน header อ่านเฉพาะ 5 byte แรก (`file.slice(0, 5)`) ไม่อ่านทั้งไฟล์

### H2 Render pipeline (แบ่งเป็น H2a ฝั่ง main thread และ H2b ฝั่ง worker)
- H2a = งานข้อ 1 และ 7 + หาสาเหตุของ long task ตอนเปิดไฟล์ด้วยการวัด (ไม่เดา) แล้วแก้ส่วนที่อยู่ฝั่ง main thread
  - เกณฑ์เสร็จ H2a: test c ถอด `test.fail()` แล้วผ่าน; render ต่อ tile ≤ 1.1 ทั้งตอนเปิด, scroll และ zoom (100 และ 500 หน้า, DPR 1 และ 2); render ต่อ tile ตอนเปิดไม่แบ่งเป็นสองกลุ่มใน 6 รอบเดี่ยว; ไม่มี tile ใดถูกวาดเกิน 2 ครั้ง; มี e2e ที่วัด long task ตอนเปิดไฟล์ 500 หน้า — ถ้ายังเกิน 50 ms หลัง H2a ให้ทำเป็น expected-failure พร้อมสาเหตุที่วัดได้ และยกไป H2b; toolbar/sidebar ยัง render เฉพาะตอนหน้าเปลี่ยน; test d และ e ยังเป็น expected-failure
  - ไฟล์ H2a: `src/app/viewer/tile-scheduler.ts` (ใหม่), `src/app/viewer/PageView.tsx`, `src/app/viewer/ViewerViewport.tsx`, `src/app/viewer/tile-cache.ts`, `src/app/state/session-store.ts`, `src/app/viewer/Toolbar.tsx`, `tests/unit/tile-scheduler.test.ts` (ใหม่), `tests/e2e/h0-bugs.metrics.spec.ts`, `tests/e2e/perf-baseline.spec.ts`, `docs/ADR-002-RENDER-PIPELINE.md` (ใหม่ ส่วนที่ 1)
  - Performance H2a: scheduler ไม่จอง memory ต่อ tile ที่ไม่อยู่ในจอ; ยกเลิกคำขอของ tile ที่ออกนอกจอก่อนส่งถึง worker; ไม่มี allocation ใน scroll handler ต่อ event; ทบทวนว่าตัวนับ tile ยังต้องใช้ React state แบบ batch หรือย้ายเข้า store ได้แล้ว
- ผล H2a (review รอบ 1, 2026-12-05): render ต่อ tile 1.00 ทุกกรณี; ภาพเทียบกับ build ก่อน H2a แบบพิกเซลต่อพิกเซล 20 สถานการณ์ ไม่ต่าง; long task 85–140 ms ตอนเปิดไฟล์เป็นของ `setInputFiles` ของ Playwright ไม่ใช่ของแอป — เกณฑ์ "long task ตอนเปิด ≤ 50 ms" **ปิดแล้ว** ที่ CPU ปกติและ throttle 4× (ที่ 6× มี 1 งาน 56 ms จึงให้ H2b วัดซ้ำ)
- H2b = งานข้อ 2, 3, 4, 5, 6 และเกณฑ์ที่เหลือทั้งหมดของ H2 (คิว worker ว่างใน 1 วินาที, หน้าหมุนไม่มีพื้นที่ขาว, backing store ≤ 256 MB)
  - เกณฑ์เพิ่มของ H2b: test d ถอด `test.fail()` แล้วผ่าน และมี pixel test ของหน้าหมุน 90/180/270 ที่ซูม 400% (ไม่มีพื้นที่ขาว และภาพตรงกับการหมุนภาพของหน้า 0° ที่ zoom เดียวกัน); เปิดไฟล์ 500 หน้าส่งคำขอขนาดหน้า 1 ครั้ง (ตอนนี้ 500 ครั้ง); คำขอที่ generation เก่าถูกทิ้งก่อน render (unit test ของ `request-queue.ts`: ลำดับ priority, ทิ้งของเก่า, ไม่อดอยาก thumbnail ตลอดไป); `destroy()` ถูกเรียกกับ `Pixmap`/`Page` ทุกเส้นทางรวมถึงตอน error (unit test นับการเรียก); render ต่อ tile ยัง ≤ 1.1 ทุกกรณีรวม 500 หน้าใน e2e; long task ตอนเปิดที่ throttle 6× วัดซ้ำและบันทึก; ภาพหลัง H2b เทียบกับก่อน H2b ที่หน้าไม่หมุนต้องไม่ต่าง; test e ยังเป็น expected-failure
  - Performance H2b: ADR-002 ส่วนที่ 2 มีตารางก่อน/หลัง (ก่อน = commit ก่อนเริ่ม H2b): เวลาคิวว่างหลัง scroll เร็วหน้า 1→500, backing store ที่ 400% DPR 1 และ 2, heap ของ worker ก่อน/หลัง render 500 tile (ยืนยันผลของ `destroy()`), เวลาหน้าแรกครบ, จำนวนข้อความ main↔worker ตอนเปิด 500 หน้า
- ผล H2b (review รอบ 1, 2026-12-05, push ถึง 3c48a05): ผ่านแบบมีเงื่อนไข ไม่มี Critical — บั๊ก d แก้แล้ว (หน้าหมุนที่ 400% ไม่มีพื้นที่ขาว); ภาพตรงกับภาพอ้างอิงที่ Reviewer ประกอบจาก MuPDF ใน Node ทุกพิกเซลใน ~60 สถานะ (DPR 1 และ 2); ข้อความ main→worker ตอนเปิด 500 หน้า 526 → 27; heap ของ worker หลัง 507 tile คงที่ 23 MB (เดิม 23 → 58 MB); canvas ที่ 400% DPR 2 118 → 57 MB (ขอบหน้า 237 → 90 MB); คิวว่างหลัง scroll เร็ว 22–24 ms
  - **พบว่า H2a (commit `becf4f7`) ทำให้ภาพของหน้าที่ไม่ใช่ Letter ผิดตอนเปิดไฟล์** (A4, A5, Legal, A3, แนวนอน: tile ขอบยืดหรือมีแถบขาว) เพราะ cache key ไม่มีขนาดหน้า; H2b แก้แล้วด้วยการใส่ขนาดหน้าใน key; review รอบ 1 ของ H2a ไม่พบเพราะไฟล์เทียบภาพเป็น Letter ทั้งหมด
  - เกณฑ์ที่ **ยังไม่ผ่าน** และย้ายไป H2b.1: render ต่อ tile ≤ 1.1 ผ่านเฉพาะ Letter (A4 100 หน้า 1.16, A4 500 หน้า 1.30, A5 1.14, แนวนอน 1.12); long task ตอน scroll ที่ 400% DPR 2 (8–10 ครั้งต่อทิศ สูงสุด 65–68 ms; ก่อน H2b 2 ครั้ง)
  - Long task ตอนเปิดที่ throttle 6×: Builder พบ 50–59 ms บางรอบ, Reviewer ไม่พบ (0 ทั้งสองฝั่ง) — เป็น React render แรกของ viewer ไม่ใช่งานของ worker; ย้ายไป H3 พร้อม frame style/layout ~230–250 ms ที่ 6×
- งาน:
  1. Tile request manager: หนึ่งคำขอต่อ tile key, ไม่ขอซ้ำเมื่อ component render ใหม่, ผลลัพธ์เข้า cache แล้วค่อยวาด
  2. Worker: priority queue (tile ในจอ > tile ขอบ > thumbnail) และทิ้งคำขอที่ generation เก่ากว่าปัจจุบันก่อน render
  3. เรียก `destroy()` กับ `Pixmap`/`Page` หลังใช้
  4. เพิ่ม action `DOC_PAGE_SIZES` คืนขนาดทุกหน้าในครั้งเดียว
  5. หมุนหน้าใน worker (รวม rotation ใน matrix) ให้ tile อยู่ในพิกัดที่แสดงจริง การคัด tile จึงถูกต้อง; cache key มี rotation
  6. จำกัดขนาด canvas ให้ครอบเฉพาะส่วนที่มองเห็นของหน้า ไม่ใช่ทั้งหน้า
  7. Scroll handler ผ่าน `requestAnimationFrame`, หาหน้าปัจจุบันด้วย binary search
- ไฟล์: `src/app/viewer/tile-scheduler.ts` (ใหม่), `src/app/viewer/PageView.tsx`, `src/app/viewer/tile-cache.ts`, `src/workers/pdf.worker.ts`, `src/workers/request-queue.ts` (ใหม่), `src/shared/protocol.ts`, `src/engine/worker-client.ts`, `src/engine/PdfDocument.ts`, `docs/ADR-002-RENDER-PIPELINE.md` (ใหม่)
- เกณฑ์เสร็จ: render ต่อ tile ≤ 1.1; scroll เร็วจากหน้า 1 ถึง 500 แล้วคิว worker ว่างภายใน 1 วินาทีหลังหยุด; หน้าที่หมุน 90/180/270 ที่ซูม 400% ไม่มีพื้นที่ขาว (pixel test); ซูม 400% ที่ DPR 2 backing store รวม ≤ 256 MB; ไม่มี long task > 50 ms ทั้งระหว่าง scroll, zoom และตอนเปิดไฟล์ 500 หน้า (baseline H0: 128 ms ตอนเปิด; หลัง H1a: 84–123 ms) โดยมี assertion ใน e2e ที่วัด long task ตอนเปิดจริง เพราะ `viewer.spec.ts:75` ไม่จับเฟรม ~55 ms ตอน mount แล้ว; render ต่อ tile ตอนเปิดไฟล์ไม่แบ่งเป็นสองกลุ่มอีก (baseline H0: 1.8 และ 8.0)
- Performance: นี่คือ task หลักด้าน performance ของทั้งโปรเจกต์ ต้องแนบตัวเลขก่อน/หลังใน ADR-002

### H2a.1 เก็บข้อพบจาก review ของ H2a (ทำเป็น commit แรกของงาน H2b แยกจาก commit ของ H2b)
- งาน:
  1. Regression: F1 และ `?` ปิด Help dialog ไม่ได้แล้ว (`PdfViewer.tsx:62`) — ให้ F1/`?` ผ่าน guard เมื่อ dialog ที่เปิดอยู่คือ Help; คีย์ลัดอื่นยังถูกกันขณะ dialog เปิด
  2. Tile ที่ render ล้มเหลวไม่ถูกขอใหม่จนกว่าจะ scroll หรือ zoom (`PageView.tsx` `onError`, `tile-scheduler.ts:211-216`) หน้าที่หยุดนิ่งมีรูขาวค้าง — retry จำกัดครั้ง (เช่น 2 ครั้ง มีหน่วงเวลา) แล้วหยุด ไม่วนไม่สิ้นสุด; ข้อนี้มาจากการอ่านโค้ด ให้ทำซ้ำด้วย test ก่อนแก้
  3. คำขอ tile มี timeout: คำขอที่ worker ไม่ตอบต้องไม่กินช่อง 4 งานพร้อมกันตลอดไป
  4. `stats` ของ scheduler ไม่อยู่ใน production bundle
  5. e2e มี assertion render ต่อ tile ≤ 1.1 ที่ 500 หน้าด้วย
  6. รูปแบบไฟล์ที่ Reviewer ทัก (บรรทัดว่างเกิน, ไม่มี newline ท้ายไฟล์) เฉพาะไฟล์ที่ H2a แตะ
- ไฟล์: `src/app/viewer/PdfViewer.tsx`, `src/app/viewer/tile-scheduler.ts`, `src/app/viewer/PageView.tsx`, `tests/unit/tile-scheduler.test.ts`, `tests/e2e/h0-bugs.metrics.spec.ts`, e2e ของ Help dialog (ไฟล์ที่มีอยู่หรือใหม่)
- เกณฑ์เสร็จ: e2e — F1 เปิดแล้ว F1 ปิด, `?` เปิดแล้ว `?` ปิด, Delete ขณะ Help เปิดจำนวนหน้าไม่เปลี่ยน; unit test — worker ตอบ error ครั้งแรกแล้วสำเร็จครั้งที่สอง tile ถูกวาดโดยไม่ต้อง scroll, error ทุกครั้งหยุดหลังครบจำนวน retry, คำขอที่ไม่ตอบถูกปล่อยช่องหลัง timeout; ทุก test ใหม่ล้มกับโค้ดก่อนแก้ (ระบุในรายงานว่าลองแล้ว); render ต่อ tile ยัง 1.00 ในกรณีปกติ
- Performance: retry และ timeout ไม่สร้าง timer ต่อ tile ที่ไม่อยู่ในคิว; ไม่เพิ่ม render ในกรณีปกติ

### H2b.1 เก็บข้อพบจาก review ของ H2b และแก้ CI ที่ล้ม (งานแยก ทำก่อน H3 + H4)
- ที่มา: REVIEW.md ของ H2a.1 + H2b รอบ 1 (ข้อ S1–S5 และ N1–N3) และ CI run 47505245147 ที่ 3c48a05 ซึ่ง **ล้ม**: `tests/e2e/viewer.spec.ts:75` พบ long task เกิน 50 ms 1 งานระหว่าง scroll เอกสาร 100 หน้าที่ 100% DPR 1 ล้มครบ 3 ครั้ง (รวม retry 2) บน Ubuntu; ที่ a8822ea CI ผ่าน; test อื่น 49 ตัวผ่าน
- งาน:
  0. (CI) ทำซ้ำ long task ของ `viewer.spec.ts:75` ในเครื่องด้วยการหน่วง CPU หรือจำกัดคอร์ แล้วระบุด้วย trace ว่าเป็นงานส่วนใด (คาดว่าเกี่ยวกับการขยับ canvas ของข้อ 4 แต่ต้องวัด ไม่เดา) แก้ที่สาเหตุ ห้ามผ่อน assertion หรือเพิ่ม retry; ให้ข้อความตอน test ล้มแสดงระยะเวลาและเวลาเริ่มของ long task ทุกงาน เพื่อให้ log ของ CI ใช้วินิจฉัยได้
  1. (S1) ไม่ส่งคำขอ tile ของหน้าที่ยังไม่รู้ขนาดจริง (`src/app/state/selectors.ts:21` ใช้ขนาดตั้งต้น 612×792, `src/app/viewer/PageView.tsx:273`, `src/app/state/session-store.ts:277`) — กล่องของหน้ายังแสดงตามขนาดตั้งต้นได้ แต่คำขอ tile เริ่มเมื่อมีขนาดจริงของหน้านั้น; ตัวนับ render ต่อ tile ต้องนับจาก tile ที่ต้องการจริง (หน้า, ตำแหน่ง tile, zoom, DPR, rotation) ไม่ใช่ key ของ worker ที่มีขนาด tile ปน
  2. (S2) e2e กันถอยของภาพสำหรับหน้าที่ไม่ใช่ Letter: A4 แนวตั้ง, A4 แนวนอน, A5 และเอกสารปนขนาด (รวมหน้าที่มี `/Rotate`) เปิดที่ 100% DPR 1 และ 2 แล้วเทียบ canvas กับภาพอ้างอิงที่ประกอบจาก tile ของ MuPDF ใน Node (ต้องตรงทุกพิกเซล)
  3. (S3) เกณฑ์เทียบภาพหน้าหมุน (`tests/e2e/rotation.metrics.spec.ts:23-30`) เพิ่มเกณฑ์ต่อบล็อก 256×256: ค่าเฉลี่ยที่ต่างของแต่ละบล็อก ≤ 3 (ภาพถูกได้สูงสุด 1.7; tile ผิดที่ได้ 27) พร้อม test ของตัวเทียบเองที่ยืนยันว่า tile เดียวที่ผิดที่ถูกจับ
  4. (S4) long task ตอน scroll ที่ 400% DPR 2: วัดหาสาเหตุก่อน (Reviewer วัดการคัดลอก canvas ทับตัวเองได้ 11 ms จึงยังไม่ใช่สาเหตุทั้งหมด) แล้วแก้ ทางที่แนะนำคือแบ่งหน้าเป็นแถบ canvas ตามแถว tile สร้างและทิ้งเมื่อช่วงที่มองเห็นเลื่อน วาด tile จาก cache ลงแถบใหม่ ไม่คัดลอกพิกเซล (`PageView.tsx:189`, `COVER_PAD_ROWS`)
  5. (S5) หน้าที่กว้างกว่าช่องแสดงเลื่อนไปดูด้านซ้ายไม่ได้ (`src/app/viewer/ViewerViewport.tsx:132` `left: 50%` + `translateX(-50%)`; ที่ 400% เสียซ้าย 28% ของหน้า, ที่ 200% เสีย ~67 px; มีตั้งแต่ `51bfa86`) — จัดกึ่งกลางด้วย margin/flex ให้เลื่อนถึงขอบซ้ายและขวาได้
  6. Nit: `answer()` ใน `src/workers/pdf.worker.ts:679` ต้องไม่ทำให้คิวหยุดเมื่อ `postMessage` โยน error (ตอบ error แทนและ drain ต่อ); newline ท้ายไฟล์ของ `PageView.tsx`, `h0-bugs.metrics.spec.ts`, `tile-scheduler.test.ts`, `docs/LOG.md`, `docs/ADR-002-RENDER-PIPELINE.md`; ลบ `DOC_PAGE_SIZE` และ `PdfDocument.pageSize()` ที่ไม่มีผู้เรียกแล้ว
- ไฟล์: `src/app/state/selectors.ts`, `src/app/state/session-store.ts`, `src/app/viewer/PageView.tsx`, `src/app/viewer/ViewerViewport.tsx`, `src/workers/pdf.worker.ts`, `src/shared/protocol.ts`, `src/engine/PdfDocument.ts`, `tests/e2e/rotation.metrics.spec.ts`, `tests/e2e/page-sizes.metrics.spec.ts` (ใหม่), `tests/helpers/*` (ตัวสร้างภาพอ้างอิงและตัวเทียบ), `tests/perf/*`, `docs/ADR-002-RENDER-PIPELINE.md`
- เกณฑ์เสร็จ:
  - CI บน `origin/phase-1h` ผ่าน (Headcode push แล้วตรวจ); ในเครื่อง `viewer.spec.ts` ผ่านเมื่อหน่วง CPU 4× อย่างน้อย 5 รอบติด และมีตัวเลข long task ระหว่าง scroll ที่ 100% DPR 1 เมื่อหน่วง 4× และ 6× เทียบ a8822ea กับ HEAD
  - render ต่อ tile ≤ 1.1 (นับจาก tile ที่ต้องการจริง) กับ Letter, A4, A4 แนวนอน, A5 ที่ 100 และ 500 หน้า DPR 1 และ 2 มี e2e อย่างน้อย A4 และ A4 แนวนอน; e2e นี้ต้องล้มกับ 3c48a05
  - e2e ภาพของข้อ 2 ล้มกับ a8822ea และผ่านกับ HEAD
  - ภาพทุกสถานการณ์เดิมยังถูกต้อง (หมุน, scroll, zoom, resize) หลังเปลี่ยนโครง canvas
  - scroll ที่ 400% DPR 2 (ล้อเมาส์ 60 ครั้งลงและ 60 ครั้งขึ้น, CPU ปกติ, 3 รอบ): เป้าคือไม่มี long task เกิน 50 ms; ขั้นต่ำคือไม่แย่กว่า a8822ea (2 ครั้งต่อทิศ) ถ้าไม่ถึงเป้าให้รายงานตัวเลขและสาเหตุที่วัดได้ ห้ามปรับเกณฑ์; DPR 1 และ zoom อื่นยังเป็น 0
  - backing store ที่ 400% DPR 2 ยัง ≤ 256 MB และไม่มีแถบขาวหรือภาพกระโดด
  - e2e: ที่ zoom 200% และ 400% เลื่อนแนวนอนถึง x = 0 ของหน้าและถึงขอบขวาได้; หน้าที่แคบกว่าช่องแสดงยังอยู่กึ่งกลาง; ตำแหน่ง scroll แนวตั้งไม่กระโดดเมื่อ zoom
  - unit test: `postMessage` ที่โยน error ไม่ทำให้คำขอถัดไปค้าง
- Performance: ตารางก่อน/หลังใน ADR-002 (ก่อน = 3c48a05): render ต่อ tile ตามขนาดหน้า, เวลาหน้าแรกครบของ A4 100/500 หน้า, long task ตอน scroll ที่ 400% DPR 1 และ 2, backing store, จำนวน canvas ต่อหน้า

### H3 หน่วยความจำและวงจรชีวิต
- งาน: ปิดเอกสารเมื่อ session จบและเมื่อเอกสารถูกลบจนไม่เหลือใน undo history; `DOC_CLOSE` เรียก `destroy()` กับ `PDFDocument` (ตอนนี้ปล่อยให้ GC); thumbnail cache เป็น LRU มีเพดานและ `close()` bitmap; เพดานรวมทุกไฟล์; แจ้งเตือนเมื่อไฟล์ใหญ่เกิน; หาสาเหตุของงานตอน viewer ขึ้นจอที่ CPU 6× ด้วยการตัดทีละส่วน (React render แรก 50–59 ms บางรอบ และ frame style/layout ~230–250 ms ซึ่ง `InlineNode::ShapeText` ใช้ ~52 ms; DOM ~122 node; ที่ CPU ปกติ 34 ms) แก้เมื่อสาเหตุชัดและแก้ได้เล็ก ไม่เช่นนั้นบันทึกผลวัดใน ADR-002; วัด long task ตอนหมุนหน้าที่ 400% DPR 2 (ภาพชั่วคราววาดแถบเก่าทุกแถบลงแถบใหม่ทุกแถบ, Reviewer N3 ของ H2b.1) และลดให้วาดเฉพาะแถบที่ทับกันถ้าเกิน 50 ms
- ไฟล์: `src/app/viewer/ThumbnailSidebar.tsx`, `src/app/viewer/tile-cache.ts`, `src/app/state/session-store.ts`, `src/workers/pdf.worker.ts`, `src/shared/errors.ts`
- เกณฑ์เสร็จ: unit test เปิด-ปิด 20 รอบ จำนวนเอกสารใน worker กลับเป็น 0; thumbnail cache ไม่เกินเพดานกับไฟล์ 2,000 หน้า; เปิดไฟล์รวมเกิน 400 MB ได้ข้อความเตือน ไม่ crash
- Performance: วัด heap ของ worker ก่อน/หลังปิดเอกสาร

### H4 ข้อผิดพลาดและ UX
- งาน: toast แจ้งเมื่อ merge/export/split ล้มเหลว พร้อมสาเหตุ; ชื่อไฟล์ export ตั้งจากชื่อไฟล์ต้นทาง; คำเตือน outline ใช้ชื่อไฟล์แทน id ภายใน; ย้ายข้อความ hard-code ใน `App.tsx` เข้า i18n; ปุ่ม Delete/Backspace ทำงานเฉพาะเมื่อ focus อยู่ใน viewer หรือ sidebar; export เมื่อไม่เหลือหน้าแจ้งผู้ใช้; แจ้งผู้ใช้เมื่อ export/split ถูกยกเลิกเพราะเปิดไฟล์อื่น (เช่น "ยกเลิกการส่งออกของ «ชื่อไฟล์» เพราะคุณเปิดไฟล์อื่น") โดยไม่กันการเปิดไฟล์ใหม่; error banner มีปุ่มปิด; Split dialog และ Help dialog กด Escape ปิดได้ มี focus trap และคืน focus (ใช้ตัวช่วยเดียวกับ dialog รหัสผ่าน)
- ไฟล์: `src/app/App.tsx`, `src/app/viewer/PdfViewer.tsx`, `src/app/viewer/SplitDialog.tsx`, `src/workers/pdf.worker.ts`, `src/app/i18n/*.ts`
- เกณฑ์เสร็จ: e2e merge ไฟล์เสีย → เห็น toast ข้อผิดพลาด; unit test i18n ยืนยันไม่มีข้อความไทย/อังกฤษ hard-code ใน `src/app/**/*.tsx`; export ไฟล์ `รายงาน.pdf` ได้ชื่อเริ่มต้น `รายงาน_แก้ไข.pdf`

### H5 PWA, offline และความปลอดภัยพื้นฐาน
- งาน: เพิ่มไอคอน `pwa-192.png`/`pwa-512.png`; runtime caching แบบ CacheFirst สำหรับ `.wasm`; ปุ่ม demo และตัวสร้าง PDF ทดสอบใช้ได้เฉพาะ `import.meta.env.DEV` และไม่ import จาก `tests/`; เรียก `disableJS()` ทุกครั้งที่เปิดเอกสาร; เพิ่ม Content-Security-Policy ใน `public/_headers`
- ไฟล์: `vite.config.ts`, `public/pwa-192.png`, `public/pwa-512.png`, `public/_headers`, `src/app/App.tsx`, `src/dev/synthetic-pdf.ts` (ย้าย), `src/workers/pdf.worker.ts`, `tests/e2e/offline.spec.ts` (ใหม่)
- เกณฑ์เสร็จ: e2e โหลดครั้งแรก → ตัดเครือข่าย → reload → เปิดและ export PDF ได้; production bundle ไม่มีโค้ดจาก `tests/`; e2e ยืนยันไม่มีคำขอออกนอก origin
- Performance: WASM 10.4 MB cache ตอนใช้ครั้งแรก ไม่ precache ตอนติดตั้ง

### H6 เอกสารและโค้ดค้าง
- งาน: ทำ R7a (แก้ถ้อยคำ "no analytics" ใน `docs/BRIEF.md` ตามหัวข้อ 8.1); แก้ `docs/CONTRACTS/*.md` ให้ตรง `src/shared/protocol.ts`; ติ๊ก `docs/TASKS.md`; แก้ลิงก์ `D:/_Projects/ALLPDF` ใน `docs/LOG.md` เป็น path สัมพัทธ์; ย้าย spike (`mupdf.worker.ts`, `roundtrip.worker.ts`, `shared/types.ts`) ไป `tests/fixtures` หรือลบ; จัดรูปแบบทั้ง repo ด้วย prettier ใน commit เดียวที่ไม่มีการแก้อื่นปน (ล้ม 84 ไฟล์ตั้งแต่ `phase-1`, 115 ไฟล์ที่ a8822ea) แล้วเพิ่ม `prettier --check` ใน `pnpm check` และ `ci.yml`
- เกณฑ์เสร็จ: `prettier --check .` ผ่าน และ CI เรียกใช้; ไม่มีชื่อ field ใน CONTRACTS ที่ไม่มีใน `protocol.ts`; `pnpm check` ผ่าน

### H7 Thai test corpus
- งาน: script สร้าง PDF ทดสอบแบบ synthetic: font ไทยฝังแบบ subset, font ไม่ฝัง, ToUnicode เสีย/ไม่มี, glyph ใน PUA (U+F700–F71A), หน้าสแกน (ภาพจากข้อความที่รู้คำตอบ), ฟอร์ม, annotation, ติดรหัส, ขนาดหน้าผสม, 2,000 หน้า
- ไฟล์: `scripts/build-corpus.ts` (ใหม่), `test-corpus/public/*`, `test-corpus/public/MANIFEST.json` (ใหม่: ที่มา, license, ข้อความคำตอบ)
- เกณฑ์เสร็จ: รัน script ซ้ำได้ผลไฟล์เดิม (deterministic); ทุกไฟล์มีรายการใน MANIFEST

**ประตูออก Phase 1H:** เป้า performance รวมในหัวข้อ 2 ผ่านกับ corpus ที่มีเนื้อหา, ไม่มีบั๊กค้างจากรายการตรวจ, offline ใช้ได้

---

## 4. Phase 1.5 — Thai text foundation

เป้าหมาย: เขียนและอ่านข้อความไทยใน PDF ได้ถูกต้อง เป็นฐานของ Phase 2–4
Branch: `phase-1.5` · ขึ้นกับ: 1H

### T0 Spike: เขียน glyph ที่ shape แล้วลง PDF (ADR-003)
- งาน: ทดลอง 2 ทาง — (ก) `addFont` แบบ Identity-H + เขียน content stream เอง + ToUnicode/ActualText (ข) `Text.showGlyph(font, trm, gid, uni)` ผ่าน device ที่เขียน PDF เลือกทางที่ round-trip ได้
- ไฟล์: `tests/unit/thai-write-spike.test.ts` (ใหม่), `docs/ADR-003-THAI-TEXT-WRITING.md` (ใหม่)
- เกณฑ์เสร็จ: ข้อความ `ที่นี่ น้ำ ผู้ ปิ่น กตัญญู ฏิ ฐู ป้ำ` เขียนลง PDF แล้ว (1) ภาพ render จาก MuPDF และ pdf.js ต่างจากภาพอ้างอิงของ HarfBuzz ไม่เกิน 0.5% (2) ข้อความที่ดึงออกมาเท่ากับต้นฉบับหลัง NFC ทุกตัวอักษร

### T1 Font manager
- งาน: เพิ่ม Noto Sans Thai และ Sarabun (ไฟล์เต็ม, OFL พร้อมไฟล์ license); โหลดเมื่อใช้ เก็บใน Cache API; registry ระบุ family/weight/style; ตั้ง fallback font สำหรับ render PDF ที่ไม่ฝัง font ไทย
- ไฟล์: `public/fonts/*`, `src/thai/font-manager.ts` (ใหม่), `src/storage/asset-cache.ts` (ใหม่), `src/workers/pdf.worker.ts`
- เกณฑ์เสร็จ: PDF ใน corpus ที่ไม่ฝัง font ไทย render อ่านออก (ไม่เป็นกล่อง); โหลด font ครั้งที่สองไม่มีคำขอเครือข่าย; font ไม่อยู่ใน precache
- Performance: โหลด font แบบ stream เข้า worker ด้วย transfer ไม่ copy

### T2 Shaping service
- งาน: รัน `harfbuzzjs` ใน worker; API `shape(text, fontId, size, features)` คืน glyph run (gid, cluster, advance, offset); แบ่ง run ตาม script (ไทย/ละติน/ตัวเลข) และ font fallback; แผนที่ cluster → Unicode
- ไฟล์: `src/thai/shaper.ts` (ใหม่), `src/workers/shaping.worker.ts` (ใหม่), `src/shared/protocol.ts`, `tests/unit/thai-shaping.test.ts` (ใหม่)
- เกณฑ์เสร็จ: golden test ≥ 50 คำ (สระบน-ล่าง, วรรณยุกต์ซ้อน, สระอำ, ฏ ฐ ญ ที่มีสระล่าง, ไทยปนอังกฤษ) ตรงกับผลอ้างอิง; ไม่รันบน main thread
- Performance: cache ผล shape ตาม (font, size, text) แบบ LRU; เป้า ≥ 50,000 ตัวอักษร/วินาที (ค่าเสนอ)

### T3 ตัดคำและตัดบรรทัด
- งาน: ตัดคำด้วย `Intl.Segmenter('th')`; ตัดบรรทัดตามความกว้างจาก advance จริง; ไม่ตัดกลาง cluster; รองรับ ZWSP; ตรวจความสามารถของ browser และมี fallback (ตัดตาม cluster) พร้อมคำเตือน
- ไฟล์: `src/thai/segmenter.ts` (ใหม่), `src/thai/line-breaker.ts` (ใหม่), `tests/unit/thai-linebreak.test.ts` (ใหม่)
- เกณฑ์เสร็จ: ย่อหน้าไทย 20 ชุดตัดบรรทัดโดยไม่มีบรรทัดที่ขึ้นต้นด้วยสระ/วรรณยุกต์ และไม่มีบรรทัดล้นกรอบ

### T4 Thai normalization
- งาน: ฟังก์ชัน NFC + จัดลำดับสระ/วรรณยุกต์ + จัดการสระอำ ใช้ร่วมกับ search, CER, ToUnicode repair
- ไฟล์: `src/thai/normalize.ts` (ใหม่), `tests/unit/thai-normalize.test.ts` (ใหม่)
- เกณฑ์เสร็จ: idempotent (รันสองครั้งได้ผลเดิม); ชุดทดสอบลำดับผิด ≥ 30 กรณี normalize ได้ตรงคำตอบ

### T5 เขียนกล่องข้อความลง PDF
- งาน: action `PAGE_INSERT_TEXT` (rect, text, font, size, color, align, line height) ใช้ T2+T3 แล้วเขียนตามวิธีของ ADR-003; ฝัง font เต็ม; คืน bbox จริง
- ไฟล์: `src/workers/pdf.worker.ts`, `src/thai/pdf-text-writer.ts` (ใหม่), `src/shared/protocol.ts`, `src/engine/PdfDocument.ts`, `tests/unit/thai-insert-roundtrip.test.ts` (ใหม่)
- เกณฑ์เสร็จ: round-trip ผ่านทั้ง engine ของเราและ pdf.js; ข้อความที่ดึงออกตรงต้นฉบับหลัง normalize; ใส่ข้อความเดิมซ้ำ 100 กล่อง font ถูกฝังครั้งเดียว
- Performance: ขนาดไฟล์เพิ่มไม่เกินขนาด font + 5% ต่อ font หนึ่งตัว

### T6 ชั้นข้อความใน viewer: เลือก คัดลอก ค้นหา
- งาน: action `PAGE_TEXT` คืน StructuredText (บรรทัด, คำ, quad); overlay สำหรับเลือกและคัดลอก; ค้นหาทั้งเอกสารแบบ normalize ไทย พร้อม highlight และปุ่มถัดไป/ก่อนหน้า
- ไฟล์: `src/app/viewer/TextLayer.tsx` (ใหม่), `src/app/viewer/SearchBar.tsx` (ใหม่), `src/engine/search.ts` (ใหม่), `src/workers/pdf.worker.ts`, `src/shared/protocol.ts`
- เกณฑ์เสร็จ: ค้นคำไทยในไฟล์ 500 หน้าพบครบตามจำนวนใน MANIFEST; คัดลอกข้อความไทยได้ถูกลำดับ; สร้างชั้นข้อความเฉพาะหน้าที่มองเห็น
- Performance: ค้นหาแบบ incremental ทีละหน้าใน worker ยกเลิกได้; ผลแรกภายใน 300 ms (ค่าเสนอ)

### T7 ตรวจและซ่อม ToUnicode
- งาน: ให้คะแนนความน่าเชื่อถือของชั้นข้อความต่อหน้า (สัดส่วน PUA, U+FFFD, ไม่มี ToUnicode, ลำดับอักษรไทยที่เป็นไปไม่ได้); ตาราง remap PUA ไทยของ font เก่า → Unicode มาตรฐาน; เขียน ToUnicode CMap ใหม่; หน้าที่ซ่อมไม่ได้ติดธง "ต้อง OCR"
- ไฟล์: `src/thai/tounicode-diagnose.ts` (ใหม่), `src/thai/pua-map.ts` (ใหม่), `src/thai/tounicode-repair.ts` (ใหม่), `src/workers/pdf.worker.ts`, `src/app/viewer/TextHealthBadge.tsx` (ใหม่)
- เกณฑ์เสร็จ: ไฟล์ PUA ใน corpus หลังซ่อม ข้อความที่ดึงออกตรงคำตอบ ≥ 99% ของตัวอักษร; ไฟล์ปกติไม่ถูกแก้ (byte ของ font object เดิม); ไฟล์ที่ซ่อมไม่ได้ถูกติดธงครบ
- Performance: วิเคราะห์ต่อ font ไม่ใช่ต่อหน้า; cache ผลตาม font object

**ประตูออก Phase 1.5:** T0 round-trip ผ่าน, ค้นหา/คัดลอกไทยใช้ได้, corpus ToUnicode ผ่านเกณฑ์

---

## 5. Phase 2 — Annotation, ลายเซ็น, ฟอร์ม, Redaction

เป้าหมาย: แก้ไขเนื้อหาบนหน้า PDF ได้ และ redaction ลบเนื้อหาจริง
Branch: `phase-2` · ขึ้นกับ: 1H, 1.5 (T5, T6)

### A0 สถาปัตยกรรมการแก้เนื้อหา (ADR-004)
- ข้อบังคับจาก review ของ H2b: cache key ของ tile ต้องมีเลขรุ่นของเนื้อหาหน้าเมื่อหน้าแก้เนื้อหาได้ มิฉะนั้นจะแสดง tile เก่า; UI ที่แสดง error ตามรหัสต้องตรวจ `stale` ก่อน
- งาน: เปิด journal ของ MuPDF ต่อเอกสาร; command ชนิดใหม่ `ContentEditCommand` (เรียก worker, undo/redo ผ่าน journal); `pageVersion` ต่อหน้าเพื่อ invalidate tile และ thumbnail; กลุ่ม action `ANNOT_*`, `FORM_*`, `REDACT_*`; export รวมผลแก้ไขเข้ากับ page list
- ไฟล์: `src/engine/page-model/commands.ts`, `src/engine/page-model/CommandManager.ts`, `src/engine/content-edit/*` (ใหม่), `src/workers/pdf.worker.ts`, `src/shared/protocol.ts`, `docs/ADR-004-CONTENT-EDIT.md` (ใหม่)
- เกณฑ์เสร็จ: unit test สลับ command หน้า (หมุน/ลบ/ย้าย) กับ command เนื้อหา 200 ขั้นแบบสุ่ม แล้ว undo ทั้งหมด → ภาพทุกหน้าตรงต้นฉบับ; redo ทั้งหมด → ตรงสถานะสุดท้าย
- Performance: หลังแก้ render ใหม่เฉพาะ tile ของหน้าที่เปลี่ยน

### A1 Overlay และเครื่องมือ pointer
- งาน: ชั้น overlay ต่อหน้า; แปลงพิกัด CSS px ↔ PDF point รวม zoom, DPR, rotation; hit test, กรอบเลือก, handle ย้าย/ปรับขนาด; รองรับ mouse, touch, pen
- ไฟล์: `src/app/tools/overlay/*` (ใหม่), `src/app/tools/coords.ts` (ใหม่), `src/app/viewer/PageView.tsx`
- เกณฑ์เสร็จ: unit test แปลงพิกัดไป-กลับคลาดเคลื่อน < 0.01 pt ทุก rotation; ลากบนจอสัมผัสไม่ทำให้หน้าเลื่อน
- Performance: วาดระหว่างลากบน overlay ฝั่ง main thread เท่านั้น ส่งเข้า worker เมื่อปล่อย

### A2 เครื่องมือ annotation
- งาน: highlight/underline/strikeout (ใช้ quad จาก T6), ink, สี่เหลี่ยม/วงรี/เส้น/ลูกศร, กล่องข้อความ (FreeText — สร้าง appearance เองด้วย T5 เพื่อให้ไทย shape ถูก), โน้ต; แผงตั้งค่าสี/ความหนา/ความทึบ; รายการ annotation ใน sidebar; อ่านและแก้ annotation เดิมในไฟล์
- ไฟล์: `src/app/tools/annotations/*` (ใหม่), `src/engine/content-edit/annotations.ts` (ใหม่), `src/workers/pdf.worker.ts`, `src/app/i18n/*.ts`
- เกณฑ์เสร็จ: แต่ละชนิด round-trip แล้ว pdf.js อ่านชนิดและตำแหน่งได้ตรง; FreeText ไทยแสดงถูกทั้งสอง viewer; undo/redo ครบ
- Performance: ink 5,000 จุดไม่ทำให้ frame ตก (ลดจุดก่อนบันทึก)

### A3 ลายเซ็นแบบภาพ
- งาน: วาด / พิมพ์ชื่อ (font ไทย) / อัปโหลดรูป (ลบพื้นหลังขาว) → วางเป็น Stamp ด้วย `setStampImage`; เลือกเก็บลายเซ็นใน IndexedDB ได้ (ค่าเริ่มต้นไม่เก็บ) และลบได้; ตัวเลือก flatten ตอน export
- ไฟล์: `src/app/tools/signature/*` (ใหม่), `src/storage/signature-store.ts` (ใหม่), `src/engine/content-edit/stamp.ts` (ใหม่)
- เกณฑ์เสร็จ: round-trip เห็นลายเซ็นใน pdf.js; ลบลายเซ็นที่เก็บแล้ว IndexedDB ว่าง; UI ระบุชัดว่าเป็นลายเซ็นภาพ ไม่ใช่ลายเซ็นดิจิทัล
- หมายเหตุ: ลายเซ็นดิจิทัล (PKCS#7/PAdES) อยู่นอกขอบเขต เพราะ MuPDF.js 1.28.1 ไม่มี API — ดูหัวข้อ 11

### A4 กรอกฟอร์ม
- งาน: อ่าน widget; กรอก text (ไทย shape ถูกใน appearance), checkbox, radio, list/combo; ลำดับ Tab; เคารพ max length/comb/read-only; reset; flatten ด้วย `bake(false, true)`; เตือนเมื่อฟอร์มมี JavaScript (ปิดไว้ ช่องคำนวณจะไม่อัปเดต)
- ไฟล์: `src/app/tools/forms/*` (ใหม่), `src/engine/content-edit/forms.ts` (ใหม่), `src/workers/pdf.worker.ts`
- เกณฑ์เสร็จ: ฟอร์มใน corpus กรอกครบทุกชนิด round-trip แล้วค่าตรง; หลัง flatten ไม่มี widget เหลือและภาพเหมือนเดิม
- Performance: input เป็น HTML บน overlay; เขียนลง worker เมื่อ blur ไม่ใช่ทุกปุ่มกด

### A5 Redaction
- งาน: ทำเครื่องหมายด้วยการลากกรอบ, เลือกข้อความ, หรือค้นหาแล้วเลือกทั้งหมด → preview → ยืนยัน → `applyRedactions` (ลบข้อความ, ลบ pixel ของภาพในกรอบ, ลบ line art ที่ถูกแตะ); ตัวเลือกล้าง metadata, outline, ไฟล์แนบ, annotation; export แบบเขียนใหม่ทั้งไฟล์พร้อม garbage collection ห้าม incremental save
- ไฟล์: `src/app/tools/redaction/*` (ใหม่), `src/engine/content-edit/redaction.ts` (ใหม่), `src/workers/pdf.worker.ts`, `tests/unit/redaction-verify.test.ts` (ใหม่)
- เกณฑ์เสร็จ: หลัง redact และ export — (1) ดึงข้อความด้วย MuPDF และ pdf.js ไม่พบคำที่ลบ (2) ค้น byte ดิบของไฟล์หลัง decompress ทุก stream ไม่พบคำที่ลบ (3) pixel ของภาพในกรอบถูกแทน (4) ไม่มี object เก่าค้างในไฟล์
- Performance: apply ทีละหน้าพร้อม progress และยกเลิกได้

### A6 Export รวมผลแก้ไข
- งาน: export จากเอกสารที่แก้แล้ว + page list; ตัวเลือก flatten annotation/ฟอร์ม; `subsetFonts` เป็นตัวเลือก; คำเตือนเมื่อมีสิ่งที่ถูกตัด
- ไฟล์: `src/workers/pdf.worker.ts`, `src/engine/export/*`, `src/app/viewer/ExportDialog.tsx` (ใหม่)
- เกณฑ์เสร็จ: round-trip รวม merge + หมุน + annotation + ฟอร์ม + redaction ในไฟล์เดียวผ่าน

**ประตูออก Phase 2:** test ยืนยัน redaction ผ่านทั้ง 4 ข้อ, undo/redo ผสม 200 ขั้นผ่าน

---

## 6. Phase 3 — Thai OCR → Searchable PDF

เป้าหมาย: PDF สแกนหรือชั้นข้อความเสีย ค้นหาและคัดลอกภาษาไทยได้
Branch: `phase-3` · ขึ้นกับ: 1.5 (T4, T5, T7)

### O0 Benchmark และเลือก engine (ADR-005)
- งาน: harness วัด Character Error Rate หลัง normalize (T4), เวลา/หน้า, ขนาด model, หน่วยความจำ; ผู้เข้าแข่งขัน: Tesseract WASM (`tha`, `tha+eng`, model fast/best) และ ONNX (`onnxruntime-web`) ; ชุดทดสอบ: ภาพ synthetic จากข้อความที่รู้คำตอบ หลาย font ขนาด และระดับความเสียหาย (เอียง, เบลอ, noise, ความละเอียดต่ำ)
- ไฟล์: `tests/ocr-bench/*` (ใหม่), `docs/ADR-005-OCR-ENGINE.md` (ใหม่)
- เกณฑ์เสร็จ: ตารางผลครบทุก engine ใน ADR; เลือก engine หลักพร้อมเหตุผล; กำหนดเกณฑ์ CER สำหรับ O6 จากผลจริง

### O1 Model manager
- งาน: ดาวน์โหลด model เมื่อผู้ใช้สั่ง พร้อม progress; เก็บใน Cache API/IndexedDB; ตรวจ hash; จัดการ quota เต็ม; หน้า UI ดูขนาดและลบ model; ไฟล์ model อยู่ origin เดียวกัน ไม่ใช้ CDN
- ไฟล์: `src/ocr/model-manager.ts` (ใหม่), `src/storage/asset-cache.ts`, `src/app/settings/ModelsPanel.tsx` (ใหม่), `public/models/*`, `vite.config.ts`
- เกณฑ์เสร็จ: ใช้ครั้งที่สองแบบ offline ได้; hash ผิดถูกปฏิเสธ; model ไม่อยู่ใน precache
- Performance: ดาวน์โหลดแบบ stream ไม่ถือทั้งไฟล์ซ้ำสองชุดใน memory

### O2 Image preprocessing (WASM SIMD)
- งาน: grayscale, deskew, binarization แบบ adaptive, ลด noise, ปรับเป็น ~300 DPI; โค้ดแบบ branchless เข้าถึงแบบ row-major/tile; fallback เมื่อไม่มี SIMD; เลือก toolchain (ADR-006)
- ไฟล์: `src/ocr/preprocess/*` (ใหม่), `src/workers/ocr.worker.ts` (ใหม่), `docs/ADR-006-WASM-TOOLCHAIN.md` (ใหม่)
- เกณฑ์เสร็จ: deskew ภาพเอียง ±10° เหลือคลาดเคลื่อน < 0.5°; ผลตรงกับ implementation อ้างอิงแบบ scalar; CER หลัง preprocess ไม่แย่กว่าไม่ทำ บนทุกชุดใน O0
- Performance: หน้า A4 300 DPI (~8.7 ล้าน pixel) preprocess < 300 ms บนเครื่องอ้างอิง (ค่าเสนอ)

### O3 OCR worker pool
- งาน: pool ขนาด ≤ `navigator.hardwareConcurrency - 1` และจำกัดตามหน่วยความจำ; คิวงานต่อหน้า; progress, หยุดชั่วคราว, ยกเลิก; document worker render หน้า → transfer pixel → OCR worker
- ไฟล์: `src/ocr/pool.ts` (ใหม่), `src/ocr/ocr-service.ts` (ใหม่), `src/workers/ocr.worker.ts`, `src/shared/protocol.ts`
- เกณฑ์เสร็จ: OCR 50 หน้า main thread ไม่มี long task > 50 ms; ยกเลิกแล้ว worker หยุดภายใน 1 วินาที; ผลไม่ขึ้นกับจำนวน worker
- Performance: ไม่ถือภาพเกินจำนวน worker + 1 หน้าในเวลาเดียวกัน

### O4 เขียน searchable PDF
- งาน: วางข้อความ invisible (text render mode 3) ตาม bbox ของคำ/บรรทัด ปรับ scale แนวนอนให้พอดี; ฝัง font และ ToUnicode ถูกต้อง (ใช้ T5); หน้าสแกน: เพิ่มชั้นข้อความ; หน้าที่ชั้นข้อความเสีย: เลือกวิธีใน ADR-005 ภาคผนวก (เพิ่มชั้นทับ หรือแปลงหน้าเป็นภาพแล้วเพิ่มชั้น)
- ไฟล์: `src/ocr/searchable-pdf.ts` (ใหม่), `src/workers/pdf.worker.ts`, `src/thai/pdf-text-writer.ts`
- เกณฑ์เสร็จ: ค้นและคัดลอกข้อความไทยได้ใน engine ของเราและ pdf.js; highlight ผลค้นทับคำบนภาพคลาดเคลื่อนไม่เกิน 10% ของความสูงบรรทัด; ภาพหน้าไม่เปลี่ยน (pixel diff 0)
- Performance: ขนาดไฟล์เพิ่ม ≤ 5% + font

### O5 UI ของ OCR
- งาน: dialog เลือกช่วงหน้า/ภาษา/คุณภาพ; แสดงความคืบหน้าต่อหน้า; มุมมองตรวจผลพร้อมคำที่ความมั่นใจต่ำ; ปุ่ม "OCR หน้าที่ติดธง" จาก T7
- ไฟล์: `src/app/tools/ocr/*` (ใหม่), `src/app/i18n/*.ts`
- เกณฑ์เสร็จ: e2e OCR ไฟล์สแกน 3 หน้า → ค้นคำไทยพบ; ปิด dialog ระหว่างทำแล้วงานถูกยกเลิก

### O6 ตรวจรับ
- เกณฑ์เสร็จ: CER เฉลี่ยบน corpus ผ่านเกณฑ์ที่กำหนดใน ADR-005; round-trip ทั้งชุดผ่าน; บันทึกผลใน `docs/LOG.md`

**ประตูออก Phase 3:** O6 ผ่าน และใช้ OCR แบบ offline ได้หลังดาวน์โหลด model

---

## 7. Phase 4 — แก้ข้อความเดิมใน PDF

เป้าหมาย: คลิกข้อความเดิมแล้วแก้ได้ โดยลบ run เก่าจริงและใส่ข้อความใหม่ที่ shape ถูก
Branch: `phase-4` · ขึ้นกับ: 1.5, 2 (A0, A5)

### E0 Spike และขอบเขต (ADR-007)
- งาน: จับคู่ StructuredText (font, ขนาด, สี, baseline, quad) กับตำแหน่งบนหน้า; ระบุกรณีที่รองรับ (บรรทัดเดียว, บล็อกย่อหน้า) และไม่รองรับ (ข้อความหมุน, ข้อความบน path, ข้อความในภาพ → ชี้ไป OCR)
- เกณฑ์เสร็จ: ADR ระบุขอบเขตและข้อจำกัดที่จะแจ้งผู้ใช้

### E1 เลือกและแก้ข้อความ
- งาน: คลิกข้อความ → กล่องแก้ไขตรงตำแหน่งเดิมด้วยขนาด/สีเดิม; เลือกระดับบรรทัดหรือย่อหน้า
- ไฟล์: `src/app/tools/text-edit/*` (ใหม่), `src/engine/content-edit/text-edit.ts` (ใหม่)
- เกณฑ์เสร็จ: กล่องแก้ไขซ้อนทับข้อความเดิมคลาดเคลื่อน ≤ 1 px ที่ซูม 100%

### E2 แทนที่ข้อความ
- งาน: redact run เดิมเฉพาะข้อความ (ไม่แตะภาพและ line art) → ใส่ข้อความใหม่ที่ baseline เดิมด้วย font เต็ม (T5); จับคู่ font (มี/ไม่มีเชิง, หนา/เอียง) กับ Sarabun/Noto Sans Thai; ข้อความยาวเกิน: ตัดบรรทัดในกรอบ, ย่อ, หรือเตือน
- ไฟล์: `src/workers/pdf.worker.ts`, `src/engine/content-edit/text-edit.ts`, `src/thai/font-match.ts` (ใหม่)
- เกณฑ์เสร็จ: หลังแก้ ข้อความเก่าไม่พบทั้งในการดึงข้อความและ byte ดิบ; ข้อความใหม่ round-trip ถูก; พื้นที่นอกกรอบที่แก้ pixel diff 0
- Performance: แก้หนึ่งบรรทัดแล้วเห็นผลภายใน 200 ms (ค่าเสนอ)

### E3 พื้นหลังและรายละเอียด
- งาน: ข้อความบนพื้นสี/ลาย — คงพื้นหลังเดิม; รักษาระยะบรรทัด; undo/redo ผ่าน A0
- เกณฑ์เสร็จ: กรณีพื้นสีใน corpus ไม่มีกรอบขาวหลังแก้

**ประตูออก Phase 4:** round-trip ครบทุกกรณีที่ ADR-007 ระบุว่ารองรับ

---

## 8. Phase 5 — Release 1.0

Branch: `release-1.0` · ขึ้นกับ: ทุก phase ก่อนหน้า (R1–R3 เริ่มคู่ขนานได้ตั้งแต่จบ 1H)

| Task | งาน | เกณฑ์เสร็จ |
|---|---|---|
| R1 Deploy | Cloudflare Pages + `_headers` (COOP/COEP/CSP), preview ต่อ PR, deploy จาก `main` | เว็บจริง `crossOriginIsolated === true`; e2e รันกับ URL preview ผ่าน |
| R2 PWA | ใช้ offline ได้ทุกฟีเจอร์หลัง cache, แจ้งเมื่อมีเวอร์ชันใหม่, เปิด `.pdf` จากระบบด้วย file handler | ติดตั้งได้; อัปเดตโดยไม่เสียงานค้าง |
| R3 Security | CSP เข้ม (`connect-src 'self'`), ตรวจ dependency, หน้า license + ลิงก์ source (AGPL) | e2e คำขอออกนอก origin = 0 ทุกฟีเจอร์; ไม่มีช่องโหว่ระดับ high |
| R4 Performance | แยก chunk ต่อฟีเจอร์, ตรวจงบ bundle ใน CI, ทดสอบหน่วยความจำบนมือถือ | เป้าในหัวข้อ 2 ผ่านใน CI |
| R5 Accessibility + browser | ใช้คีย์บอร์ดได้ครบ, ARIA, contrast; Playwright บน Chromium, Firefox, WebKit | ไม่มีข้อผิดพลาดระดับ serious จาก axe; test หลักผ่าน 3 browser |
| R6 เอกสาร | คู่มือผู้ใช้ไทย/อังกฤษ, ARCHITECTURE ฉบับจริง, CHANGELOG, tag `v1.0.0` | เอกสารตรงกับโค้ด |
| R7 Traffic สำหรับ portfolio | ดูหัวข้อ 8.1 (ผู้ใช้อนุมัติระดับ 1+2 เมื่อ 2026-12-05) | ดูหัวข้อ 8.1 |

หมายเหตุ: GitHub Pages ตั้ง header เองไม่ได้ จึงเสนอ Cloudflare Pages เป็นหลัก

### 8.1 R7 — Traffic สำหรับ portfolio (อนุมัติ: ระดับ 1 + 2)

ลำดับ: R7a ทำใน H6 · R7b ทำพร้อม R1 หลังจบ 1H · R7c หลัง H1 และ R1 · R7d หลัง R7c — ทำคู่ขนานกับ Phase 1.5 ได้
หลักที่ห้ามละเมิด: ไฟล์ PDF, ชื่อไฟล์ และเนื้อหา ไม่ถูกส่งออกจากเครื่องในทุกกรณี; ไม่มี cookie; ไม่มีตัวระบุผู้ใช้; ไม่มีคำขอออกนอก origin

#### R7a ข้อกำหนดและถ้อยคำ
- งาน: แก้ `docs/BRIEF.md` จาก "No accounts, no analytics" เป็น "No accounts. ไม่มีการติดตามรายบุคคล เก็บเฉพาะจำนวนการเข้าชมและจำนวนการใช้ฟีเจอร์แบบรวม ไม่ระบุตัวตน ปิดได้"; `README.md` แก้เมื่อ R7c ใช้งานจริงเท่านั้น
- ไฟล์: `docs/BRIEF.md`, `docs/ARCHITECTURE.md`, `README.md`
- เกณฑ์เสร็จ: ไม่มีข้อความใดในเอกสารที่อ้างว่า "zero telemetry" หลัง R7c เปิดใช้

#### R7b ระดับ 1 — สถิติจาก edge ของ Cloudflare
- งาน: deploy บน Cloudflare Pages ด้วยโดเมนของผู้ใช้ที่ผ่าน proxy ของ Cloudflare; ไม่เพิ่ม script ใดในหน้าเว็บ; เขียนวิธีอ่านตัวเลขใน dashboard
- ไฟล์: `docs/ANALYTICS.md` (ใหม่), `public/_headers`
- เกณฑ์เสร็จ: HTML ที่ deploy ไม่มี script จากโดเมนอื่น; ผู้ใช้เห็นจำนวนคำขอและประเทศใน dashboard
- ต้องให้ผู้ใช้ทำ: บัญชี Cloudflare และโดเมน (ถามเมื่อถึง R1)

#### R7c ระดับ 2 — ตัวนับการใช้ฟีเจอร์
- งานฝั่ง client:
  - `count(event)` รับเฉพาะชื่อเหตุการณ์จากรายการที่กำหนด: `app_open`, `file_open`, `merge`, `split`, `export`, `page_edit` และเพิ่มตาม phase (`search`, `annotate`, `form_fill`, `redact`, `ocr`, `text_edit`)
  - รวมจำนวนใน memory แล้วส่งด้วย `navigator.sendBeacon('/api/count')` ตอนหน้าเว็บถูกซ่อนหรือปิด
  - payload มีเท่านี้: `{ v: 1, events: { merge: 2, export: 1 } }`
  - ไม่ส่งเมื่อ: ผู้ใช้ปิดในหน้าตั้งค่า, browser ส่งสัญญาณ Global Privacy Control หรือ Do Not Track, โหมด dev/test, หรือ offline (ทิ้ง ไม่เก็บคิวลงเครื่อง)
- งานฝั่ง edge:
  - `functions/api/count.ts` (Cloudflare Pages Function): ตรวจ schema, ปฏิเสธ key นอกรายการ, body ไม่เกิน 1 KB, จำกัดค่าต่อเหตุการณ์, ตอบ 204
  - เก็บเป็นผลรวมรายวัน `(วันที่, เหตุการณ์, จำนวน)` ไม่เก็บ IP, User-Agent หรือ body ดิบ
  - เลือกที่เก็บ (D1 / Analytics Engine / KV) ใน ADR-008 หลังตรวจโควตาจริง
- งาน UI: สวิตช์เปิด-ปิดในหน้าตั้งค่า; หน้า privacy ไทย/อังกฤษ ระบุสิ่งที่เก็บครบทุกข้อ; แจ้งครั้งแรกแบบไม่บังหน้าจอ
- ไฟล์: `src/app/telemetry/counter.ts` (ใหม่), `src/app/telemetry/events.ts` (ใหม่), `src/app/settings/PrivacyPanel.tsx` (ใหม่), `src/app/state/session-store.ts`, `functions/api/count.ts` (ใหม่), `src/app/i18n/*.ts`, `tests/unit/telemetry.test.ts` (ใหม่), `tests/e2e/telemetry.spec.ts` (ใหม่), `docs/ADR-008-COUNTER-STORAGE.md` (ใหม่)
- เกณฑ์เสร็จ:
  1. Unit test: payload ผ่าน schema และมีเฉพาะ key ในรายการ
  2. e2e ปิดตัวนับ → ไม่มีคำขอไป `/api/count` ตลอด session
  3. e2e เปิดตัวนับ แล้วเปิดไฟล์ชื่อ `ความลับ.pdf` และ export → body ของคำขอไม่มีชื่อไฟล์หรือข้อความจากไฟล์
  4. คำขอออกนอก origin ยังเป็น 0 และ CSP ยังเป็น `connect-src 'self'`
  5. Function ปฏิเสธ key นอกรายการ, body เกินขนาด และ method อื่นนอกจาก POST
- Performance: ไม่เกิน 1 คำขอต่อการซ่อนหน้าหนึ่งครั้ง; โค้ดฝั่ง client ไม่เกิน 1 KB gzip; ไม่ทำงานบน hot path ของ render

#### R7d ตัวเลขสำหรับ portfolio
- งาน: `functions/api/stats.ts` คืนผลรวมสาธารณะ (cache 1 ชั่วโมง) และหน้า `/stats` แสดงยอดรวมต่อฟีเจอร์
- ไฟล์: `functions/api/stats.ts` (ใหม่), `src/app/stats/StatsPage.tsx` (ใหม่)
- เกณฑ์เสร็จ: ตัวเลขในหน้าเท่ากับผลรวมในที่เก็บ; หน้าไม่เปิดเผยข้อมูลรายวันที่ละเอียดกว่าระดับวัน

---

## 9. Phase 6 — เครื่องมือเสริม (นอก BRIEF ต้องให้ผู้ใช้ยืนยัน)

ลำดับตามความคุ้มค่า: บีบอัด/ปรับขนาดไฟล์ · รูปภาพ ↔ PDF · ลายน้ำ, เลขหน้า, หัว-ท้ายกระดาษ (ข้อความไทยผ่าน T5) · ใส่/ปลดรหัสผ่าน · แก้ bookmark · เปรียบเทียบสองไฟล์
ทุกข้อใช้ฐานจาก Phase 1H–2 และยังเป็น client-only

---

## 10. ลำดับและความเสี่ยง

```mermaid
flowchart LR
  H[1H Hardening] --> T[1.5 Thai text]
  H --> R[5 Release: R1-R3 เริ่มได้]
  T --> A[2 Annotation/Form/Redaction]
  T --> O[3 OCR]
  A --> E[4 Text edit]
  O --> E
  E --> R
  R --> X[6 เสริม]
```

ขนาดงานโดยประมาณ (เทียบกัน ไม่ใช่กำหนดเวลา): 1H กลาง · 1.5 ใหญ่ · 2 ใหญ่มาก · 3 ใหญ่ · 4 ใหญ่ · 5 กลาง

| ความเสี่ยง | ผลกระทบ | วิธีลด |
|---|---|---|
| เขียน glyph ที่ shape แล้วผ่าน MuPDF.js ไม่ได้ตามคาด | Phase 1.5, 2, 3, 4 ติดทั้งหมด | ทำ T0 เป็นงานแรกของ 1.5 มีทางเลือกสองทาง |
| OCR ไทยใน browser แม่นไม่พอหรือช้า | Phase 3 | O0 วัดก่อนลงทุน; ตั้งเกณฑ์จากผลจริง |
| หน่วยความจำบนมือถือ | viewer และ OCR | เพดาน canvas, เพดานรวม, pool จำกัดตาม memory |
| Journal ของ MuPDF กับ command ระดับหน้าไม่เข้ากัน | undo/redo Phase 2 | ADR-004 + test สุ่ม 200 ขั้นก่อนสร้างเครื่องมือ |
| Redaction เหลือข้อมูลค้าง | ความปลอดภัย | test 4 ข้อใน A5 เป็นประตูบังคับ |
| ขนาด WASM/model ใหญ่ | โหลดครั้งแรกช้า | lazy load + cache + แสดง progress |

---

## 11. เรื่องที่ต้องให้ผู้ใช้ตัดสิน

1. ยืนยัน client-only ตาม BRIEF หรือจะเพิ่ม server (ค่าเริ่มต้นของแผน: client-only)
2. ต้องการลายเซ็นดิจิทัลแบบมีใบรับรองหรือไม่ (ค่าเริ่มต้น: ไม่ทำ ทำเฉพาะลายเซ็นภาพ)
3. Hosting: Cloudflare Pages ตามที่เสนอหรือที่อื่น
4. จะทำ Phase 6 ข้อใดบ้าง
5. ~~เก็บ traffic เพื่อ portfolio ระดับใด~~ — **ตัดสินแล้ว 2026-12-05: ระดับ 1 + 2** (หัวข้อ 8.1) ผลที่ตามมา: hosting เป็น Cloudflare Pages และมี endpoint ตัวนับหนึ่งจุดซึ่งไม่แตะไฟล์ผู้ใช้

ข้อ 1–4 ไม่ขวางการเริ่ม Phase 1H · ข้อ 3 ต้องการบัญชี Cloudflare และโดเมนของผู้ใช้เมื่อถึง R1

---

## 12. สถานะการทำงาน

ผู้ใช้อนุมัติให้เริ่มเมื่อ 2026-12-05 · Branch งาน: `phase-1h` (แตกจาก `phase-1`) · ผู้ใช้อนุญาตให้ push ขึ้น `origin` เมื่อ 2026-12-05 (เฉพาะงานที่ผ่าน review, ห้าม force push, ห้ามแก้ history; Headcode เป็นผู้ push) · ผู้ใช้สั่งให้ทำต่อเนื่องจนจบ Phase 5 · ยังต้องถามผู้ใช้ก่อน deploy ขึ้นเว็บจริง

| Task | สถานะ |
|---|---|
| H0 Baseline และเครื่องมือวัด | ผ่าน review รอบ 1 แบบมีเงื่อนไข (ไม่มี Critical) — ยืนยันบั๊ก a–f ครบ 6 ข้อ; ข้อพบย้ายไป H0.1 |
| H0.1 + H1a Session store | ผ่าน review รอบ 1 แบบมีเงื่อนไข (ไม่มี Critical) — บั๊ก a และ f แก้แล้ว; `PdfViewer.tsx` 970 → 242 บรรทัด; ข้อพบ 3 ข้อย้ายไป H1a.1 |
| H1a.1 + H1b Drop zone, dialog รหัสผ่าน, ข้อความ error | ผ่าน review รอบ 1 แบบมีเงื่อนไข (ไม่มี Critical) — บั๊ก b แก้แล้ว; ข้อพบ 3 ข้อ (dialog และการลากวาง) ย้ายไป H1b.1 |
| H1b.1 + H2a Render ฝั่ง main thread | ผ่าน review รอบ 1 แบบมีเงื่อนไข (ไม่มี Critical) — บั๊ก c แก้แล้ว (render ต่อ tile 3–8 → 1.00); push ถึง a8822ea; ข้อพบ 2 ข้อย้ายไป H2a.1 |
| H2a.1 + H2b Render ฝั่ง worker | ผ่าน review รอบ 1 แบบมีเงื่อนไข (ไม่มี Critical) — บั๊ก d แก้แล้ว และแก้บั๊กภาพของหน้าที่ไม่ใช่ Letter ที่ H2a ทำเข้ามา; push ถึง 3c48a05; ข้อพบ 5 ข้อย้ายไป H2b.1 (2 ข้อเป็นเกณฑ์ของ H2 ที่ยังไม่ผ่าน); **CI ที่ 3c48a05 ล้ม 1 test** (`viewer.spec.ts:75`) แก้ใน H2b.1 |
| H2b.1 ข้อพบของ H2b และ CI ที่ล้มที่ 3c48a05 | ผ่าน review (ไม่มี Critical; S1 ตัวเลขหน้าแรกครบเติมแล้ว, N1/N2/N4/N5 แก้แล้ว, N3 ย้ายไป H3; ยอมรับการเบี่ยงของ S3) — push ถึง 9e2f598+; CI บน origin/phase-1h ผ่านที่ ba31ff7 (run 47514932355) |
| H3 หน่วยความจำและวงจรชีวิต | เสร็จ (da4a999..b4b4bad; review รอบ 1 ไม่มี blocker แก้ข้อพบใน b07dbca, 0c4f189); แก้ข้อ N3 ของ H2b.1 แล้ว (หมุนหน้าที่ 400% DPR 2 ไม่มี long task); แก้บันทึกของ H2b.1: ที่ CPU 6× `viewer.spec.ts` ไม่ผ่านสม่ำเสมอ (51–57 ms) ที่ 4× ผ่าน |
| H4 ข้อผิดพลาดและ UX | เสร็จ (0ff2246..df5be75; review รอบ 1 ไม่มี blocker แก้ข้อพบใน 0c4f189) |
| H5 PWA, offline, ความปลอดภัยพื้นฐาน | ผ่าน review รอบ 1 (ไม่มี blocker; แก้ Should-fix แล้ว f0fdfe2, 3f114e9) |
| ประตูออก Phase 1H | ผ่าน (วัดกับ corpus: `exit-gate.metrics.spec.ts`; ดู LOG "Phase 1H: exit gate") |
| H6 (+R7a) + H7 | ผ่าน review รอบ 1 (ไม่มี blocker; แก้ Should-fix แล้ว e5bda20, 0eb4ed9) — ค้างการตัดสินใจของเจ้าของ: license ของ corpus, ไฟล์ Tahoma ใน history |

ลำดับหลังจบ 1H: Phase 1.5 เป็นสายหลัก คู่ขนานกับ R1 → R7b → R7c → R7d
