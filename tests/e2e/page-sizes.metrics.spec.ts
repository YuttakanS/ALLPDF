import { test } from '@playwright/test';
import { expectRendersOncePerTile } from '../helpers/tile-checks';

/**
 * Phase 1H / H2b.1: page sizes other than Letter (PLAN: test files are not Letter
 * only; A4 is the size Thai users have most).
 *
 * Renders per tile (Reviewer S1): tiles were asked for with the default Letter size
 * before the real page size arrived, so A4 and other sizes rendered edge tiles twice
 * (1.08-1.30 renders per tile on open) while the Letter-only tests saw 1.00. Renders
 * are counted per tile actually needed (page, tile origin, zoom x DPR, rotation), not
 * per worker key with the tile size in it.
 */
const SIZES = [
  { name: 'A4 portrait', width: 595, height: 842 },
  { name: 'A4 landscape', width: 842, height: 595 },
];

for (const dpr of [1, 2]) {
  test.describe(`DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    for (const size of SIZES) {
      test(`${size.name}, 100 pages: each tile is rendered about once on open, scroll and zoom`, async ({ page }) => {
        await expectRendersOncePerTile(page, 100, { width: size.width, height: size.height });
      });
    }
  });
}
