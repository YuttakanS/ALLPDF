import { afterEach, describe, it, expect } from 'vitest';
import { PdfDocument, WorkerClient } from '../../src/engine';
import { SessionStore, initialViewerState } from '../../src/app/state/session-store';
import {
  selectActivePageCount,
  selectActivePages,
  selectCanUndo,
  selectPageLayouts,
} from '../../src/app/state/selectors';
import { getActiveDocCount } from '../../src/workers/pdf.worker';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';
import { NodeWorkerTransport } from '../helpers/test-transport';

/** Phase 1H / H1a: session store and document lifecycle. */

const client = new WorkerClient(new NodeWorkerTransport());

async function open(pageCount: number, seed: number): Promise<PdfDocument> {
  return PdfDocument.open(createSyntheticPdf({ pageCount, content: true, seed }), { client });
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const stores: SessionStore[] = [];
function newStore(): SessionStore {
  const s = new SessionStore();
  stores.push(s);
  return s;
}

afterEach(async () => {
  for (const s of stores.splice(0)) await s.endSession();
});

describe('H1a: SessionStore', () => {
  it('open -> edit -> open a new file: state returns to defaults and old documents close', async () => {
    const store = newStore();
    const baseDocs = getActiveDocCount();

    const docA = await open(3, 1);
    await store.openSession(docA, 'a.pdf');
    const sessionA = store.session;
    expect(sessionA).not.toBeNull();
    expect(store.getState().docMeta[docA.docId]).toEqual({ name: 'a.pdf', pageCount: 3 });
    expect(store.getState().currentPageId).toBe(`${docA.docId}_p0`);
    await waitFor(() => store.getState().pageSizes.size === 3);

    // Edit everything a session owns
    const merged = await open(2, 2);
    store.registerDocument(merged, 'merged.pdf');
    sessionA!.pageModel.addDocumentPages(merged.docId, merged.pageCount);
    store.applyZoom(2);
    store.toggleSelect(`${docA.docId}_p1`, false, false, []);
    store.rotate(90);
    store.setFlag('showHelpDialog', true);
    store.showToast('hello');
    sessionA!.thumbnailCache.set('x', { close: () => {} } as unknown as ImageBitmap);
    expect(selectActivePageCount(store.getState())).toBe(5);
    expect(selectCanUndo(store.getState())).toBe(true);
    expect(store.getState().zoom).toBe(2);
    expect(store.getState().toasts).toHaveLength(1);
    expect(getActiveDocCount()).toBe(baseDocs + 2);

    // New file -> new session
    const docB = await open(5, 3);
    const closing = store.openSession(docB, 'b.pdf');
    const s = store.getState();
    expect(store.session).not.toBe(sessionA);
    expect(s.docs.size).toBe(1);
    expect(s.docs.get(docB.docId)).toBe(docB);
    expect(s.docMeta).toEqual({ [docB.docId]: { name: 'b.pdf', pageCount: 5 } });
    expect(selectActivePageCount(s)).toBe(5);
    expect(selectActivePages(s).every((p) => p.sourceDocId === docB.docId && p.rotationDelta === 0)).toBe(true);
    expect(selectCanUndo(s)).toBe(false);
    expect(s.currentPageId).toBe(`${docB.docId}_p0`);

    const defaults = initialViewerState();
    for (const key of [
      'zoom',
      'scrollTop',
      'pageInput',
      'lastSelectedId',
      'tileRenderCount',
      'showSplitDialog',
      'showHelpDialog',
      'exportWarnings',
      'isBusy',
      'busyMessage',
      'modelVersion',
      'generation',
    ] as const) {
      expect(s[key], key).toEqual(defaults[key]);
    }
    expect(s.selectedPageIds.size).toBe(0);
    expect(s.toasts).toEqual([]);
    expect(store.session!.tileCache.size).toBe(0);
    expect(store.session!.thumbnailCache.size).toBe(0);
    expect(sessionA!.thumbnailCache.size).toBe(0);

    // Every document of the old session is closed in the worker, including merged ones
    await closing;
    expect(docA.isClosed).toBe(true);
    expect(merged.isClosed).toBe(true);
    expect(docB.isClosed).toBe(false);
    expect(getActiveDocCount()).toBe(baseDocs + 1);
  });

  it('removing a merged document keeps it open so undo can restore its pages', async () => {
    const store = newStore();
    const docA = await open(2, 4);
    await store.openSession(docA, 'a.pdf');
    const merged = await open(3, 5);
    store.registerDocument(merged, 'm.pdf');
    store.session!.pageModel.addDocumentPages(merged.docId, 3);
    expect(selectActivePageCount(store.getState())).toBe(5);

    store.removeDocument(merged.docId);
    expect(selectActivePageCount(store.getState())).toBe(2);
    expect(merged.isClosed).toBe(false);

    expect(store.undo()).toBe(true);
    expect(selectActivePageCount(store.getState())).toBe(5);
    expect(merged.isClosed).toBe(false);
  });

  it('notifies listeners only when a field really changes', async () => {
    const store = newStore();
    const doc = await open(3, 6);
    await store.openSession(doc, null);
    await waitFor(() => store.getState().pageSizes.size === 3);

    let calls = 0;
    const unsubscribe = store.subscribe(() => calls++);
    store.setState({ zoom: store.getState().zoom });
    store.setFlag('showSidebar', store.getState().showSidebar);
    // Escape with nothing selected must not re-render (it would drop other Escape handlers)
    store.clearSelection();
    expect(calls).toBe(0);

    // Scrolling inside page 1 changes scrollTop only; the current page stays
    const layouts = selectPageLayouts(store.getState());
    const firstId = layouts[0]!.entry.id;
    store.handleScroll(10, 400);
    store.handleScroll(20, 400);
    expect(store.getState().currentPageId).toBe(firstId);
    expect(store.getState().pageInput).toBe('1');
    expect(calls).toBe(2);

    // Scrolling into page 2 changes the current page
    store.handleScroll(layouts[1]!.top, 400);
    expect(store.getState().pageInput).toBe('2');
    unsubscribe();
  });

  it('selection: click, ctrl-click and shift-click', async () => {
    const store = newStore();
    const doc = await open(5, 7);
    await store.openSession(doc, null);
    const ids = selectActivePages(store.getState()).map((p) => p.id);

    store.toggleSelect(ids[1]!, false, false, ids);
    store.toggleSelect(ids[3]!, true, false, ids);
    expect([...store.getState().selectedPageIds].sort()).toEqual([ids[1], ids[2], ids[3]].sort());
    store.toggleSelect(ids[2]!, false, true, ids);
    expect(store.getState().selectedPageIds.has(ids[2]!)).toBe(false);

    store.deleteTargets();
    expect(selectActivePageCount(store.getState())).toBe(3);
    expect(store.getState().selectedPageIds.size).toBe(0);
  });

  it('endSession closes the documents and clears the state', async () => {
    const store = newStore();
    const doc = await open(2, 8);
    await store.openSession(doc, 'x.pdf');
    await store.endSession();
    expect(doc.isClosed).toBe(true);
    expect(store.session).toBeNull();
    expect(store.getState().docs.size).toBe(0);
  });
});
