import * as mupdf from 'mupdf';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { processWorkerRequest } from '../../src/workers/pdf.worker';
import type { WorkerAction, WorkerResponseEnvelope } from '../../src/shared/protocol';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';

/**
 * Phase 1H / H5: JavaScript inside a PDF is never run. The worker turns MuPDF's
 * script engine off for every document it opens, before anything else is done with
 * the document (also before a password is checked).
 */

let n = 0;
async function call(action: WorkerAction, payload: unknown): Promise<WorkerResponseEnvelope> {
  const { reply } = await processWorkerRequest({ id: `js${++n}`, action, payload });
  return reply;
}

describe('H5: disableJS on every open', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is called once for each opened document, and enableJS never', async () => {
    const disable = vi.spyOn(mupdf.PDFDocument.prototype, 'disableJS');
    const enable = vi.spyOn(mupdf.PDFDocument.prototype, 'enableJS');
    const files = [
      createSyntheticPdf({ pageCount: 1, width: 595, height: 842 }),
      createSyntheticPdf({ pageCount: 2, content: true, width: 842, height: 595 }),
    ];
    for (const [i, buffer] of files.entries()) {
      const open = await call('DOC_OPEN', { docId: `js-doc-${i}`, buffer });
      expect(open.success).toBe(true);
      expect(disable).toHaveBeenCalledTimes(i + 1);
      await call('PAGE_RENDER_TILE', { docId: `js-doc-${i}`, pageIndex: 0, rotation: 0, tileX: 0, tileY: 0, zoom: 1, dpr: 1 });
      await call('DOC_CLOSE', { docId: `js-doc-${i}` });
    }
    expect(enable).not.toHaveBeenCalled();
  });

  it('is called before the password is checked, also when the password is wrong or missing', async () => {
    const order: string[] = [];
    vi.spyOn(mupdf.PDFDocument.prototype, 'disableJS').mockImplementation(function (this: mupdf.PDFDocument) {
      order.push('disableJS');
    });
    const auth = mupdf.PDFDocument.prototype.authenticatePassword;
    vi.spyOn(mupdf.PDFDocument.prototype, 'authenticatePassword').mockImplementation(function (
      this: mupdf.PDFDocument,
      password: string
    ) {
      order.push('authenticate');
      return auth.call(this, password);
    });
    const locked = () => createSyntheticPdf({ pageCount: 1, width: 595, height: 842, password: 'secret' });

    expect((await call('DOC_OPEN', { docId: 'js-locked-1', buffer: locked() })).success).toBe(false);
    expect((await call('DOC_OPEN', { docId: 'js-locked-2', buffer: locked(), password: 'nope' })).success).toBe(false);
    expect((await call('DOC_OPEN', { docId: 'js-locked-3', buffer: locked(), password: 'secret' })).success).toBe(true);
    expect(order).toEqual(['disableJS', 'disableJS', 'authenticate', 'disableJS', 'authenticate']);
    await call('DOC_CLOSE', { docId: 'js-locked-3' });
  });
});
