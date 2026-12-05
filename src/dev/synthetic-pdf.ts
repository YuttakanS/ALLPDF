import * as mupdf from 'mupdf';

export interface SyntheticPdfOptions {
  pageCount?: number;
  width?: number;
  height?: number;
  rotate?: 0 | 90 | 180 | 270;
  password?: string;
  /**
   * When true, every page carries real content: a tinted full-page background,
   * ~45 lines of text in two fonts, one raster image, and vector art (curves,
   * filled wedges, a stroked grid). Default false keeps the original blank pages.
   */
  content?: boolean;
  /** Text printed in each page header (content mode), e.g. to tell two files apart. */
  label?: string;
  /** PRNG seed for content mode; the same options give the same page content. */
  seed?: number;
  /** Title of one bookmark (outline entry) that points to page 1; none by default. */
  outline?: string;
}

/**
 * Background tint of content pages. No pixel of a content page is pure white
 * (#ffffff), so tests can treat pure white canvas pixels as "not rendered".
 */
export const CONTENT_BACKGROUND_RGB: readonly [number, number, number] = [247, 244, 236];

/**
 * Generates synthetic PDF ArrayBuffers in-memory without external fixtures.
 */
export function createSyntheticPdf(options: SyntheticPdfOptions = {}): ArrayBuffer {
  const { pageCount = 1, width = 612, height = 792, rotate = 0, password } = options;

  const doc = new mupdf.PDFDocument();
  const mediabox: [number, number, number, number] = [0, 0, width, height];

  if (options.content) {
    addContentPages(doc, options, pageCount, width, height, rotate);
  } else {
    for (let i = 0; i < pageCount; i++) {
      const pageObj = doc.addPage(mediabox, rotate, mupdf.PDFObject.Null, new mupdf.Buffer());
      doc.insertPage(-1, pageObj);
    }
  }

  if (options.outline) {
    const root = doc.addObject(doc.newDictionary());
    const item = doc.addObject(doc.newDictionary());
    const dest = doc.newArray();
    dest.push(doc.findPage(0));
    dest.push(doc.newName('Fit'));
    item.put('Title', doc.newString(options.outline));
    item.put('Parent', root);
    item.put('Dest', dest);
    root.put('Type', doc.newName('Outlines'));
    root.put('First', item);
    root.put('Last', item);
    root.put('Count', doc.newInteger(1));
    doc.getTrailer().get('Root').put('Outlines', root);
  }

  const saveOpts = password
    ? `encrypt=rc4-128,user-password=${password},owner-password=${password}`
    : options.content
      ? 'compress'
      : '';

  const buffer = doc.saveToBuffer(saveOpts);
  return buffer.asUint8Array().slice().buffer;
}

/**
 * Phase 1H / H2b.1: one file whose pages come from several synthetic files, in order
 * (mixed page sizes and /Rotate values in one document).
 */
export function createMixedSizePdf(parts: SyntheticPdfOptions[]): ArrayBuffer {
  const out = new mupdf.PDFDocument();
  for (const part of parts) {
    const src = new mupdf.PDFDocument(createSyntheticPdf(part));
    try {
      for (let i = 0; i < src.countPages(); i++) out.graftPage(-1, src, i);
    } finally {
      src.destroy();
    }
  }
  const buffer = out.saveToBuffer('compress');
  out.destroy();
  return buffer.asUint8Array().slice().buffer;
}

// ---------------------------------------------------------------------------
// Content pages
// ---------------------------------------------------------------------------

const IMAGE_COUNT = 8;
const IMAGE_W = 320;
const IMAGE_H = 240;

const WORDS = [
  'lorem',
  'ipsum',
  'dolor',
  'sit',
  'amet',
  'consectetur',
  'adipiscing',
  'elit',
  'sed',
  'do',
  'eiusmod',
  'tempor',
  'incididunt',
  'ut',
  'labore',
  'et',
  'dolore',
  'magna',
  'aliqua',
  'enim',
  'ad',
  'minim',
  'veniam',
  'quis',
  'nostrud',
  'exercitation',
  'ullamco',
  'laboris',
  'nisi',
  'aliquip',
  'ex',
  'ea',
  'commodo',
  'consequat',
  'duis',
  'aute',
  'irure',
  'in',
  'reprehenderit',
  'voluptate',
  'velit',
  'esse',
  'cillum',
  'fugiat',
  'nulla',
  'pariatur',
  'excepteur',
  'sint',
  'occaecat',
  'cupidatat',
  'non',
  'proident',
  'sunt',
  'culpa',
  'qui',
  'officia',
  'deserunt',
  'mollit',
  'anim',
  'id',
  'est',
  'laborum',
  'report',
  'section',
  'table',
  'figure',
  '2026',
];

