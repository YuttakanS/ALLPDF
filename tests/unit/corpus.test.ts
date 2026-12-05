import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as mupdf from 'mupdf';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { describe, expect, it } from 'vitest';
import {
  buildCorpus,
  manifestOf,
  MIXED_PAGES,
  PUA_FOR,
  THAI_BOOK_LINES,
  THAI_BOOK_PAGES,
  thaiBookHeading,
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
    expect(built.length).toBe(13);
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
      expect(entry.license, entry.file).toMatch(/repository's license/);
      // Review of H7: no license is declared that the owner has not chosen
      expect(entry.license, entry.file).not.toMatch(/CC0|public domain/i);
      expect(entry.text.length, entry.file).toBeGreaterThan(0);
      expect(entry.description.length, entry.file).toBeGreaterThan(20);
    }
    expect(manifest.font.license).toBe('SIL Open Font License 1.1');
    expect(readFileSync(join(DIR, '../fonts/OFL.txt'), 'utf8')).toContain('SIL Open Font License');
  });

  it('no file carries a font program other than Sarabun', () => {
    for (const entry of manifest.files) {
      const doc = open(entry.file, entry.password);
      // Every object of the file, not only the fonts of the pages (forms and
      // annotations have resources of their own)
      const names: string[] = [];
      for (let n = 1; n < doc.countObjects(); n++) {
        const obj = doc.newIndirect(n).resolve();
        if (!obj.isDictionary()) continue;
        if (obj.get('Type').isName() && obj.get('Type').asName() === 'Font') {
          names.push(obj.get('BaseFont').asName());
        }
        for (const key of ['FontFile', 'FontFile2', 'FontFile3']) {
          if (obj.get(key).isNull()) continue;
          expect(obj.get('FontName').asName(), `${entry.file}: ${key}`).toMatch(
            /^[A-Z]{6}\+Sarabun$/
          );
        }
      }
      for (const name of names) {
        expect(name, entry.file).toMatch(/^([A-Z]{6}\+)?Sarabun$|^Helvetica$|^ZapfDingbats$/);
      }
      // The manifest names every font of the file
      const listed = entry.fonts
        .map((f) => (f.name === 'Sarabun-Regular' ? 'Sarabun' : f.name))
        .sort();
      expect(
        [...new Set(names.map((n) => n.replace(/^[A-Z]{6}\+/, '')))].sort(),
        entry.file
      ).toEqual(listed);
      doc.destroy();
    }
  });

  it('a second reader (pdf.js) opens every file and sees the same pages and text', async () => {
    // Review of H7: MuPDF wrote the files; a check with MuPDF alone could not see a
    // file that only MuPDF accepts
    const squeeze = (text: string) => text.replace(/\s+/g, '');
    for (const entry of manifest.files) {
      const pdf = await pdfjsLib.getDocument({
        data: committed(entry.file),
        password: entry.password,
        verbosity: 0,
      }).promise;
      expect(pdf.numPages, entry.file).toBe(entry.pages);
      const content = await (await pdf.getPage(1)).getTextContent();
      const text = squeeze(content.items.map((item) => ('str' in item ? item.str : '')).join(''));
      const mupdfText = squeeze(linesOf(open(entry.file, entry.password)).join(''));
      if (entry.file === 'thai-tounicode-missing.pdf') {
        // No map: what comes out is the reader's guess, and it is not the text
        expect(text).not.toBe(squeeze(THAI_LINES.join('')));
      } else {
        expect(text, entry.file).toBe(mupdfText);
      }
      await pdf.cleanup();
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

  it('thai-not-embedded: a simple font with an encoding and widths, no font program, the text comes out', () => {
    const doc = open('thai-not-embedded.pdf');
    const [font] = fontsOf(doc);
    expect(font!.get('Subtype').asName()).toBe('TrueType');
    expect(font!.get('BaseFont').asName()).toBe('Sarabun');
    const descriptor = font!.get('FontDescriptor');
    expect(descriptor.isDictionary()).toBe(true);
    for (const key of ['FontFile', 'FontFile2', 'FontFile3'])
      expect(descriptor.get(key).isNull()).toBe(true);
    // What a viewer needs to draw the text with a font of its own
    const differences = font!.get('Encoding').get('Differences');
    expect(differences.get(0).asNumber()).toBe(0xa1);
    expect(differences.get(1).asName()).toBe('uni0E01');
    const first = font!.get('FirstChar').asNumber();
    expect(font!.get('Widths').length).toBe(font!.get('LastChar').asNumber() - first + 1);
    expect(
      font!
        .get('Widths')
        .get(0xa1 - first)
        .asNumber()
    ).toBeGreaterThan(300);
    for (const page of [0, 1]) expect(linesOf(doc, page)).toEqual([...THAI_LINES]);
    // One byte per character: KO KAI is 0xA1 in the page
    const content = doc.findPage(0).get('Contents').readStream().asString();
    expect(content).toContain('<C0D2C9D2E4B7C2');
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

  it('thai-pua-glyphs: extraction gives the Private Use Area code points of the Windows Thai fonts', () => {
    const doc = open('thai-pua-glyphs.pdf');
    const entry = manifest.files.find((f) => f.file === 'thai-pua-glyphs.pdf')!;
    expect(linesOf(doc)).toEqual(entry.extractionGives!.split('\n'));
    const inRange = (ch: string) => ch.codePointAt(0)! >= 0xf700 && ch.codePointAt(0)! <= 0xf71a;
    expect([...linesOf(doc).join('')].filter(inRange).length).toBeGreaterThan(15);
    for (const p of Object.values(PUA_FOR)) expect(inRange(p)).toBe(true);

    // Review of H7: the table is checked against values written here, not against
    // itself. Thai code point -> PUA code point, as in HarfBuzz hb-ot-shaper-thai.cc
    // (Windows column). YO YING and THO THAN were the wrong way round
    const expected: Array<[number, number]> = [
      [0x0e0d, 0xf70f],
      [0x0e10, 0xf700],
      [0x0e31, 0xf710],
      [0x0e34, 0xf701],
      [0x0e35, 0xf702],
      [0x0e36, 0xf703],
      [0x0e37, 0xf704],
      [0x0e47, 0xf712],
      [0x0e38, 0xf718],
      [0x0e39, 0xf719],
      [0x0e3a, 0xf71a],
      [0x0e48, 0xf70a],
      [0x0e49, 0xf70b],
      [0x0e4a, 0xf70c],
      [0x0e4b, 0xf70d],
      [0x0e4c, 0xf70e],
    ];
    const table = Object.entries(PUA_FOR).map(([ch, p]) => [ch.codePointAt(0), p.codePointAt(0)]);
    expect(table.sort()).toEqual(expected.sort());
    // The second line has both consonants: "กตัญญู ฐานะ"
    const second = [...linesOf(doc)[1]!].map((ch) => ch.codePointAt(0));
    expect(second.filter((cp) => cp === 0xf70f).length).toBe(5);
    expect(second.filter((cp) => cp === 0xf700).length).toBe(1);

    const back = new Map(expected.map(([thai, pua]) => [pua, String.fromCodePoint(thai)]));
    const restored = linesOf(doc).map((l) =>
      [...l].map((ch) => back.get(ch.codePointAt(0)!) ?? ch).join('')
    );
    expect(restored).toEqual([...THAI_LINES]);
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

  it('thai-100-pages: 100 pages of Thai text, portrait and landscape in turn', () => {
    const doc = open('thai-100-pages.pdf');
    expect(doc.countPages()).toBe(THAI_BOOK_PAGES);
    const sizes = sizesOf(doc);
    expect(sizes[0]).toEqual([595, 842, 0]);
    expect(sizes[1]).toEqual([842, 595, 0]);
    expect(sizes[99]).toEqual([842, 595, 0]);
    for (const index of [0, 1, 57, 99]) {
      const lines = linesOf(doc, index);
      const count = index % 2 === 0 ? THAI_BOOK_LINES : THAI_BOOK_LINES - 6;
      expect(lines.length, `page ${index}`).toBe(count + 1);
      expect(lines[0]).toBe(thaiBookHeading(index));
      expect(lines[1]).toBe(THAI_LINES[index % THAI_LINES.length]);
      expect(lines[count]).toBe(THAI_LINES[(index + count - 1) % THAI_LINES.length]);
    }
    // One font for all pages, and the last line of a page is on the page
    expect(fontsOf(doc, 0)[0]!.get('BaseFont').asName()).toBe(
      fontsOf(doc, 99)[0]!.get('BaseFont').asName()
    );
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
