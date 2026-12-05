/* global console, process */
// Phase 1H / H7: builds the public test corpus (`test-corpus/public/*.pdf`) and its
// `MANIFEST.json`. Every file is synthetic: made here, from text written here and one
// font under the SIL Open Font License (Sarabun). The same input gives the same files,
// byte for byte (`tests/unit/corpus.test.ts` builds the corpus again and compares).
//
//   node scripts/build-corpus.ts        (Node 22.18 or newer runs TypeScript directly)
//
// The text is placed glyph by glyph from the font's character map, with no shaping:
// marks over tall consonants are not moved the way a text shaper would move them. For a
// corpus that is enough, and it is what Phase 1.5 (HarfBuzz) will be measured against.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as mupdf from 'mupdf';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FONT_FILE = 'test-corpus/fonts/Sarabun-Regular.ttf';
const OUT_DIR = 'test-corpus/public';

/** The text of the Thai pages: the answer a text extraction must give, line by line */
export const THAI_LINES = [
  'ภาษาไทยเป็นภาษาที่มีวรรณยุกต์',
  'น้ำใจ ผู้ใหญ่ กตัญญู ฐานะ ปัญญา',
  'เด็กๆ วิ่งเล่นที่สนามหญ้า ๑๒๓๔๕',
  'The quick brown fox 0123456789',
] as const;

/**
 * Private Use Area code points that old Thai fonts used for shifted or cut variants of
 * marks and two consonants (U+F700 to U+F71A). A file made with such a font gives
 * these code points on text extraction instead of the Thai letters.
 *
 * The pairs are those of the Windows Thai fonts, as in HarfBuzz (hb-ot-shaper-thai.cc,
 * the Windows column of its mapping tables). Written as escapes: the characters are
 * invisible in an editor.
 */
export const PUA_FOR: Readonly<Record<string, string>> = {
  '\u0E0D': '\uF70F', // yo ying without its lower part
  '\u0E10': '\uF700', // tho than without its lower part
  '\u0E31': '\uF710', // mai han akat, shifted left
  '\u0E34': '\uF701', // sara i, shifted left
  '\u0E35': '\uF702', // sara ii, shifted left
  '\u0E36': '\uF703', // sara ue, shifted left
  '\u0E37': '\uF704', // sara uee, shifted left
  '\u0E47': '\uF712', // mai tai khu, shifted left
  '\u0E38': '\uF718', // sara u, low
  '\u0E39': '\uF719', // sara uu, low
  '\u0E3A': '\uF71A', // phinthu, low
  '\u0E48': '\uF70A', // mai ek, low
  '\u0E49': '\uF70B', // mai tho, low
  '\u0E4A': '\uF70C', // mai tri, low
  '\u0E4B': '\uF70D', // mai chattawa, low
  '\u0E4C': '\uF70E', // thanthakhat, low
};

export interface CorpusEntry {
  file: string;
  description: string;
  /** Where the file comes from */
  source: string;
  license: string;
  pages: number;
  /** Width × height in points and /Rotate of every page, or of the first page and a count */
  pageSizes: string[];
  fonts: Array<{
    name: string;
    embedded: boolean;
    subset: boolean;
    toUnicode: 'correct' | 'missing' | 'wrong' | 'pua';
  }>;
  /** The text a reader sees, per page (the answer for extraction and OCR tests) */
  text: string[][];
  /** What a plain text extraction gives when that is not `text` */
  extractionGives?: string;
  password?: string;
  notes?: string;
  bytes: number;
  sha256: string;
}

export interface CorpusFile {
  entry: CorpusEntry;
  bytes: Uint8Array;
}

const SOURCE = 'synthetic: scripts/build-corpus.ts';
const OWN =
  "made for this project by the script, no third-party content; covered by the repository's license (LICENSE)";
const LICENSE = `The document: ${OWN}. The embedded font Sarabun: SIL Open Font License 1.1 (test-corpus/fonts/OFL.txt)`;
const LICENSE_NO_FONT = `The document: ${OWN}. No font program in the file`;
const LICENSE_PICTURE = `The document: ${OWN}. No font program in the file; the picture shows glyphs of Sarabun (SIL Open Font License 1.1, test-corpus/fonts/OFL.txt)`;

const A4: [number, number] = [595, 842];
const A4_LANDSCAPE: [number, number] = [842, 595];

type Doc = mupdf.PDFDocument;
type Rotate = 0 | 90 | 180 | 270;

function save(doc: Doc, options = 'compress,garbage'): Uint8Array {
  const buffer = doc.saveToBuffer(options);
  const bytes = buffer.asUint8Array().slice();
  buffer.destroy();
  doc.destroy();
  return bytes;
}