/** Small deterministic PRNG (mulberry32). */
function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fmt(n: number): string {
  return (Math.round(n * 100) / 100).toString();
}

/** Keep only characters that are safe inside a PDF literal string with a Latin font. */
function pdfText(s: string): string {
  return s.replace(/[^A-Za-z0-9 .,:/#-]/g, ' ');
}

function makeImage(doc: mupdf.PDFDocument, index: number, rng: () => number): mupdf.PDFObject {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, IMAGE_W, IMAGE_H], false);
  const pixels = pixmap.getPixels();
  const stride = pixmap.getStride();
  const hue = (index * 47) % 255;
  for (let y = 0; y < IMAGE_H; y++) {
    for (let x = 0; x < IMAGE_W; x++) {
      const o = y * stride + x * 3;
      const noise = Math.floor(rng() * 40);
      // Photo-like gradient + noise; capped below 240 so no pure white pixels
      pixels[o] = Math.min(235, ((x * 200) / IMAGE_W + hue + noise) % 236);
      pixels[o + 1] = Math.min(235, (y * 180) / IMAGE_H + noise);
      pixels[o + 2] = Math.min(235, 60 + ((x + y) * 120) / (IMAGE_W + IMAGE_H) + noise);
    }
  }
  return doc.addImage(new mupdf.Image(pixmap));
}

