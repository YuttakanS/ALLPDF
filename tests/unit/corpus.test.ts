import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as mupdf from 'mupdf';
import { describe, expect, it } from 'vitest';
import {
  buildCorpus,
  manifestOf,
  MIXED_PAGES,
  PUA_FOR,
  readFont,
  THAI_LINES,
  type Manifest,
} from '../../scripts/build-corpus';

/**
 * Phase 1H / H7: the public test corpus. The files in `test-corpus/public` are the
 * ones `scripts/build-corpus.ts` makes (building again gives the same bytes), every
 * file is in MANIFEST.json, and each file has the property it is in the corpus for.
 */

const DIR = join(__dirname, '../../test-corpus/public');
const committed = (name: string) => new Uint8Array(readFileSync(join(DIR, name)));
const manifest = JSON.parse(readFileSync(join(DIR, 'MANIFEST.json'), 'utf8')) as Manifest;
const fontBytes = readFont();
const built = buildCorpus(fontBytes);

const open = (name: string, password?: string) => {
  const doc = new mupdf.PDFDocument(committed(name));
  if (doc.needsPassword()) expect(doc.authenticatePassword(password ?? '')).toBeGreaterThan(0);
  return doc;
};
/** Text of a page, its lines without the empty ones */
const linesOf = (doc: mupdf.PDFDocument, pageIndex = 0) =>
  doc
    .loadPage(pageIndex)
    .toStructuredText('')
    .asText()
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
/** The font dictionaries of a page */
const fontsOf = (doc: mupdf.PDFDocument, pageIndex = 0) => {
  const out: mupdf.PDFObject[] = [];
  const fonts = doc.findPage(pageIndex).get('Resources').get('Font');
  if (fonts.isDictionary()) fonts.forEach((value) => out.push(value));
  return out;
};
const descriptorOf = (font: mupdf.PDFObject) =>
  font.get('DescendantFonts').get(0).get('FontDescriptor');
const sizesOf = (doc: mupdf.PDFDocument) =>
  Array.from({ length: doc.countPages() }, (_, i) => {
    const page = doc.findPage(i);
    const box = page.get('MediaBox');
    return [
      box.get(2).asNumber(),
      box.get(3).asNumber(),
      page.get('Rotate').isNull() ? 0 : page.get('Rotate').asNumber(),
    ];
  });

describe('H7: the corpus is what the script makes', () => {
  it('building again gives the committed files, byte for byte, and the committed manifest', () => {
    expect(built.length).toBe(12);
    for (const { entry, bytes } of built) {
      const onDisk = committed(entry.file);
      expect({ file: entry.file, bytes: onDisk.length }).toEqual({
        file: entry.file,
        bytes: bytes.length,
      });
      expect(
        Buffer.from(onDisk).equals(Buffer.from(bytes)),
        `${entry.file} differs from a fresh build`
      ).toBe(true);
    }
    expect(manifest).toEqual(manifestOf(built, fontBytes));
    // A second build in the same process: nothing depends on time or on what ran before
    const again = buildCorpus(fontBytes);
    expect(again.map((f) => f.entry.sha256)).toEqual(built.map((f) => f.entry.sha256));
  });

  it('every PDF in the folder is in the manifest and the other way round, with source, license and answer text', () => {
    const pdfs = readdirSync(DIR)
      .filter((f) => f.toLowerCase().endsWith('.pdf'))
      .sort();
    expect(manifest.files.map((f) => f.file).sort()).toEqual(pdfs);
    for (const entry of manifest.files) {
      expect(entry.source, entry.file).toMatch(/^synthetic: /);
      expect(entry.license, entry.file).toMatch(/CC0/);
      expect(entry.text.length, entry.file).toBeGreaterThan(0);
      expect(entry.description.length, entry.file).toBeGreaterThan(20);
    }
    expect(manifest.font.license).toBe('SIL Open Font License 1.1');
    expect(readFileSync(join(DIR, '../fonts/OFL.txt'), 'utf8')).toContain('SIL Open Font License');
  });

  it('no file carries a font program other than Sarabun', () => {
    for (const entry of manifest.files) {
      const doc = open(entry.file, entry.password);
      for (let i = 0; i < Math.min(doc.countPages(), 3); i++) {
        for (const font of fontsOf(doc, i)) {
          const name = font.get('BaseFont').asName();
          expect(name, entry.file).toMatch(/^([A-Z]{6}\+)?Sarabun$|^Helvetica$|^ZapfDingbats$/);
          // The standard fonts are named only, never embedded
          if (!name.endsWith('Sarabun'))
            expect(font.get('FontDescriptor').isNull(), `${entry.file} ${name}`).toBe(true);
        }
      }
      doc.destroy();
    }
  });
});

