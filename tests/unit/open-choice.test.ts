import { afterEach, describe, expect, it, vi } from 'vitest';
import { PdfDocument, WorkerClient } from '../../src/engine';
import { choosePdfToOpen, isPdfFile, looksLikePdf } from '../../src/app/state/document-opener';
import { SessionStore } from '../../src/app/state/session-store';
import {
  createViewerCommands,
  defaultViewerCommandDeps,
} from '../../src/app/state/use-viewer-commands';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';
import { NodeWorkerTransport } from '../helpers/test-transport';

/** Phase 1H / H1b: which dropped file the start screen opens. */
const f = (name: string, type = '', body: string | Uint8Array<ArrayBuffer> = 'not a pdf') =>
  new File([typeof body === 'string' ? new TextEncoder().encode(body) : body], name, { type });

describe('H1b: choosing the dropped file to open', () => {
  it('recognises PDFs by MIME type or extension', () => {
    expect(isPdfFile(f('a.pdf'))).toBe(true);
    expect(isPdfFile(f('A.PDF'))).toBe(true);
    expect(isPdfFile(f('scan', 'application/pdf'))).toBe(true);
    expect(isPdfFile(f('note.txt', 'text/plain'))).toBe(false);
    expect(isPdfFile(f('photo.png', 'image/png'))).toBe(false);
  });

  it('opens the first PDF in drop order and reports the rest as ignored', async () => {
    const files = [
      f('note.txt', 'text/plain'),
      f('one.pdf'),
      f('two.pdf'),
      f('img.png', 'image/png'),
    ];
    const { pdf, ignored } = await choosePdfToOpen(files);
    expect(pdf).toBe(files[1]);
    expect(ignored).toEqual([files[0], files[2], files[3]]);
  });

  it('opens nothing when no file is a PDF', async () => {
    const files = [f('note.txt', 'text/plain')];
    expect(await choosePdfToOpen(files)).toEqual({ pdf: null, ignored: files });
  });
});

describe('H1b.1: PDFs without a .pdf name or MIME type', () => {
  it('recognises a PDF by its %PDF- header', async () => {
    expect(await looksLikePdf(f('report', '', '%PDF-1.7\n%rest of the file'))).toBe(true);
    expect(await looksLikePdf(f('report', 'application/octet-stream', '%PDF-2.0'))).toBe(true);
    expect(await looksLikePdf(f('report', '', 'hello world'))).toBe(false);
    expect(await looksLikePdf(f('short', '', '%PDF'))).toBe(false);
    expect(await looksLikePdf(f('empty', '', ''))).toBe(false);
    expect(await looksLikePdf(f('named.pdf'))).toBe(true); // name alone still counts
  });

  it('reads only the first 5 bytes, and nothing when the name or MIME type already says PDF', async () => {
    const big = new Uint8Array(1024 * 1024);
    big.set(new TextEncoder().encode('%PDF-1.4'));
    const file = f('report', '', big);
    const slice = vi.spyOn(file, 'slice');
    const whole = vi.spyOn(file, 'arrayBuffer');
    expect(await looksLikePdf(file)).toBe(true);
    expect(slice).toHaveBeenCalledTimes(1);
    expect(slice).toHaveBeenCalledWith(0, 5);
    expect(whole).not.toHaveBeenCalled();

    const named = f('a.pdf', 'application/pdf');
    const namedSlice = vi.spyOn(named, 'slice');
    expect(await looksLikePdf(named)).toBe(true);
    expect(namedSlice).not.toHaveBeenCalled();
  });

  it('a dropped "report" with an empty MIME type is the file to open', async () => {
    const files = [f('note.txt', 'text/plain'), f('report', '', '%PDF-1.7 ...'), f('two.pdf')];
    const { pdf, ignored } = await choosePdfToOpen(files);
    expect(pdf).toBe(files[1]);
    expect(ignored).toEqual([files[0], files[2]]);
  });

  describe('merging into an open document', () => {
    const client = new WorkerClient(new NodeWorkerTransport());
    const stores: SessionStore[] = [];
    afterEach(async () => {
      for (const s of stores.splice(0)) await s.endSession();
    });

    it('merges a dropped "report" with an empty MIME type and skips a non-PDF', async () => {
      const store = new SessionStore();
      stores.push(store);
      await store.openSession(
        await PdfDocument.open(createSyntheticPdf({ pageCount: 2 }), { client }),
        'a.pdf'
      );
      const opened: number[] = [];
      const commands = createViewerCommands(store, (k) => k, {
        ...defaultViewerCommandDeps,
        openMergeDocument: async (buffer, primary) => {
          opened.push(buffer.byteLength);
          return defaultViewerCommandDeps.openMergeDocument(buffer, primary);
        },
      });
      const report = new File([createSyntheticPdf({ pageCount: 3 })], 'report', { type: '' });
      await commands.addFiles([f('notes', '', 'hello'), report]);
      expect(opened).toEqual([report.size]);
      expect(store.getState().docs.size).toBe(2);
    });
  });
});