function buildPageContent(
  pageNo: number,
  pageCount: number,
  label: string,
  width: number,
  height: number,
  rng: () => number
): string {
  const [br, bg, bb] = CONTENT_BACKGROUND_RGB;
  const ops: string[] = [];

  // 1. Full-page tinted background (vector fill)
  ops.push(`${fmt(br / 255)} ${fmt(bg / 255)} ${fmt(bb / 255)} rg 0 0 ${width} ${height} re f`);

  // 2. Header bar + title text
  ops.push(`0.10 0.45 0.91 rg 0 ${height - 56} ${width} 56 re f`);
  ops.push(
    `BT /F2 18 Tf 0.97 0.97 0.97 rg 36 ${height - 36} Td (${pdfText(`${label} - Page ${pageNo} of ${pageCount}`)}) Tj ET`
  );

  // 3. Raster image (cycled among shared XObjects), with a frame
  const imgW = width * 0.42;
  const imgH = (imgW * IMAGE_H) / IMAGE_W;
  const imgX = width - imgW - 36;
  const imgY = height - 80 - imgH;
  ops.push(
    `q ${fmt(imgW)} 0 0 ${fmt(imgH)} ${fmt(imgX)} ${fmt(imgY)} cm /Im${pageNo % IMAGE_COUNT} Do Q`
  );
  ops.push(`0.2 0.2 0.2 RG 1 w ${fmt(imgX)} ${fmt(imgY)} ${fmt(imgW)} ${fmt(imgH)} re S`);

  // 4. Body text: ~45 lines of words, left column next to the image, then full width
  const lineHeight = 12.5;
  let y = height - 84;
  const lines: string[] = [];
  while (y > 250) {
    const fullWidth = y < imgY - 8;
    const wordCount = fullWidth ? 12 : 6;
    const words: string[] = [];
    for (let w = 0; w < wordCount; w++) {
      words.push(WORDS[Math.floor(rng() * WORDS.length)] as string);
    }
    lines.push(pdfText(words.join(' ')));
    y -= lineHeight;
  }
  ops.push(`BT /F1 10 Tf 0.13 0.13 0.13 rg ${fmt(lineHeight)} TL 36 ${height - 84} Td`);
  for (const line of lines) {
    ops.push(`(${line}) Tj T*`);
  }
  ops.push('ET');

  // 5. Vector chart: grid, filled wedges, a bezier curve and a polyline
  const chartX = 36;
  const chartY = 48;
  const chartW = width - 72;
  const chartH = 180;
  ops.push(`0.6 0.6 0.6 RG 0.5 w`);
  for (let i = 0; i <= 6; i++) {
    const gy = chartY + (chartH * i) / 6;
    ops.push(`${chartX} ${fmt(gy)} m ${chartX + chartW} ${fmt(gy)} l S`);
  }
  for (let i = 0; i <= 10; i++) {
    const gx = chartX + (chartW * i) / 10;
    ops.push(`${fmt(gx)} ${chartY} m ${fmt(gx)} ${chartY + chartH} l S`);
  }
  // Pie of 5 wedges approximated with bezier arcs
  const cx = chartX + 80;
  const cy = chartY + chartH / 2;
  const r = 60;
  let angle = 0;
  const colors = [
    '0.85 0.33 0.31',
    '0.98 0.74 0.02',
    '0.20 0.66 0.33',
    '0.26 0.52 0.96',
    '0.6 0.3 0.7',
  ];
  for (let i = 0; i < 5; i++) {
    const sweep = i === 4 ? Math.PI * 2 - angle : ((0.6 + rng() * 0.8) * (Math.PI * 2)) / 5;
    const a0 = angle;
    const a1 = angle + sweep;
    const k = (4 / 3) * Math.tan((a1 - a0) / 4);
    const p0x = cx + r * Math.cos(a0);
    const p0y = cy + r * Math.sin(a0);
    const p3x = cx + r * Math.cos(a1);
    const p3y = cy + r * Math.sin(a1);
    const c1x = p0x - k * r * Math.sin(a0);
    const c1y = p0y + k * r * Math.cos(a0);
    const c2x = p3x + k * r * Math.sin(a1);
    const c2y = p3y - k * r * Math.cos(a1);
    ops.push(
      `${colors[i]} rg ${fmt(cx)} ${fmt(cy)} m ${fmt(p0x)} ${fmt(p0y)} l ${fmt(c1x)} ${fmt(c1y)} ${fmt(c2x)} ${fmt(c2y)} ${fmt(p3x)} ${fmt(p3y)} c h f`
    );
    angle = a1;
  }
  // Line series
  ops.push('0.10 0.45 0.91 RG 1.5 w');
  const seriesX0 = chartX + 170;
  const seriesW = chartW - 180;
  let py = chartY + chartH / 2;
  ops.push(`${fmt(seriesX0)} ${fmt(py)} m`);
  for (let i = 1; i <= 60; i++) {
    py = Math.max(chartY + 4, Math.min(chartY + chartH - 4, py + (rng() - 0.5) * 24));
    ops.push(`${fmt(seriesX0 + (seriesW * i) / 60)} ${fmt(py)} l`);
  }
  ops.push('S');
  // Smooth curve
  ops.push(
    `0.85 0.33 0.31 RG 2 w ${fmt(seriesX0)} ${chartY + 20} m ${fmt(seriesX0 + seriesW * 0.3)} ${chartY + chartH} ${fmt(seriesX0 + seriesW * 0.6)} ${chartY} ${fmt(seriesX0 + seriesW)} ${chartY + chartH - 20} c S`
  );

  // 6. Footer
  ops.push(
    `BT /F1 8 Tf 0.4 0.4 0.4 rg 36 24 Td (${pdfText(`Synthetic test document ${label} / page ${pageNo}`)}) Tj ET`
  );

  return ops.join('\n');
}

function addContentPages(
  doc: mupdf.PDFDocument,
  options: SyntheticPdfOptions,
  pageCount: number,
  width: number,
  height: number,
  rotate: 0 | 90 | 180 | 270
): void {
  const rng = createRng(options.seed ?? 20261205);
  const label = options.label ?? 'ALLPDF';

  const resources = doc.newDictionary();
  const fonts = doc.newDictionary();
  fonts.put('F1', doc.addSimpleFont(new mupdf.Font('Helvetica'), 'Latin'));
  fonts.put('F2', doc.addSimpleFont(new mupdf.Font('Helvetica-Bold'), 'Latin'));
  resources.put('Font', fonts);

  const xobjects = doc.newDictionary();
  for (let i = 0; i < IMAGE_COUNT; i++) {
    xobjects.put(`Im${i}`, makeImage(doc, i, rng));
  }
  resources.put('XObject', xobjects);

  const mediabox: [number, number, number, number] = [0, 0, width, height];
  for (let i = 0; i < pageCount; i++) {
    const content = buildPageContent(i + 1, pageCount, label, width, height, rng);
    const pageObj = doc.addPage(mediabox, rotate, resources, content);
    doc.insertPage(-1, pageObj);
  }
}
