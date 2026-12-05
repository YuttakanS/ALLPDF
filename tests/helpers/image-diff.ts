/**
 * Phase 1H / H2b.1: statistics of the difference between two RGBA images of the same
 * size, for the turned-page comparison of rotation.metrics.spec.ts (Reviewer S3).
 *
 * Self-contained on purpose (no imports, no outer names): the spec runs it inside the
 * page from its source text, and tests/unit/image-diff.test.ts runs it in Node.
 *
 * Whole-image numbers (mean, share of pixels off by more than 64) catch a page drawn
 * wrong as a whole but not one tile in the wrong place: one 256 px tile is under 1 %
 * of a page at 400 % (tests/unit/image-diff.test.ts). `maxBlockMean`, the largest mean
 * difference of a 256 x 256 block on the displayed tile grid, is reported but is no
 * limit: where a page has a raster image, MuPDF samples it per tile origin (Reviewer
 * N5), so the turned upright picture and the page rendered turned differ there; the
 * landscape page turned 90 degrees has a block mean of 10.3 while its tiles equal
 * MuPDF's exactly. One wrong tile is caught by the exact comparison with MuPDF tiles
 * (tests/helpers/reference-tiles.ts) that rotation.metrics.spec.ts makes as well.
 */
export interface DiffStats {
  width: number;
  height: number;
  /** Mean over all pixels of the largest channel difference (0..255) */
  meanDiff: number;
  /** Share of pixels whose largest channel difference is above 64 */
  bigShare: number;
  maxDiff: number;
  /** Pure white pixels in `b` and in `a` (white = not drawn on content pages) */
  white: number;
  uprightWhite: number;
  /** Largest mean difference of one block, and where that block starts */
  maxBlockMean: number;
  maxBlockAt: [number, number];
}

export const DIFF_BLOCK = 256;

export function diffStats(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  width: number,
  height: number,
  block: number
): DiffStats {
  const cols = Math.ceil(width / block);
  const rows = Math.ceil(height / block);
  const blockSum = new Float64Array(cols * rows);
  const blockCount = new Float64Array(cols * rows);
  let sum = 0;
  let big = 0;
  let max = 0;
  let white = 0;
  let uprightWhite = 0;
  for (let y = 0; y < height; y++) {
    const rowBlock = Math.floor(y / block) * cols;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const d = Math.max(
        Math.abs((a[i] as number) - (b[i] as number)),
        Math.abs((a[i + 1] as number) - (b[i + 1] as number)),
        Math.abs((a[i + 2] as number) - (b[i + 2] as number))
      );
      sum += d;
      if (d > 64) big++;
      if (d > max) max = d;
      if (b[i] === 255 && b[i + 1] === 255 && b[i + 2] === 255) white++;
      if (a[i] === 255 && a[i + 1] === 255 && a[i + 2] === 255) uprightWhite++;
      const k = rowBlock + Math.floor(x / block);
      blockSum[k] = (blockSum[k] as number) + d;
      blockCount[k] = (blockCount[k] as number) + 1;
    }
  }
  let maxBlockMean = 0;
  let maxBlockAt: [number, number] = [0, 0];
  for (let k = 0; k < blockSum.length; k++) {
    const mean = (blockSum[k] as number) / Math.max(1, blockCount[k] as number);
    if (mean > maxBlockMean) {
      maxBlockMean = mean;
      maxBlockAt = [(k % cols) * block, Math.floor(k / cols) * block];
    }
  }
  const pixels = width * height;
  return {
    width,
    height,
    meanDiff: sum / pixels,
    bigShare: big / pixels,
    maxDiff: max,
    white,
    uprightWhite,
    maxBlockMean,
    maxBlockAt,
  };
}

/**
 * Limits for a turned page against the turned 0-degree page (rotation.metrics.spec.ts).
 * Measured on its three documents (Chromium, Windows): mean difference 0.02-0.22,
 * share of pixels off by more than 64 at most 0.00052 (single edge pixels of glyphs and
 * lines), no white pixel. A page drawn in the wrong place or wrong way round gives a
 * mean of tens. One tile in the wrong place stays inside these limits: the exact
 * comparison with MuPDF tiles catches it.
 */
export const TURNED_MATCH = {
  meanDiffMax: 1,
  bigShareMax: 0.002,
};

/** Names of the limits of TURNED_MATCH that `s` breaks (empty: the images match). */
export function turnedMismatches(s: DiffStats): string[] {
  const out: string[] = [];
  if (s.white > 0) out.push(`white pixels ${s.white}`);
  if (s.uprightWhite > 0) out.push(`white pixels at 0 degrees ${s.uprightWhite}`);
  if (s.meanDiff > TURNED_MATCH.meanDiffMax) out.push(`mean difference ${s.meanDiff.toFixed(3)}`);
  if (s.bigShare > TURNED_MATCH.bigShareMax) out.push(`share off by > 64 ${s.bigShare.toFixed(5)}`);
  return out;
}
