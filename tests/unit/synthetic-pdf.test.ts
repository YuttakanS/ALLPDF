import { describe, it, expect } from 'vitest';
import * as mupdf from 'mupdf';
import { CONTENT_BACKGROUND_RGB, createSyntheticPdf } from '../helpers/synthetic-pdf';

/**
 * Phase 1H / H0: the content-mode synthetic PDF must contain real text, a raster
 * image and vector art on every page, and no pure white pixel (tests rely on
 * pure white meaning "tile not rendered").
 */
describe('H0: synthetic content PDF generator', () => {
  it('creates pages with text, an image and vector content', () => {
    const buf = createSyntheticPdf({ pageCount: 3, content: true, label: 'DOC-A' });
    const doc = new mupdf.PDFDocument(buf);
    expect(doc.countPages()).toBe(3);

    const page = doc.loadPage(1);
    const text = page.toStructuredText('preserve-images').asJSON();
    const parsed = JSON.parse(text) as { blocks: Array<{ type: string }> };
    expect(parsed.blocks.some((b) => b.type === 'image')).toBe(true);

    const plain = page.toStructuredText('').asText();
    expect(plain).toContain('DOC-A - Page 2 of 3');
    expect(plain.split('\n').filter((l) => l.trim().length > 0).length).toBeGreaterThan(30);

    const pageObj = (page as mupdf.PDFPage).getObject();
    const contents = pageObj.get('Contents').readStream().asString();
    expect(contents).toContain(' c'); // bezier curve operator
    expect(contents).toMatch(/\bre f\b/); // filled rectangle
    expect(contents).toMatch(/\bDo\b/); // image XObject
  });

  it('renders with no pure white pixel and many colours', () => {
    const buf = createSyntheticPdf({ pageCount: 1, content: true });
    const doc = new mupdf.PDFDocument(buf);
    const pix = doc
      .loadPage(0)
      .toPixmap(mupdf.Matrix.scale(0.5, 0.5), mupdf.ColorSpace.DeviceRGB, false);
    const px = pix.getPixels();
    const n = pix.getNumberOfComponents();
    let white = 0;
    const colours = new Set<number>();
    for (let i = 0; i + 2 < px.length; i += n) {
      const r = px[i] as number;
      const g = px[i + 1] as number;
      const b = px[i + 2] as number;
      if (r === 255 && g === 255 && b === 255) white++;
      colours.add((r << 16) | (g << 8) | b);
    }
    expect(white).toBe(0);
    expect(colours.size).toBeGreaterThan(500);
    // Bottom-left corner (below the footer) shows the tinted background
    const o = (pix.getHeight() - 2) * pix.getStride() + 2 * n;
    for (let c = 0; c < 3; c++) {
      expect(Math.abs((px[o + c] as number) - CONTENT_BACKGROUND_RGB[c]!)).toBeLessThanOrEqual(2);
    }
  });

  it('is deterministic for the same options and keeps blank mode unchanged', () => {
    const a = new Uint8Array(createSyntheticPdf({ pageCount: 5, content: true, seed: 7 }));
    const b = new Uint8Array(createSyntheticPdf({ pageCount: 5, content: true, seed: 7 }));
    expect(a.length).toBe(b.length);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);

    const blank = new mupdf.PDFDocument(createSyntheticPdf({ pageCount: 2 }));
    expect(blank.countPages()).toBe(2);
    expect(blank.loadPage(0).toStructuredText('').asText().trim()).toBe('');
  });

  it('builds 100 and 500 page files', () => {
    for (const pageCount of [100, 500]) {
      const t0 = performance.now();
      const buf = createSyntheticPdf({ pageCount, content: true });
      const ms = performance.now() - t0;
      const doc = new mupdf.PDFDocument(buf);
      expect(doc.countPages()).toBe(pageCount);
      console.log(
        `[H0] synthetic content PDF ${pageCount} pages: ${(buf.byteLength / 1024 / 1024).toFixed(2)} MB, generated in ${ms.toFixed(0)} ms`
      );
    }
  }, 60_000);
});
