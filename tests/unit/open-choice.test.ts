import { describe, expect, it } from 'vitest';
import { choosePdfToOpen, isPdfFile } from '../../src/app/state/document-opener';

/** Phase 1H / H1b: which dropped file the start screen opens. */
const f = (name: string, type = '') => ({ name, type });

describe('H1b: choosing the dropped file to open', () => {
  it('recognises PDFs by MIME type or extension', () => {
    expect(isPdfFile(f('a.pdf'))).toBe(true);
    expect(isPdfFile(f('A.PDF'))).toBe(true);
    expect(isPdfFile(f('scan', 'application/pdf'))).toBe(true);
    expect(isPdfFile(f('note.txt', 'text/plain'))).toBe(false);
    expect(isPdfFile(f('photo.png', 'image/png'))).toBe(false);
  });

  it('opens the first PDF in drop order and reports the rest as ignored', () => {
    const files = [f('note.txt', 'text/plain'), f('one.pdf'), f('two.pdf'), f('img.png', 'image/png')];
    const { pdf, ignored } = choosePdfToOpen(files);
    expect(pdf).toBe(files[1]);
    expect(ignored).toEqual([files[0], files[2], files[3]]);
  });

  it('opens nothing when no file is a PDF', () => {
    const files = [f('note.txt', 'text/plain')];
    expect(choosePdfToOpen(files)).toEqual({ pdf: null, ignored: files });
  });
});
