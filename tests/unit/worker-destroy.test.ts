import * as mupdf from 'mupdf';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { processWorkerRequest } from '../../src/workers/pdf.worker';
import type { WorkerAction, WorkerResponseEnvelope } from '../../src/shared/protocol';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';

/**
 * Phase 1H / H2b: the worker frees every MuPDF Page, Pixmap and DrawDevice it creates
 * for a request right after use, on success and on error, exactly once. Without it
 * they were freed only when the garbage collector ran their finalizers, and MuPDF's
 * WebAssembly heap grew from 22 to 55 MB over 500 tiles (ADR-002 part 2).
 */

let n = 0;
async function call(action: WorkerAction, payload: unknown): Promise<WorkerResponseEnvelope> {
  const { reply } = await processWorkerRequest({ id: `d${++n}`, action, payload });
  return reply;
}

/** The objects a prototype method is called on (the spy calls through to MuPDF). */
function track(proto: object, method: string): { readonly calls: unknown[] } {
  const spy = vi.spyOn(proto as Record<string, () => unknown>, method);
  return {
    get calls() {
      return spy.mock.contexts;
    },
  };
}

/** Every page the worker loaded, from PDFDocument.loadPage */
function trackLoadedPages(): unknown[] {
  const pages: unknown[] = [];
  const original = mupdf.PDFDocument.prototype.loadPage;
  vi.spyOn(mupdf.PDFDocument.prototype, 'loadPage').mockImplementation(function (
    this: mupdf.PDFDocument,
    i
  ) {
    const page = original.call(this, i);
    pages.push(page);
    return page;
  });
  return pages;
}

function expectEachOnce(
  created: unknown[],
  destroyedBy: { readonly calls: unknown[] },
  what: string
) {
  const destroyed = destroyedBy.calls;
  expect(destroyed.length, `${what}: destroy calls`).toBe(created.length);
  expect(new Set(destroyed).size, `${what}: destroyed twice`).toBe(destroyed.length);
  for (const obj of created) expect(destroyed.includes(obj), `${what}: not destroyed`).toBe(true);
}

async function openDoc(docId: string, pageCount = 3) {
  const r = await call('DOC_OPEN', {
    docId,
    buffer: createSyntheticPdf({ pageCount, content: true }),
  });
  expect(r.success).toBe(true);
}

const tile = (docId: string, row: number) => ({
  docId,
  pageIndex: 0,
  rotation: 0 as const,
  tileX: 0,
  tileY: row * 64,
  tileW: 64,
  tileH: 64,
  scale: 1,
  generation: 1,
  priority: 'visible' as const,
});

describe('H2b: worker frees MuPDF objects', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('tiles, thumbnails and page sizes: every Page and Pixmap is destroyed exactly once', async () => {
    await openDoc('free1');
    const pages = trackLoadedPages();
    const pageDestroys = track(mupdf.Page.prototype, 'destroy');
    const pixmapDestroys = track(mupdf.Pixmap.prototype, 'destroy');
    const deviceDestroys = track(mupdf.DrawDevice.prototype, 'destroy');

    for (let row = 0; row < 5; row++)
      expect((await call('PAGE_RENDER_TILE', tile('free1', row))).success).toBe(true);
    expect(
      (await call('PAGE_RENDER_THUMBNAIL', { docId: 'free1', pageIndex: 1, maxDim: 40 })).success
    ).toBe(true);
    expect((await call('DOC_PAGE_SIZES', { docId: 'free1' })).success).toBe(true);

    // 5 tiles, 1 thumbnail, 3 pages measured
    expect(pages).toHaveLength(9);
    expectEachOnce(pages, pageDestroys, 'Page');
    expect(pixmapDestroys.calls).toHaveLength(6); // 5 tiles + 1 thumbnail
    expect(new Set(pixmapDestroys.calls).size).toBe(6);
    expect(deviceDestroys.calls).toHaveLength(5);
    await call('DOC_CLOSE', { docId: 'free1' });
  });

  it('a tile whose drawing throws still frees its Page, Pixmap and DrawDevice', async () => {
    await openDoc('free2');
    const pages = trackLoadedPages();
    const pageDestroys = track(mupdf.Page.prototype, 'destroy');
    const pixmapDestroys = track(mupdf.Pixmap.prototype, 'destroy');
    const deviceDestroys = track(mupdf.DrawDevice.prototype, 'destroy');
    vi.spyOn(mupdf.Page.prototype, 'run').mockImplementationOnce(() => {
      throw new Error('broken content stream');
    });

    const r = await call('PAGE_RENDER_TILE', tile('free2', 0));
    expect(r.success).toBe(false);
    expectEachOnce(pages, pageDestroys, 'Page');
    expect(pixmapDestroys.calls).toHaveLength(1);
    expect(deviceDestroys.calls).toHaveLength(1);
    await call('DOC_CLOSE', { docId: 'free2' });
  });

  it('a thumbnail whose rendering throws still frees its Page', async () => {
    await openDoc('free3');
    const pages = trackLoadedPages();
    const pageDestroys = track(mupdf.Page.prototype, 'destroy');
    vi.spyOn(mupdf.PDFPage.prototype, 'toPixmap').mockImplementationOnce(() => {
      throw new Error('out of memory');
    });
    const r = await call('PAGE_RENDER_THUMBNAIL', { docId: 'free3', pageIndex: 0, maxDim: 40 });
    expect(r.success).toBe(false);
    expect(pages).toHaveLength(1);
    expectEachOnce(pages, pageDestroys, 'Page');
    await call('DOC_CLOSE', { docId: 'free3' });
  });

  it('export frees the pages it loads to set their rotation', async () => {
    await openDoc('free4');
    const pages = trackLoadedPages();
    const pageDestroys = track(mupdf.Page.prototype, 'destroy');
    const r = await call('DOC_EXPORT_PAGES', {
      pages: [
        { sourceDocId: 'free4', sourcePageIndex: 0, rotationDelta: 90 },
        { sourceDocId: 'free4', sourcePageIndex: 1, rotationDelta: 0 },
        { sourceDocId: 'free4', sourcePageIndex: 2, rotationDelta: 180 },
      ],
    });
    expect(r.success).toBe(true);
    expect(pages).toHaveLength(2);
    expectEachOnce(pages, pageDestroys, 'Page');
    await call('DOC_CLOSE', { docId: 'free4' });
  });

  it('the document of the request stays usable (nothing in use is destroyed)', async () => {
    await openDoc('free5');
    for (let i = 0; i < 3; i++)
      expect((await call('PAGE_RENDER_TILE', tile('free5', i))).success).toBe(true);
    const again = await call('PAGE_RENDER_TILE', tile('free5', 0));
    expect(again.success).toBe(true);
    await call('DOC_CLOSE', { docId: 'free5' });
  });
});