describe('H7: each file has the property it is there for', () => {
  it('thai-embedded-subset: subset font program, correct ToUnicode, the text comes out as written', () => {
    const doc = open('thai-embedded-subset.pdf');
    expect(sizesOf(doc)).toEqual([
      [595, 842, 0],
      [842, 595, 0],
    ]);
    const [font] = fontsOf(doc);
    expect(font!.get('BaseFont').asName()).toMatch(/^[A-Z]{6}\+Sarabun$/);
    const program = descriptorOf(font!).get('FontFile2');
    expect(program.isStream()).toBe(true);
    // A subset: far smaller than the whole font (90 kB)
    expect(program.readStream().getLength()).toBeLessThan(fontBytes.length / 2);
    for (const page of [0, 1]) expect(linesOf(doc, page)).toEqual([...THAI_LINES]);
  });

  it('thai_embedded_sample: what the export round-trip test needs, with the free font', () => {
    const doc = open('thai_embedded_sample.pdf');
    expect(sizesOf(doc)).toEqual([
      [612, 792, 0],
      [792, 612, 90],
    ]);
    expect(doc.getTrailer().get('Info').get('Title').asString()).toBe('เอกสารทดสอบภาษาไทย');
    expect(linesOf(doc)).toEqual([...THAI_LINES]);
  });

  it('thai-not-embedded: the font is named, its program is not in the file', () => {
    const doc = open('thai-not-embedded.pdf');
    const [font] = fontsOf(doc);
    expect(font!.get('BaseFont').asName()).toBe('Sarabun');
    expect(descriptorOf(font!).get('FontFile2').isNull()).toBe(true);
    expect(font!.get('ToUnicode').isStream()).toBe(true);
    expect(committed('thai-not-embedded.pdf').length).toBeLessThan(
      committed('thai-embedded-subset.pdf').length
    );
  });

  it('thai-tounicode-missing: no ToUnicode map', () => {
    const doc = open('thai-tounicode-missing.pdf');
    const [font] = fontsOf(doc);
    expect(font!.get('ToUnicode').isNull()).toBe(true);
    expect(descriptorOf(font!).get('FontFile2').isStream()).toBe(true);
  });

  it('thai-tounicode-wrong: extraction gives Latin capitals, not the text', () => {
    const doc = open('thai-tounicode-wrong.pdf');
    const text = linesOf(doc).join('');
    expect(text.length).toBeGreaterThan(50);
    expect(text).toMatch(/^[A-Z ]+$/);
  });

  it('thai-pua-glyphs: extraction gives the Private Use Area code points the manifest says', () => {
    const doc = open('thai-pua-glyphs.pdf');
    const entry = manifest.files.find((f) => f.file === 'thai-pua-glyphs.pdf')!;
    expect(linesOf(doc)).toEqual(entry.extractionGives!.split('\n'));
    const text = linesOf(doc).join('');
    const pua = [...text].filter((ch) => ch >= '' && ch <= '');
    expect(pua.length).toBeGreaterThan(15);
    // Every code point is in the range and maps back to the text that was written
    const back = Object.fromEntries(Object.entries(PUA_FOR).map(([ch, p]) => [p, ch]));
    expect(linesOf(doc).map((l) => [...l].map((ch) => back[ch] ?? ch).join(''))).toEqual([
      ...THAI_LINES,
    ]);
    for (const p of Object.values(PUA_FOR)) expect(p >= '' && p <= '').toBe(true);
  });

  it('thai-scanned: one picture, no text, no font', () => {
    const doc = open('thai-scanned.pdf');
    expect(linesOf(doc)).toEqual([]);
    expect(fontsOf(doc)).toEqual([]);
    const image = doc.findPage(0).get('Resources').get('XObject').get('Im0');
    expect(image.get('Subtype').asName()).toBe('Image');
    // 150 dpi of an A4 page
    expect(image.get('Width').asNumber()).toBe(Math.ceil((595 * 150) / 72));
    // The picture has ink where the text is
    const pixmap = doc
      .loadPage(0)
      .toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false);
    const pixels = pixmap.getPixels();
    let dark = 0;
    for (let i = 0; i < pixels.length; i++) if (pixels[i]! < 128) dark++;
    expect(dark).toBeGreaterThan(1000);
  });

  it('thai-form: three fields with their values', () => {
    const doc = open('thai-form.pdf');
    const widgets = doc.loadPage(0).getWidgets();
    expect(widgets.map((w) => [w.getName(), w.getFieldType(), w.getValue()])).toEqual([
      ['name', 'text', 'Somchai Jaidee'],
      ['note', 'text', ''],
      ['agree', 'checkbox', 'Yes'],
    ]);
    expect(linesOf(doc).slice(0, 4)).toEqual([...THAI_LINES]);
  });

  it('thai-annotations: a highlight and a note with Thai contents and a fixed date', () => {
    const doc = open('thai-annotations.pdf');
    const annotations = doc.loadPage(0).getAnnotations();
    expect(annotations.map((a) => [a.getType(), a.getContents()])).toEqual([
      ['Highlight', 'ข้อความที่เน้น'],
      ['Text', 'หมายเหตุ: ตรวจคำว่า กตัญญู'],
    ]);
    for (const a of annotations)
      expect(a.getModificationDate().toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('thai-password: needs its password, opens with it and with no other', () => {
    const entry = manifest.files.find((f) => f.file === 'thai-password.pdf')!;
    const locked = new mupdf.PDFDocument(committed('thai-password.pdf'));
    expect(locked.needsPassword()).toBe(true);
    expect(locked.authenticatePassword('wrong')).toBe(0);
    expect(locked.authenticatePassword(entry.password!)).toBeGreaterThan(0);
    expect(linesOf(locked)).toEqual([...THAI_LINES]);
  });

  it('mixed-sizes: the sizes and rotations of the manifest', () => {
    const doc = open('mixed-sizes.pdf');
    expect(sizesOf(doc)).toEqual(MIXED_PAGES.map(([, w, h, r]) => [w, h, r]));
    expect(linesOf(doc, 3)).toEqual(['A3 landscape 1191 x 842 rotate 0']);
  });

  it('pages-2000: 2,000 pages, portrait and landscape in turn, each numbered', () => {
    const doc = open('pages-2000.pdf');
    expect(doc.countPages()).toBe(2000);
    expect(linesOf(doc, 0)).toEqual(['Page 1 of 2000']);
    expect(linesOf(doc, 1999)).toEqual(['Page 2000 of 2000']);
    const sizes = sizesOf(doc);
    expect(sizes[0]).toEqual([595, 842, 0]);
    expect(sizes[1]).toEqual([842, 595, 0]);
    expect(sizes[1998]).toEqual([595, 842, 0]);
  });
});