/**
 * Gives the file a fixed identifier. The keys of a protected file are made from it;
 * left alone, MuPDF makes a random one and the file differs from run to run.
 */
function withFixedId(doc: Doc): Doc {
  const id = doc.newArray();
  const value = 'ALLPDF-corpus-id';
  id.push(doc.newByteString(new TextEncoder().encode(value)));
  id.push(doc.newByteString(new TextEncoder().encode(value)));
  doc.getTrailer().put('ID', id);
  return doc;
}

/**
 * MuPDF keeps the first part of the identifier and writes a random second part on
 * every save. The second part is not used for the keys: it is overwritten in the saved
 * bytes with a fixed value of the same length (the file's offsets do not move).
 */
function fixSecondId(bytes: Uint8Array): Uint8Array {
  const text = Buffer.from(bytes).toString('latin1');
  const match = /\/ID\[\(ALLPDF-corpus-id\)<([0-9A-F]{32})>\]/.exec(text);
  if (!match) throw new Error('document identifier not found in the saved file');
  const at = match.index + match[0].indexOf('<') + 1;
  const out = bytes.slice();
  out.set(Buffer.from('414C4C5044462D636F727075732D6964', 'latin1'), at);
  return out;
}

const hex4 = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');

/** The line as glyph ids of `font`, written as a hex string for a Type0 / Identity-H font */
function glyphHex(font: mupdf.Font, line: string): string {
  let out = '';
  for (const ch of line) out += hex4(font.encodeCharacter(ch.codePointAt(0)!));
  return out;
}

/** Content stream that shows `lines` from the top of a page of the given height */
function textContent(
  font: mupdf.Font,
  lines: readonly string[],
  pageHeight: number,
  size = 20
): string {
  const parts = ['BT', `/F1 ${size} Tf`, `${size * 1.6} TL`, `56 ${pageHeight - 96} Td`];
  for (const line of lines) parts.push(`<${glyphHex(font, line)}> Tj`, 'T*');
  parts.push('ET');
  return parts.join('\n');
}

function addTextPage(
  doc: Doc,
  fontRef: mupdf.PDFObject,
  font: mupdf.Font,
  lines: readonly string[],
  size: [number, number],
  rotate: Rotate = 0
) {
  const resources = doc.newDictionary();
  const fonts = doc.newDictionary();
  fonts.put('F1', fontRef);
  resources.put('Font', fonts);
  const page = doc.addPage(
    [0, 0, size[0], size[1]],
    rotate,
    resources,
    textContent(font, lines, size[1])
  );
  doc.insertPage(-1, page);
  return page;
}

/** A ToUnicode CMap: character code (for Identity-H the glyph id) -> text */
function toUnicodeCMap(pairs: ReadonlyArray<[number, string]>, codeBytes: 1 | 2 = 2): string {
  const code = (n: number) =>
    n
      .toString(16)
      .toUpperCase()
      .padStart(codeBytes * 2, '0');
  const sorted = [...pairs].sort((a, b) => a[0] - b[0]);
  const lines = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    codeBytes === 2 ? '<0000> <FFFF>' : '<00> <FF>',
    'endcodespacerange',
  ];
  for (let i = 0; i < sorted.length; i += 100) {
    const block = sorted.slice(i, i + 100);
    lines.push(`${block.length} beginbfchar`);
    for (const [gid, text] of block) {
      const utf16 = [...text].flatMap((ch) => {
        const cp = ch.codePointAt(0)!;
        return cp > 0xffff
          ? [0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff)]
          : [cp];
      });
      lines.push(`<${code(gid)}> <${utf16.map(hex4).join('')}>`);
    }
    lines.push('endbfchar');
  }
  lines.push('endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end');
  return lines.join('\n');
}

/** Glyph id -> the character it stands for, for every character of `lines` */
function glyphPairs(
  font: mupdf.Font,
  lines: readonly string[],
  map: (ch: string) => string = (ch) => ch
): Array<[number, string]> {
  const seen = new Map<number, string>();
  for (const line of lines) {
    for (const ch of line) seen.set(font.encodeCharacter(ch.codePointAt(0)!), map(ch));
  }
  return [...seen];
}

function setInfo(doc: Doc, title: string): void {
  const info = doc.addObject(doc.newDictionary());
  info.put('Title', doc.newString(title));
  info.put('Author', doc.newString('ALLPDF Toolkit'));
  info.put('Subject', doc.newString('Thai PDF test corpus (synthetic)'));
  doc.getTrailer().put('Info', info);
}

