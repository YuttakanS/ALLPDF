import * as mupdf from 'mupdf';

/**
 * Phase 1H / H2b.1: the picture a page of the viewer must show, made in Node with
 * MuPDF and written here without the app's code (Reviewer S2).
 *
 * The viewer draws a page as 256 x 256 device-px tiles rendered one by one, so the
 * reference is put together the same way: MuPDF does not give the same pixels for a
 * whole page and for its tiles where a page has raster images (Reviewer N5), and the
 * tiles of the viewer are compared pixel for pixel.
 *
 * Sizes follow the viewer: the displayed page is round(points x zoom) CSS px, the
 * canvas round(css x DPR) device px, tile (c, r) starts at (256c, 256r) device px and
 * the edge tiles are cut at the canvas size. The page's /Rotate is part of MuPDF's
 * page transform. `rotation` turns the displayed page clockwise as the viewer's
 * rotate buttons do (H2b: the worker renders turned tiles on the turned page's grid).
 */
export const REFERENCE_TILE = 256;

export interface ReferenceImage {
  width: number;
  height: number;
  /** RGBA, row by row */
  rgba: Uint8Array;
}

/**
 * Page space -> the page turned clockwise by `rotation`, origin at its top left.
 * (u, v) = (x - x0, y - y0) on a W x H page: 90 -> (H - v, u), 180 -> (W - u, H - v),
 * 270 -> (v, W - u).
 */
function turnMatrix(bounds: number[], rotation: 0 | 90 | 180 | 270): mupdf.Matrix {
  const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = bounds;
  if (rotation === 90) return [0, 1, -1, 0, y1, -x0];
  if (rotation === 180) return [-1, 0, 0, -1, x1, y1];
  if (rotation === 270) return [0, -1, 1, 0, -y0, x1];
  return [1, 0, 0, 1, -x0, -y0];
}

export function renderReferencePage(
  bytes: ArrayBuffer,
  pageIndex: number,
  zoom: number,
  dpr: number,
  rotation: 0 | 90 | 180 | 270 = 0
): ReferenceImage {
  const doc = new mupdf.PDFDocument(bytes);
  try {
    const page = doc.loadPage(pageIndex);
    try {
      const bounds = page.getBounds(mupdf.Page.CROP_BOX);
      const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = bounds;
      // Page size in points as the app reads it (two decimals); CSS px rounded first
      const pointsW = Math.round(Math.abs(x1 - x0) * 100) / 100;
      const pointsH = Math.round(Math.abs(y1 - y0) * 100) / 100;
      const quarter = rotation === 90 || rotation === 270;
      const cssW = Math.round(pointsW * zoom);
      const cssH = Math.round(pointsH * zoom);
      const width = Math.round((quarter ? cssH : cssW) * dpr);
      const height = Math.round((quarter ? cssW : cssH) * dpr);
      const scale = zoom * dpr;
      const [a, b, c, d, e, f] = turnMatrix(bounds, rotation);
      const rgba = new Uint8Array(width * height * 4);
      for (let ty = 0; ty < height; ty += REFERENCE_TILE) {
        for (let tx = 0; tx < width; tx += REFERENCE_TILE) {
          const w = Math.min(REFERENCE_TILE, width - tx);
          const h = Math.min(REFERENCE_TILE, height - ty);
          // Page space -> turned page, origin at its top left -> zoom x DPR -> tile origin
          const ctm: mupdf.Matrix = [
            a * scale,
            b * scale,
            c * scale,
            d * scale,
            e * scale - tx,
            f * scale - ty,
          ];
          const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], true);
          try {
            pixmap.clear(255);
            const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
            try {
              page.run(dev, ctm);
              dev.close();
            } finally {
              dev.destroy();
            }
            const px = pixmap.getPixels();
            for (let row = 0; row < h; row++) {
              rgba.set(px.subarray(row * w * 4, (row + 1) * w * 4), ((ty + row) * width + tx) * 4);
            }
          } finally {
            pixmap.destroy();
          }
        }
      }
      return { width, height, rgba };
    } finally {
      page.destroy();
    }
  } finally {
    doc.destroy();
  }
}

export interface ImageDifference {
  /** Pixels whose RGB differs at all */
  differing: number;
  /** Largest channel difference (0..255) */
  maxDiff: number;
  /** First differing pixel, to find it in a picture */
  first: { x: number; y: number } | null;
}

/** Pixel-by-pixel RGB comparison of two images of the same size. */
export function compareRgba(a: Uint8Array, b: Uint8Array, width: number): ImageDifference {
  let differing = 0;
  let maxDiff = 0;
  let first: { x: number; y: number } | null = null;
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(
      Math.abs((a[i] as number) - (b[i] as number)),
      Math.abs((a[i + 1] as number) - (b[i + 1] as number)),
      Math.abs((a[i + 2] as number) - (b[i + 2] as number))
    );
    if (d > 0) {
      differing++;
      if (d > maxDiff) maxDiff = d;
      if (!first) first = { x: (i / 4) % width, y: Math.floor(i / 4 / width) };
    }
  }
  return { differing, maxDiff, first };
}
