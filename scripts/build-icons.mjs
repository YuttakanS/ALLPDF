/* global console, URL */
// Phase 1H / H5: draws the PWA icons (public/pwa-192.png, public/pwa-512.png) with
// MuPDF, which the project already has: a blue tile, a white sheet with a folded
// corner and the letters PDF. The same input gives the same files.
//
//   node scripts/build-icons.mjs
import { writeFileSync } from 'node:fs';
import * as mupdf from 'mupdf';

const BLUE = [0x1a / 255, 0x73 / 255, 0xe8 / 255];
const WHITE = [1, 1, 1];
const FOLD = [0.78, 0.86, 0.98];

/** Everything is drawn in a 512 x 512 square and scaled to `size`. */
function draw(size) {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, size, size], false);
  pixmap.clear(255);
  const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
  const ctm = mupdf.Matrix.scale(size / 512, size / 512);
  const rgb = mupdf.ColorSpace.DeviceRGB;

  // The tile fills the square: launchers cut their own shape (maskable-safe content)
  const tile = new mupdf.Path();
  tile.rect(0, 0, 512, 512);
  device.fillPath(tile, false, ctm, rgb, BLUE, 1);

  // Sheet with the top right corner cut off
  const sheet = new mupdf.Path();
  sheet.moveTo(136, 96);
  sheet.lineTo(312, 96);
  sheet.lineTo(376, 160);
  sheet.lineTo(376, 416);
  sheet.lineTo(136, 416);
  sheet.closePath();
  device.fillPath(sheet, false, ctm, rgb, WHITE, 1);

  const fold = new mupdf.Path();
  fold.moveTo(312, 96);
  fold.lineTo(376, 160);
  fold.lineTo(312, 160);
  fold.closePath();
  device.fillPath(fold, false, ctm, rgb, FOLD, 1);

  // "PDF", bold, centred on the sheet (text space has y up: flip it)
  const font = new mupdf.Font('Helvetica-Bold');
  const fontSize = 92;
  const width =
    [...'PDF'].reduce(
      (w, ch) => w + font.advanceGlyph(font.encodeCharacter(ch.codePointAt(0)), 0),
      0
    ) * fontSize;
  const text = new mupdf.Text();
  text.showString(font, [fontSize, 0, 0, -fontSize, 256 - width / 2, 330], 'PDF');
  device.fillText(text, ctm, rgb, BLUE, 1);

  device.close();
  const png = pixmap.asPNG();
  device.destroy();
  pixmap.destroy();
  return png;
}

for (const size of [192, 512]) {
  const png = draw(size);
  writeFileSync(new URL(`../public/pwa-${size}.png`, import.meta.url), png);
  console.log(`public/pwa-${size}.png ${png.length} bytes`);
}
