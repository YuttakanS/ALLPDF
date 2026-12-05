import { afterEach, describe, expect, it, vi } from 'vitest';
import { PdfDocument, WorkerClient } from '../../src/engine';
import type { IWorkerTransport } from '../../src/engine/worker-client';
import { DEFAULT_SIZE, selectPageLayouts } from '../../src/app/state/selectors';
import { SessionStore } from '../../src/app/state/session-store';
import { createWorkerDispatcher } from '../../src/workers/pdf.worker';
import type {
  DocPageSizesResult,
  WorkerAction,
  WorkerRequestEnvelope,
  WorkerResponseEnvelope,
} from '../../src/shared/protocol';
import { createMixedSizePdf, createSyntheticPdf } from '../helpers/synthetic-pdf';
import { NodeWorkerTransport } from '../helpers/test-transport';

/** Phase 1H / H2b: page sizes come in one request per document (DOC_PAGE_SIZES). */

class CountingTransport implements IWorkerTransport {
  readonly sent: Partial<Record<WorkerAction, number>> = {};
  private readonly inner = new NodeWorkerTransport();
  get onmessage() {
    return this.inner.onmessage;
  }
  set onmessage(h) {
    this.inner.onmessage = h;
  }
  postMessage(message: WorkerRequestEnvelope, transfer?: Transferable[]): void {
    this.sent[message.action] = (this.sent[message.action] ?? 0) + 1;
    this.inner.postMessage(message, transfer);
  }
}

async function waitFor(cond: () => boolean, ms = 20_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const stores: SessionStore[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) await s.endSession();
});

describe('H2b: DOC_PAGE_SIZES', () => {
  it('opening a 500-page file sends one size request; a merged file one more', async () => {
    const transport = new CountingTransport();
    const client = new WorkerClient(transport);
    const store = new SessionStore();
    stores.push(store);

    const doc = await PdfDocument.open(createSyntheticPdf({ pageCount: 500 }), { client });
    await store.openSession(doc, 'big.pdf');
    await waitFor(() => store.getState().pageSizes.size === 500);
    expect(transport.sent.DOC_PAGE_SIZES).toBe(1);
    expect(store.getState().pageSizes.get(`${doc.docId}:499`)).toEqual({
      width: 612,
      height: 792,
      rotate: 0,
    });

    // Merged documents take the same path (use-viewer-commands addFiles -> loadDocSizes)
    const merged = await PdfDocument.open(
      createSyntheticPdf({ pageCount: 4, width: 842, height: 595, rotate: 90 }),
      {
        client,
      }
    );
    store.registerDocument(merged, 'merged.pdf');
    await store.loadDocSizes(merged);
    expect(transport.sent.DOC_PAGE_SIZES).toBe(2);
    // The file's /Rotate is applied: a 842x595 page with /Rotate 90 is 595 wide
    expect(store.getState().pageSizes.get(`${merged.docId}:3`)).toEqual({
      width: 595,
      height: 842,
      rotate: 90,
    });
    expect(store.getState().pageSizes.size).toBe(504);
  });

  it('gives the size of every page of a mixed document, /Rotate applied', async () => {
    const client = new WorkerClient(new NodeWorkerTransport());
    const doc = await PdfDocument.open(
      createMixedSizePdf([
        { pageCount: 1, width: 300, height: 500, rotate: 270 },
        { pageCount: 1, width: 595, height: 842 },
        { pageCount: 1, width: 842, height: 595, rotate: 90 },
      ]),
      { client }
    );
    expect(await doc.pageSizes()).toEqual([
      { width: 500, height: 300, rotate: 270 },
      { width: 595, height: 842, rotate: 0 },
      { width: 595, height: 842, rotate: 90 },
    ]);
    await doc.close();
  });

  it('in the queued worker a long document is measured in slices: an on-screen tile is not held up', async () => {
    const replies: WorkerResponseEnvelope[] = [];
    const waiting = new Map<string, () => void>();
    // Budget 0: one page per slice, so the order below does not depend on machine speed
    const dispatcher = createWorkerDispatcher(
      (r) => {
        replies.push(r);
        waiting.get(r.id)?.();
      },
      { pageSizesSliceMs: 0 }
    );
    const send = (id: string, action: WorkerAction, payload: unknown) =>
      new Promise<void>((resolve) => {
        waiting.set(id, resolve);
        dispatcher.receive({ id, action, payload });
      });

    await send('open', 'DOC_OPEN', {
      docId: 'long',
      buffer: createSyntheticPdf({ pageCount: 200 }),
    });
    await new Promise((r) => setTimeout(r, 20));
    // The tile arrives while the first slice of the sizes runs
    const sizes = send('sizes', 'DOC_PAGE_SIZES', { docId: 'long' });
    const tile = send('tile', 'PAGE_RENDER_TILE', {
      docId: 'long',
      pageIndex: 0,
      rotation: 0,
      tileX: 0,
      tileY: 0,
      tileW: 32,
      tileH: 32,
      scale: 1,
      generation: 1,
      priority: 'visible',
    });
    await Promise.all([sizes, tile]);
    const order = replies.map((r) => r.id);
    expect(order.indexOf('tile')).toBeLessThan(order.indexOf('sizes'));
    const result = replies.find((r) => r.id === 'sizes')?.result as DocPageSizesResult;
    expect(result.sizes).toHaveLength(200);
    expect(dispatcher.pending).toBe(0);
    await send('close', 'DOC_CLOSE', { docId: 'long' });
  });

  it('closing a document while its sizes are measured answers the request (stale) and stops', async () => {
    const replies: WorkerResponseEnvelope[] = [];
    const waiting = new Map<string, () => void>();
    const dispatcher = createWorkerDispatcher(
      (r) => {
        replies.push(r);
        waiting.get(r.id)?.();
      },
      { pageSizesSliceMs: 0 }
    );
    const send = (id: string, action: WorkerAction, payload: unknown) =>
      new Promise<void>((resolve) => {
        waiting.set(id, resolve);
        dispatcher.receive({ id, action, payload });
      });
    await send('open', 'DOC_OPEN', {
      docId: 'gone',
      buffer: createSyntheticPdf({ pageCount: 300 }),
    });
    // The close arrives while the first slice of the sizes runs
    const sizes = send('sizes', 'DOC_PAGE_SIZES', { docId: 'gone' });
    await Promise.all([sizes, send('close', 'DOC_CLOSE', { docId: 'gone' })]);
    const r = replies.find((x) => x.id === 'sizes');
    expect(r?.success).toBe(false);
    expect(r?.error?.stale).toBe(true);
    expect(dispatcher.pending).toBe(0);
  });
});