interface ThaiDocOptions {
  toUnicode?: 'correct' | 'missing' | 'wrong' | 'pua';
  /** [width, height, /Rotate] of each page; every page shows THAI_LINES */
  pages?: Array<[number, number, Rotate]>;
  title?: string;
}

function thaiDoc(fontBytes: Uint8Array, options: ThaiDocOptions = {}): Doc {
  const {
    toUnicode = 'correct',
    pages = [
      [...A4, 0],
      [...A4_LANDSCAPE, 0],
    ],
    title,
  } = options;
  const doc = new mupdf.PDFDocument();
  const font = new mupdf.Font('Sarabun', fontBytes);
  const fontRef = doc.addFont(font);
  for (const [w, h, rotate] of pages) addTextPage(doc, fontRef, font, THAI_LINES, [w, h], rotate);
  if (title) setInfo(doc, title);

  // Only the glyphs in use stay in the font program
  doc.subsetFonts();

  if (toUnicode === 'missing') {
    fontRef.delete('ToUnicode');
  } else if (toUnicode === 'wrong') {
    // A well-formed map that says the wrong thing: every glyph is a Latin capital
    const pairs = glyphPairs(font, THAI_LINES).sort((a, b) => a[0] - b[0]);
    const wrong = pairs.map(([gid], i): [number, string] => [
      gid,
      String.fromCharCode(0x41 + (i % 26)),
    ]);
    fontRef.put('ToUnicode', doc.addStream(toUnicodeCMap(wrong), doc.newDictionary()));
  } else if (toUnicode === 'pua') {
    const pairs = glyphPairs(font, THAI_LINES, (ch) => PUA_FOR[ch] ?? ch);
    fontRef.put('ToUnicode', doc.addStream(toUnicodeCMap(pairs), doc.newDictionary()));
  }
  font.destroy();
  return doc;
}

/** TIS-620: the one-byte Thai encoding of documents made before Unicode fonts */
const tis620 = (cp: number) => (cp >= 0x0e01 && cp <= 0x0e5b ? cp - 0x0e00 + 0xa0 : cp);

/**
 * The Thai pages with a font that is named but not in the file, the way such files
 * are in practice: a simple TrueType font, one byte per character (TIS-620), an
 * /Encoding that names the glyph of every Thai code (`/uni0E01` ...), widths, a font
 * descriptor without a font program, and a ToUnicode map. A viewer has what it needs
 * to draw the text with a Thai font of its own.
 */
function notEmbeddedDoc(fontBytes: Uint8Array): Doc {
  const doc = new mupdf.PDFDocument();
  const font = new mupdf.Font('Sarabun', fontBytes);
  const first = 32;
  const last = 0xfb;
  // Code -> Unicode: ASCII as it is, 0xA1 to 0xFB the Thai block
  const unicodeOf = (code: number) =>
    code >= 0xa1 ? code - 0xa0 + 0x0e00 : code < 0x7f ? code : 0;
  const hasGlyph = (code: number) =>
    unicodeOf(code) !== 0 && font.encodeCharacter(unicodeOf(code)) !== 0;

  const widths = doc.newArray();
  const differences = doc.newArray();
  const pairs: Array<[number, string]> = [];
  let run = -1;
  for (let code = first; code <= last; code++) {
    const ok = hasGlyph(code);
    widths.push(
      doc.newInteger(
        ok ? Math.round(font.advanceGlyph(font.encodeCharacter(unicodeOf(code))) * 1000) : 0
      )
    );
    if (ok) pairs.push([code, String.fromCodePoint(unicodeOf(code))]);
    if (ok && code >= 0xa1) {
      if (run !== code - 1) differences.push(doc.newInteger(code));
      differences.push(doc.newName(`uni${hex4(unicodeOf(code))}`));
      run = code;
    }
  }
  const encoding = doc.newDictionary();
  encoding.put('Type', doc.newName('Encoding'));
  encoding.put('BaseEncoding', doc.newName('WinAnsiEncoding'));
  encoding.put('Differences', differences);

  const bbox = doc.newArray();
  for (const v of [-662, -535, 1236, 1265]) bbox.push(doc.newInteger(v));
  const descriptor = doc.newDictionary();
  descriptor.put('Type', doc.newName('FontDescriptor'));
  descriptor.put('FontName', doc.newName('Sarabun'));
  // Nonsymbolic: the codes mean the characters the /Encoding names
  descriptor.put('Flags', doc.newInteger(32));
  descriptor.put('FontBBox', bbox);
  descriptor.put('ItalicAngle', doc.newInteger(0));
  descriptor.put('Ascent', doc.newInteger(1068));
  descriptor.put('Descent', doc.newInteger(-232));
  descriptor.put('CapHeight', doc.newInteger(700));
  descriptor.put('StemV', doc.newInteger(80));

  const fontDict = doc.newDictionary();
  fontDict.put('Type', doc.newName('Font'));
  fontDict.put('Subtype', doc.newName('TrueType'));
  fontDict.put('BaseFont', doc.newName('Sarabun'));
  fontDict.put('FirstChar', doc.newInteger(first));
  fontDict.put('LastChar', doc.newInteger(last));
  fontDict.put('Widths', widths);
  fontDict.put('Encoding', doc.addObject(encoding));
  fontDict.put('FontDescriptor', doc.addObject(descriptor));
  fontDict.put('ToUnicode', doc.addStream(toUnicodeCMap(pairs, 1), doc.newDictionary()));
  const fontRef = doc.addObject(fontDict);

  const resources = doc.newDictionary();
  const fonts = doc.newDictionary();
  fonts.put('F1', fontRef);
  resources.put('Font', fonts);
  const size = 20;
  for (const [w, h] of [A4, A4_LANDSCAPE]) {
    const parts = ['BT', `/F1 ${size} Tf`, `${size * 1.6} TL`, `56 ${h - 96} Td`];
    for (const line of THAI_LINES) {
      let hex = '';
      for (const ch of line)
        hex += tis620(ch.codePointAt(0)!).toString(16).toUpperCase().padStart(2, '0');
      parts.push(`<${hex}> Tj`, 'T*');
    }
    parts.push('ET');
    doc.insertPage(-1, doc.addPage([0, 0, w, h], 0, resources, parts.join('\n')));
  }
  font.destroy();
  return doc;
}

