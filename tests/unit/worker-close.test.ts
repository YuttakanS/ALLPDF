import * as mupdf from 'mupdf';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getActiveDocCount, processWorkerRequest } from '../../src/workers/pdf.worker';
import type { WorkerAction, WorkerResponseEnvelope } from '../../src/shared/protocol';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';

/**
 * Phase 1H / H3: DOC_CLOSE frees the MuPDF document at once (destroy()), not when the
 * garbage collector gets to it. Opening and closing files must leave nothing behind.
 */

let n = 0;
async function call(action: WorkerAction, payload: unknown): Promise<WorkerResponseEnvelope> {
  const { reply } = await processWorkerRequest({ id: `c${++n}`, action, payload });
  return reply;
}

describe('H3: DOC_CLOSE', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('20 rounds of open, render and close: no document left, each destroyed exactly once', async () => {
    const destroy = vi.spyOn(mupdf.Document.prototype, 'destroy');
    const before = getActiveDocCount();
    for (let round = 0; round < 20; round++) {
      const docId = `close${round}`;
      // A4 portrait and landscape in turn
      const [width, height] = round % 2 === 0 ? [595, 842] : [842, 595];
      const open = await call('DOC_OPEN', {
        docId,
        buffer: createSyntheticPdf({ pageCount: 3, content: true, width, height }),
      });
      expect(open.success).toBe(true);
      expect(getActiveDocCount()).toBe(before + 1);
      const tile = await call('PAGE_RENDER_TILE', {
        docId,
        pageIndex: 1,
        rotation: 0,
        tileX: 0,
        tileY: 0,
        tileW: 64,
        tileH: 64,
        scale: 1,
        generation: 1,
        priority: 'visible',
      });
      expect(tile.success).toBe(true);
      expect((await call('DOC_CLOSE', { docId })).success).toBe(true);
      expect(getActiveDocCount()).toBe(before);
    }
    expect(destroy.mock.contexts).toHaveLength(20);
    expect(new Set(destroy.mock.contexts).size).toBe(20);
  });

  it('closing twice, or a document that was never opened, destroys nothing and succeeds', async () => {
    await call('DOC_OPEN', { docId: 'twice', buffer: createSyntheticPdf({ pageCount: 1 }) });
    const destroy = vi.spyOn(mupdf.Document.prototype, 'destroy');
    expect((await call('DOC_CLOSE', { docId: 'twice' })).success).toBe(true);
    expect((await call('DOC_CLOSE', { docId: 'twice' })).success).toBe(true);
    expect((await call('DOC_CLOSE', { docId: 'never-opened' })).success).toBe(true);
    expect(destroy.mock.contexts).toHaveLength(1);
  });

  it('a request for a closed document fails with an error, it does not touch freed memory', async () => {
    await call('DOC_OPEN', { docId: 'gone', buffer: createSyntheticPdf({ pageCount: 1 }) });
    await call('DOC_CLOSE', { docId: 'gone' });
    const r = await call('PAGE_RENDER_THUMBNAIL', { docId: 'gone', pageIndex: 0, maxDim: 40 });
    expect(r.success).toBe(false);
    expect((await call('DOC_PAGE_SIZES', { docId: 'gone' })).success).toBe(false);
  });
});