describe('H2b.1: pages wait for their real size before asking for tiles (Reviewer S1)', () => {
  it('a page is laid out at the default size with sizeKnown false until its size arrives', async () => {
    const client = new WorkerClient(new NodeWorkerTransport());
    const store = new SessionStore();
    stores.push(store);
    const doc = await PdfDocument.open(
      createSyntheticPdf({ pageCount: 3, width: 595, height: 842 }),
      { client }
    );
    // Hold the answer back to see the state before it
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const real = doc.pageSizes.bind(doc);
    vi.spyOn(doc, 'pageSizes').mockImplementation(async () => {
      await gate;
      return real();
    });
    await store.openSession(doc, 'a4.pdf');

    const before = selectPageLayouts(store.getState());
    expect(before.map((l) => l.sizeKnown)).toEqual([false, false, false]);
    expect(before[0]?.size).toEqual(DEFAULT_SIZE);

    release();
    await waitFor(() => store.getState().pageSizes.size === 3);
    const after = selectPageLayouts(store.getState());
    expect(after.map((l) => l.sizeKnown)).toEqual([true, true, true]);
    expect(after[2]?.size).toEqual({ width: 595, height: 842, rotate: 0 });
  });

  it('when the sizes cannot be read the pages get the default size, so they are still drawn', async () => {
    const client = new WorkerClient(new NodeWorkerTransport());
    const store = new SessionStore();
    stores.push(store);
    const doc = await PdfDocument.open(createSyntheticPdf({ pageCount: 4 }), { client });
    vi.spyOn(doc, 'pageSizes').mockRejectedValue(new Error('worker failed'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await store.openSession(doc, 'broken-sizes.pdf');
    await waitFor(() => store.getState().pageSizes.size === 4);
    const layouts = selectPageLayouts(store.getState());
    expect(layouts.every((l) => l.sizeKnown)).toBe(true);
    expect(layouts[3]?.size).toEqual(DEFAULT_SIZE);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });
});