const toPua = (line: string) => [...line].map((ch) => PUA_FOR[ch] ?? ch).join('');

/** One page that is a picture of the Thai text page (as a scanner would give), no text */
function scannedDoc(fontBytes: Uint8Array): Doc {
  const source = thaiDoc(fontBytes, { pages: [[...A4, 0]] });
  const page = source.loadPage(0);
  // 150 dpi, grey
  const scale = 150 / 72;
  const pixmap = page.toPixmap(
    mupdf.Matrix.scale(scale, scale),
    mupdf.ColorSpace.DeviceGray,
    false
  );
  const image = new mupdf.Image(pixmap);

  const doc = new mupdf.PDFDocument();
  const resources = doc.newDictionary();
  const xobjects = doc.newDictionary();
  xobjects.put('Im0', doc.addImage(image));
  resources.put('XObject', xobjects);
  const content = `q\n${A4[0]} 0 0 ${A4[1]} 0 0 cm\n/Im0 Do\nQ`;
  doc.insertPage(-1, doc.addPage([0, 0, A4[0], A4[1]], 0, resources, content));
  image.destroy();
  pixmap.destroy();
  page.destroy();
  source.destroy();
  return doc;
}

/** A page with a text field, an empty text field and a ticked check box */
function formDoc(fontBytes: Uint8Array): Doc {
  const doc = thaiDoc(fontBytes, { pages: [[...A4, 0]] });
  const page = doc.findPage(0);
  const helvetica = doc.addSimpleFont(new mupdf.Font('Helvetica'));
  const zapf = doc.addSimpleFont(new mupdf.Font('ZapfDingbats'));

  const fontsOf = (name: string, ref: mupdf.PDFObject) => {
    const fonts = doc.newDictionary();
    fonts.put(name, ref);
    const resources = doc.newDictionary();
    resources.put('Font', fonts);
    return resources;
  };
  const rect = (x0: number, y0: number, x1: number, y1: number) => {
    const array = doc.newArray();
    for (const v of [x0, y0, x1, y1]) array.push(doc.newReal(v));
    return array;
  };
  const appearance = (w: number, h: number, content: string, resources: mupdf.PDFObject) => {
    const dict = doc.newDictionary();
    dict.put('Type', doc.newName('XObject'));
    dict.put('Subtype', doc.newName('Form'));
    dict.put('BBox', rect(0, 0, w, h));
    dict.put('Resources', resources);
    return doc.addStream(content, dict);
  };
  const widget = (name: string, type: string, box: [number, number, number, number]) => {
    const field = doc.addObject(doc.newDictionary());
    field.put('Type', doc.newName('Annot'));
    field.put('Subtype', doc.newName('Widget'));
    field.put('FT', doc.newName(type));
    field.put('T', doc.newString(name));
    field.put('Rect', rect(...box));
    field.put('F', doc.newInteger(4));
    field.put('P', page);
    return field;
  };

  const name = widget('name', 'Tx', [56, 560, 356, 584]);
  name.put('V', doc.newString('Somchai Jaidee'));
  name.put('DA', doc.newString('/Helv 12 Tf 0 g'));
  const nameAp = doc.newDictionary();
  nameAp.put(
    'N',
    appearance(
      300,
      24,
      '/Tx BMC\nBT /Helv 12 Tf 0 g 2 7 Td (Somchai Jaidee) Tj ET\nEMC',
      fontsOf('Helv', helvetica)
    )
  );
  name.put('AP', nameAp);

  const note = widget('note', 'Tx', [56, 520, 356, 544]);
  note.put('DA', doc.newString('/Helv 12 Tf 0 g'));

  const agree = widget('agree', 'Btn', [56, 484, 72, 500]);
  agree.put('V', doc.newName('Yes'));
  agree.put('AS', doc.newName('Yes'));
  const states = doc.newDictionary();
  states.put(
    'Yes',
    appearance(16, 16, 'BT /ZaDb 14 Tf 0 g 2 3 Td (4) Tj ET', fontsOf('ZaDb', zapf))
  );
  states.put('Off', appearance(16, 16, '', doc.newDictionary()));
  const agreeAp = doc.newDictionary();
  agreeAp.put('N', states);
  agree.put('AP', agreeAp);

  const fields = doc.newArray();
  const annots = doc.newArray();
  for (const field of [name, note, agree]) {
    fields.push(field);
    annots.push(field);
  }
  page.put('Annots', annots);
  const acroForm = doc.newDictionary();
  acroForm.put('Fields', fields);
  acroForm.put('DA', doc.newString('/Helv 12 Tf 0 g'));
  acroForm.put('DR', fontsOf('Helv', helvetica));
  doc.getTrailer().get('Root').put('AcroForm', doc.addObject(acroForm));
  return doc;
}

