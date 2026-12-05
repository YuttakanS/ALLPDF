import { describe, expect, it } from 'vitest';
import { DIFF_BLOCK, TURNED_MATCH, diffStats, turnedMismatches } from '../helpers/image-diff';
import { compareRgba } from '../helpers/reference-tiles';

/**
 * Phase 1H / H2b.1 (Reviewer S3): one tile in the wrong place passes the whole-image
 * limits of the turned-page comparison; the exact comparison with MuPDF tiles that
 * rotation.metrics.spec.ts also makes catches it, and the block statistics point at it.
 */

/** A page-like image: tinted background and dark "text" strokes that differ per tile. */
function pageImage(width: number, height: number): Uint8ClampedArray {
  const px = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const tile = Math.floor(x / DIFF_BLOCK) * 31 + Math.floor(y / DIFF_BLOCK) * 17;
      // Lines of text: 2 px strokes every 18 px, broken into words, shifted per tile
      const line = (y + tile) % 18 < 2;
      const word = (x + tile * 7) % 60 < 42;
      const ink = line && word;
      px[i] = ink ? 30 : 247;
      px[i + 1] = ink ? 30 : 244;
      px[i + 2] = ink ? 40 : 236;
      px[i + 3] = 255;
    }
  }
  return px;
}

/** Copies the block at (sx, sy) over the block at (dx, dy): a tile drawn in the wrong place. */
function misplaceTile(
  px: Uint8ClampedArray,
  width: number,
  sx: number,
  sy: number,
  dx: number,
  dy: number
) {
  const out = new Uint8ClampedArray(px);
  for (let y = 0; y < DIFF_BLOCK; y++) {
    const from = ((sy + y) * width + sx) * 4;
    out.set(px.subarray(from, from + DIFF_BLOCK * 4), ((dy + y) * width + dx) * 4);
  }
  return out;
}

describe('turned-page image comparison', () => {
  // The size of a Letter page at 400 % (DPR 1), as in rotation.metrics.spec.ts
  const W = 2448;
  const H = 3168;
  const page = pageImage(W, H);

  it('equal images match', () => {
    const s = diffStats(page, page, W, H, DIFF_BLOCK);
    expect(s.maxBlockMean).toBe(0);
    expect(turnedMismatches(s)).toEqual([]);
  });

  it('one tile in the wrong place passes the whole-image limits; the exact comparison catches it', () => {
    const wrong = misplaceTile(page, W, 512, 768, 1024, 1280);
    const s = diffStats(page, wrong, W, H, DIFF_BLOCK);
    expect(s.meanDiff).toBeLessThanOrEqual(TURNED_MATCH.meanDiffMax);
    expect(s.bigShare).toBeLessThanOrEqual(TURNED_MATCH.bigShareMax);
    expect(turnedMismatches(s)).toEqual([]);
    // The block statistics point at it
    expect(s.maxBlockAt).toEqual([1024, 1280]);
    expect(s.maxBlockMean).toBeGreaterThan(10);
    // The exact comparison catches it, inside that tile
    const exact = compareRgba(new Uint8Array(page.buffer), new Uint8Array(wrong.buffer), W);
    expect(exact.differing).toBeGreaterThan(0);
    expect(exact.first?.x).toBeGreaterThanOrEqual(1024);
    expect(exact.first?.y).toBeGreaterThanOrEqual(1280);
  });

  it('an edge tile (cut at the page edge) in the wrong place is caught too', () => {
    // Bottom-right block is 144 x 96 px; draw the block above it there
    const edgeX = Math.floor(W / DIFF_BLOCK) * DIFF_BLOCK;
    const edgeY = Math.floor(H / DIFF_BLOCK) * DIFF_BLOCK;
    const wrong = new Uint8ClampedArray(page);
    for (let y = edgeY; y < H; y++) {
      for (let x = edgeX; x < W; x++) {
        const i = (y * W + x) * 4;
        const j = ((y - DIFF_BLOCK) * W + x) * 4;
        wrong.set(page.subarray(j, j + 4), i);
      }
    }
    const s = diffStats(page, wrong, W, H, DIFF_BLOCK);
    expect(s.maxBlockAt).toEqual([edgeX, edgeY]);
    const exact = compareRgba(new Uint8Array(page.buffer), new Uint8Array(wrong.buffer), W);
    expect(exact.differing).toBeGreaterThan(0);
    // First differing pixel inside the edge tile
    expect(exact.first?.x).toBeGreaterThanOrEqual(edgeX);
    expect(exact.first?.y).toBeGreaterThanOrEqual(edgeY);
  });

  it('scattered anti-aliasing differences on edge pixels stay inside every limit', () => {
    // 1 pixel in 2,000 off by 200 (more than measured: 0.00052 share), spread evenly
    const noisy = new Uint8ClampedArray(page);
    for (let p = 0; p < W * H; p += 2000) noisy[p * 4] = Math.abs((noisy[p * 4] as number) - 200);
    expect(turnedMismatches(diffStats(page, noisy, W, H, DIFF_BLOCK))).toEqual([]);
  });
});