/** A page with a highlight over the first line and a note with Thai text */
function annotatedDoc(fontBytes: Uint8Array): Doc {
  const doc = thaiDoc(fontBytes, { pages: [[...A4, 0]] });
  const page = doc.loadPage(0);
  // A fixed date: the default is the time of the run
  const date = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));

  const highlight = page.createAnnotation('Highlight');
  // The first line, in the page's own space (y down from the top)
  highlight.setQuadPoints([[56, 70, 420, 70, 56, 100, 420, 100]]);
  highlight.setColor([1, 0.9, 0.2]);
  highlight.setContents('ข้อความที่เน้น');
  highlight.setAuthor('ALLPDF Toolkit');
  highlight.setCreationDate(date);
  highlight.setModificationDate(date);
  highlight.update();

  const note = page.createAnnotation('Text');
  note.setRect([440, 60, 460, 80]);
  note.setContents('หมายเหตุ: ตรวจคำว่า กตัญญู');
  note.setAuthor('ALLPDF Toolkit');
  note.setCreationDate(date);
  note.setModificationDate(date);
  note.update();
  page.destroy();
  return doc;
}

/** Pages of several sizes and rotations, each labelled with its size */
function mixedSizesDoc(): Doc {
  const doc = new mupdf.PDFDocument();
  const helvetica = doc.addSimpleFont(new mupdf.Font('Helvetica'));
  const resources = doc.newDictionary();
  const fonts = doc.newDictionary();
  fonts.put('F1', helvetica);
  resources.put('Font', fonts);
  for (const [label, w, h, rotate] of MIXED_PAGES) {
    const content = `BT /F1 18 Tf 40 ${h - 60} Td (${label} ${w} x ${h} rotate ${rotate}) Tj ET`;
    doc.insertPage(-1, doc.addPage([0, 0, w, h], rotate, resources, content));
  }
  return doc;
}

export const MIXED_PAGES: ReadonlyArray<[string, number, number, Rotate]> = [
  ['A4 portrait', 595, 842, 0],
  ['A4 landscape', 842, 595, 0],
  ['A5 portrait', 420, 595, 0],
  ['A3 landscape', 1191, 842, 0],
  ['Letter portrait', 612, 792, 0],
  ['A4 portrait', 595, 842, 90],
  ['A4 landscape', 842, 595, 270],
];

export const THAI_BOOK_PAGES = 100;
export const THAI_BOOK_LINES = 20;
/** First line of page `index` of thai-100-pages.pdf */
export const thaiBookHeading = (index: number) => `หน้า ${index + 1} จาก ${THAI_BOOK_PAGES}`;

/**
 * 100 A4 pages full of Thai text (embedded subset font), portrait and landscape in
 * turn: a document with content for the performance targets (first page, scrolling,
 * zooming), where the blank and one-line files say little.
 */
function thaiBookDoc(fontBytes: Uint8Array): Doc {
  const doc = new mupdf.PDFDocument();
  const font = new mupdf.Font('Sarabun', fontBytes);
  const fontRef = doc.addFont(font);
  const resources = doc.addObject(doc.newDictionary());
  const fonts = doc.newDictionary();
  fonts.put('F1', fontRef);
  resources.put('Font', fonts);
  for (let i = 0; i < THAI_BOOK_PAGES; i++) {
    const [w, h] = i % 2 === 0 ? A4 : A4_LANDSCAPE;
    const lines = [thaiBookHeading(i)];
    // A landscape page is lower: fewer lines
    const count = i % 2 === 0 ? THAI_BOOK_LINES : THAI_BOOK_LINES - 6;
    for (let n = 0; n < count; n++) lines.push(THAI_LINES[(i + n) % THAI_LINES.length]!);
    doc.insertPage(-1, doc.addPage([0, 0, w, h], 0, resources, textContent(font, lines, h, 16)));
  }
  doc.subsetFonts();
  font.destroy();
  return doc;
}

/** 2,000 A4 pages, portrait and landscape in turn, each with its number */
function manyPagesDoc(count: number): Doc {
  const doc = new mupdf.PDFDocument();
  const helvetica = doc.addSimpleFont(new mupdf.Font('Helvetica'));
  const resources = doc.addObject(doc.newDictionary());
  const fonts = doc.newDictionary();
  fonts.put('F1', helvetica);
  resources.put('Font', fonts);
  for (let i = 0; i < count; i++) {
    const [w, h] = i % 2 === 0 ? A4 : A4_LANDSCAPE;
    const content = `BT /F1 36 Tf 60 ${h - 120} Td (Page ${i + 1} of ${count}) Tj ET`;
    doc.insertPage(-1, doc.addPage([0, 0, w, h], 0, resources, content));
  }
  return doc;
}

const sizeText = (pages: ReadonlyArray<readonly [number, number, number]>) =>
  pages.map(([w, h, r]) => `${w} x ${h}, rotate ${r}`);

/** Builds every file of the corpus, in a fixed order. */
export function buildCorpus(fontBytes: Uint8Array): CorpusFile[] {
  const files: CorpusFile[] = [];
  const add = (entry: Omit<CorpusEntry, 'bytes' | 'sha256'>, bytes: Uint8Array) => {
    files.push({
      entry: {
        ...entry,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
      bytes,
    });
  };
  const thaiPages: Array<[number, number, Rotate]> = [
    [...A4, 0],
    [...A4_LANDSCAPE, 0],
  ];
  const sarabun = (embedded: boolean, toUnicode: 'correct' | 'missing' | 'wrong' | 'pua') => [
    { name: 'Sarabun-Regular', embedded, subset: embedded, toUnicode },
  ];
  const twoPagesOfText = [[...THAI_LINES], [...THAI_LINES]];

  add(
    {
      file: 'thai-embedded-subset.pdf',
      description:
        'Thai and Latin text in a Thai font embedded as a subset, with a correct ToUnicode map. A4 portrait and A4 landscape.',
      source: SOURCE,
      license: LICENSE,
      pages: 2,
      pageSizes: sizeText(thaiPages),
      fonts: sarabun(true, 'correct'),
      text: twoPagesOfText,
    },
    save(thaiDoc(fontBytes))
  );

  // The file of the export round-trip test (tests/unit/export-roundtrip.test.ts)
  const samplePages: Array<[number, number, Rotate]> = [
    [612, 792, 0],
    [792, 612, 90],
  ];
  add(
    {
      file: 'thai_embedded_sample.pdf',
      description:
        'Thai text in an embedded subset font, a Thai title in the document information, a Letter portrait page and a Letter landscape page with /Rotate 90.',
      source: SOURCE,
      license: LICENSE,
      pages: 2,
      pageSizes: sizeText(samplePages),
      fonts: sarabun(true, 'correct'),
      text: twoPagesOfText,
      notes:
        'Made again in H7 with Sarabun. The file of this name committed in Phase 1 embedded Tahoma, which is not a free font and must not be in this corpus.',
    },
    save(thaiDoc(fontBytes, { pages: samplePages, title: 'เอกสารทดสอบภาษาไทย' }))
  );

  add(
    {
      file: 'thai-not-embedded.pdf',
      description:
        'The same text with the font named but not embedded (simple TrueType font, TIS-620 codes): the viewer must choose a font of its own.',
      source: SOURCE,
      license: LICENSE_NO_FONT,
      pages: 2,
      pageSizes: sizeText(thaiPages),
      fonts: sarabun(false, 'correct'),
      text: twoPagesOfText,
      notes:
        'A simple TrueType font, one byte per character in TIS-620 order, /Encoding with /Differences that name each Thai glyph (uni0E01 ...), widths of Sarabun, a font descriptor without a font program, and a correct ToUnicode map. What is drawn depends on the font the viewer puts in its place; a viewer without a Thai font draws nothing or boxes.',
    },
    save(notEmbeddedDoc(fontBytes))
  );

  add(
    {
      file: 'thai-tounicode-missing.pdf',
      description:
        'Embedded subset font without a ToUnicode map: the page looks right, but the file does not say which characters the glyphs are.',
      source: SOURCE,
      license: LICENSE,
      pages: 2,
      pageSizes: sizeText(thaiPages),
      fonts: sarabun(true, 'missing'),
      text: twoPagesOfText,
      extractionGives:
        'depends on the reader: nothing, glyph ids, or characters guessed from the font program',
    },
    save(thaiDoc(fontBytes, { toUnicode: 'missing' }))
  );

  add(
    {
      file: 'thai-tounicode-wrong.pdf',
      description:
        'Embedded subset font with a well-formed ToUnicode map that is wrong: every glyph is mapped to a Latin capital letter.',
      source: SOURCE,
      license: LICENSE,
      pages: 2,
      pageSizes: sizeText(thaiPages),
      fonts: sarabun(true, 'wrong'),
      text: twoPagesOfText,
      extractionGives:
        'Latin capital letters (glyph ids in rising order are mapped to A to Z, again and again)',
    },
    save(thaiDoc(fontBytes, { toUnicode: 'wrong' }))
  );

  add(
    {
      file: 'thai-pua-glyphs.pdf',
      description:
        'Embedded subset font whose ToUnicode map gives Private Use Area code points (U+F700 to U+F71A) for marks and two consonants, as old Thai fonts did.',
      source: SOURCE,
      license: LICENSE,
      pages: 2,
      pageSizes: sizeText(thaiPages),
      fonts: sarabun(true, 'pua'),
      text: twoPagesOfText,
      extractionGives: THAI_LINES.map(toPua).join('\n'),
      notes: `Mapping used (Thai character -> PUA code point): ${Object.entries(PUA_FOR)
        .map(([ch, pua]) => `U+${hex4(ch.codePointAt(0)!)} -> U+${hex4(pua.codePointAt(0)!)}`)
        .join(', ')}`,
    },
    save(thaiDoc(fontBytes, { toUnicode: 'pua' }))
  );

  add(
    {
      file: 'thai-scanned.pdf',
      description:
        'A page that is only a picture (150 dpi, grey) of the Thai text page, as a scanner gives: no text in the file.',
      source: SOURCE,
      license: LICENSE_PICTURE,
      pages: 1,
      pageSizes: sizeText([[...A4, 0]]),
      fonts: [],
      text: [[...THAI_LINES]],
      extractionGives: '(nothing: the answer for OCR is `text`)',
      notes:
        'The picture is the page of thai-embedded-subset.pdf drawn by MuPDF (glyphs of Sarabun, OFL).',
    },
    save(scannedDoc(fontBytes))
  );

  add(
    {
      file: 'thai-form.pdf',
      description:
        'The Thai text page with a form: text field "name" (value "Somchai Jaidee"), empty text field "note", check box "agree" (ticked).',
      source: SOURCE,
      license: LICENSE,
      pages: 1,
      pageSizes: sizeText([[...A4, 0]]),
      fonts: [
        ...sarabun(true, 'correct'),
        { name: 'Helvetica', embedded: false, subset: false, toUnicode: 'missing' },
        { name: 'ZapfDingbats', embedded: false, subset: false, toUnicode: 'missing' },
      ],
      text: [[...THAI_LINES]],
      notes:
        'Field values are Latin: the form fonts are the standard Helvetica and ZapfDingbats, not embedded.',
    },
    save(formDoc(fontBytes))
  );

  add(
    {
      file: 'thai-annotations.pdf',
      description:
        'The Thai text page with a highlight over the first line and a note; both carry Thai text as their content.',
      source: SOURCE,
      license: LICENSE,
      pages: 1,
      pageSizes: sizeText([[...A4, 0]]),
      fonts: sarabun(true, 'correct'),
      text: [[...THAI_LINES]],
      notes:
        'Annotation contents: "ข้อความที่เน้น" (highlight), "หมายเหตุ: ตรวจคำว่า กตัญญู" (note).',
    },
    save(annotatedDoc(fontBytes))
  );

  add(
    {
      file: 'thai-password.pdf',
      description: 'The two Thai text pages, protected: the password is needed to open the file.',
      source: SOURCE,
      license: LICENSE,
      pages: 2,
      pageSizes: sizeText(thaiPages),
      fonts: sarabun(true, 'correct'),
      text: twoPagesOfText,
      password: 'corpus-1234',
      notes:
        'RC4, 128 bit (an encryption without random parts, so that the file is the same on every run).',
    },
    fixSecondId(
      save(
        withFixedId(thaiDoc(fontBytes)),
        'compress,garbage,encrypt=rc4-128,user-password=corpus-1234,owner-password=corpus-1234'
      )
    )
  );

  add(
    {
      file: 'mixed-sizes.pdf',
      description: 'Seven pages of different sizes and rotations, each labelled with its size.',
      source: SOURCE,
      license: LICENSE_NO_FONT,
      pages: MIXED_PAGES.length,
      pageSizes: MIXED_PAGES.map(([, w, h, r]) => `${w} x ${h}, rotate ${r}`),
      fonts: [{ name: 'Helvetica', embedded: false, subset: false, toUnicode: 'missing' }],
      text: MIXED_PAGES.map(([label, w, h, r]) => [`${label} ${w} x ${h} rotate ${r}`]),
    },
    save(mixedSizesDoc())
  );

  add(
    {
      file: 'thai-100-pages.pdf',
      description:
        '100 A4 pages full of Thai text in an embedded subset font, portrait and landscape in turn: the document with content for the performance targets.',
      source: SOURCE,
      license: LICENSE,
      pages: THAI_BOOK_PAGES,
      pageSizes: ['595 x 842, rotate 0 (odd pages)', '842 x 595, rotate 0 (even pages)'],
      fonts: sarabun(true, 'correct'),
      text: [
        [
          `${thaiBookHeading(0)} (page N: "หน้า N จาก ${THAI_BOOK_PAGES}")`,
          `then ${THAI_BOOK_LINES} lines on a portrait page, ${THAI_BOOK_LINES - 6} on a landscape page: line n of page i (both from 0) is THAI_LINES[(i + n) mod ${THAI_LINES.length}]`,
        ],
      ],
    },
    save(thaiBookDoc(fontBytes))
  );

  const many = 2000;
  add(
    {
      file: 'pages-2000.pdf',
      description: '2,000 A4 pages, portrait and landscape in turn, each with its number.',
      source: SOURCE,
      license: LICENSE_NO_FONT,
      pages: many,
      pageSizes: ['595 x 842, rotate 0 (odd pages)', '842 x 595, rotate 0 (even pages)'],
      fonts: [{ name: 'Helvetica', embedded: false, subset: false, toUnicode: 'missing' }],
      text: [['Page N of 2000 (N = 1 … 2000)']],
    },
    save(manyPagesDoc(many))
  );

  return files;
}

export interface Manifest {
  about: string;
  generatedBy: string;
  font: {
    name: string;
    file: string;
    license: string;
    licenseFile: string;
    source: string;
    sha256: string;
  };
  files: CorpusEntry[];
}

export function manifestOf(files: CorpusFile[], fontBytes: Uint8Array): Manifest {
  return {
    about:
      'Public test corpus of ALLPDF. Every PDF is synthetic and made by the script named in generatedBy; no file holds personal, confidential or third-party content.',
    generatedBy: 'node scripts/build-corpus.ts',
    font: {
      name: 'Sarabun Regular',
      file: FONT_FILE,
      license: 'SIL Open Font License 1.1',
      licenseFile: 'test-corpus/fonts/OFL.txt',
      source:
        'https://github.com/google/fonts/tree/main/ofl/sarabun (Copyright 2018 The Sarabun Project Authors)',
      sha256: createHash('sha256').update(fontBytes).digest('hex'),
    },
    files: files.map((f) => f.entry),
  };
}

export function readFont(): Uint8Array {
  return new Uint8Array(readFileSync(join(ROOT, FONT_FILE)));
}

function main(): void {
  const fontBytes = readFont();
  const files = buildCorpus(fontBytes);
  mkdirSync(join(ROOT, OUT_DIR), { recursive: true });
  for (const { entry, bytes } of files) {
    writeFileSync(join(ROOT, OUT_DIR, entry.file), bytes);
    console.log(
      `${entry.file.padEnd(30)} ${String(entry.bytes).padStart(9)} bytes  ${entry.sha256.slice(0, 12)}`
    );
  }
  writeFileSync(
    join(ROOT, OUT_DIR, 'MANIFEST.json'),
    `${JSON.stringify(manifestOf(files, fontBytes), null, 2)}\n`
  );
  console.log(`MANIFEST.json: ${files.length} files`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
