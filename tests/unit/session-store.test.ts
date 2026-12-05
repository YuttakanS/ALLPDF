import { afterEach, describe, it, expect } from 'vitest';
import { PdfDocument, WorkerClient } from '../../src/engine';
import { PageListModel } from '../../src/engine/page-model';
import { SessionStore, initialViewerState } from '../../src/app/state/session-store';
import {
  findLayoutAt,
  findLayoutRange,
  selectActivePageCount,
  selectActivePages,
  selectCanUndo,
  selectPageLayouts,
  type PageLayout,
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
    sessionA!.thumbnailCache.set('x', {
      width: 99,
      height: 140,
      close: () => {},
    } as unknown as ImageBitmap);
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
    expect(
      selectActivePages(s).every((p) => p.sourceDocId === docB.docId && p.rotationDelta === 0)
    ).toBe(true);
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

  it('H3: a merged document that no page and no undo step refers to any more is closed', async () => {
    const store = newStore();
    const baseDocs = getActiveDocCount();
    const docA = await open(2, 11);
    await store.openSession(docA, 'a.pdf');
    const model = store.session!.pageModel;
    const merged = await open(3, 12);
    store.registerDocument(merged, 'm.pdf');
    await store.loadDocSizes(merged);
    model.addDocumentPages(merged.docId, 3);
    expect(getActiveDocCount()).toBe(baseDocs + 2);

    // Undo of the merge: redo can bring the pages back, so the document stays open
    expect(store.undo()).toBe(true);
    expect(merged.isClosed).toBe(false);
    expect(store.redo()).toBe(true);
    expect(selectActivePageCount(store.getState())).toBe(5);
    expect(store.undo()).toBe(true);

    // A new edit drops the redo step: nothing can bring the merged pages back
    model.rotatePages([`${docA.docId}_p0`], 90);
    await waitFor(() => merged.isClosed);
    expect(store.getState().docs.has(merged.docId)).toBe(false);
    expect(store.getState().docMeta[merged.docId]).toBeUndefined();
    expect(
      [...store.getState().pageSizes.keys()].some((k) => k.startsWith(`${merged.docId}:`))
    ).toBe(false);
    await waitFor(() => getActiveDocCount() === baseDocs + 1);
    expect(docA.isClosed).toBe(false);
  });

  it('H3: a removed document is closed when its remove step falls out of the undo history', async () => {
    const store = newStore();
    const docA = await open(2, 13);
    const model = new PageListModel(
      [0, 1].map((i) => ({
        id: `${docA.docId}_p${i}`,
        sourceDocId: docA.docId,
        sourcePageIndex: i,
        rotationDelta: 0 as const,
        deleted: false,
      })),
      3 // undo history of 3 steps
    );
    await store.openSession(docA, 'a.pdf', { initialPageModel: model });
    const merged = await open(2, 14);
    store.registerDocument(merged, 'm.pdf');
    model.addDocumentPages(merged.docId, 2); // history: add
    store.removeDocument(merged.docId); // history: add, remove
    model.rotatePages([`${docA.docId}_p0`], 90); // add, remove, rotate
    expect(merged.isClosed).toBe(false);
    model.rotatePages([`${docA.docId}_p0`], 90); // remove, rotate, rotate
    expect(merged.isClosed).toBe(false);
    model.rotatePages([`${docA.docId}_p0`], 90); // rotate x3: the remove step is gone
    await waitFor(() => merged.isClosed);
    expect(store.getState().docs.has(merged.docId)).toBe(false);
  });

  it('H3: a document being merged (registered, pages not added yet) and the primary document stay open', async () => {
    const store = newStore();
    const docA = await open(2, 15);
    await store.openSession(docA, 'a.pdf');
    const model = store.session!.pageModel;
    const merged = await open(2, 16);
    store.registerDocument(merged, 'm.pdf');
    // An edit while the merge is still loading its page sizes
    model.rotatePages([`${docA.docId}_p0`], 90);
    await new Promise((r) => setTimeout(r, 30));
    expect(merged.isClosed).toBe(false);
    model.addDocumentPages(merged.docId, 2);
    expect(selectActivePageCount(store.getState())).toBe(4);

    // Every page of the primary document deleted and the history cleared: still open
    model.deletePages([`${docA.docId}_p0`, `${docA.docId}_p1`]);
    model.clearHistory();
    await new Promise((r) => setTimeout(r, 30));
    expect(docA.isClosed).toBe(false);
    expect(merged.isClosed).toBe(false);
  });

  it('H3 review: the primary document stays open when it was removed and the remove step left the history', async () => {
    const store = newStore();
    const docA = await open(2, 17);
    await store.openSession(docA, 'a.pdf');
    const model = store.session!.pageModel;
    const merged = await open(2, 18);
    store.registerDocument(merged, 'm.pdf');
    model.addDocumentPages(merged.docId, 2);
    // No page of the primary is left in the list, and no step can bring one back
    store.removeDocument(docA.docId);
    model.clearHistory();
    model.rotatePages([`${merged.docId}_p0`], 90);
    await new Promise((r) => setTimeout(r, 30));
    expect(model.getReferencedDocIds().has(docA.docId)).toBe(false);
    expect(docA.isClosed).toBe(false);
    expect(store.getState().docs.has(docA.docId)).toBe(true);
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

describe('H2a: binary search over page layouts', () => {
  // Mixed page heights with 16 px gaps, like the viewer's layout
  function layouts(count: number): PageLayout[] {
    let top = 0;
    return Array.from({ length: count }, (_, index) => {
      const height = 300 + ((index * 37) % 500);
      const layout = { index, top, height, width: 600 } as PageLayout;
      top += height + 16;
      return layout;
    });
  }
  const linearAt = (ls: PageLayout[], y: number) =>
    ls.find((l) => y >= l.top && y <= l.top + l.height);
  const linearRange = (ls: PageLayout[], top: number, bottom: number) => {
    const inside = ls.filter((l) => l.top + l.height >= top && l.top <= bottom).map((l) => l.index);
    return inside.length ? [inside[0]!, inside[inside.length - 1]! + 1] : null;
  };

  it('finds the same page as a linear search, gaps and edges included', () => {
    for (const count of [0, 1, 2, 7, 500]) {
      const ls = layouts(count);
      const end = ls.length ? ls[ls.length - 1]!.top + ls[ls.length - 1]!.height : 0;
      for (let y = -20; y <= end + 20; y += 7) expect(findLayoutAt(ls, y)).toBe(linearAt(ls, y));
      for (const l of ls.slice(0, 20)) {
        expect(findLayoutAt(ls, l.top)).toBe(l);
        expect(findLayoutAt(ls, l.top + l.height)).toBe(l);
        expect(findLayoutAt(ls, l.top + l.height + 8)).toBeUndefined(); // in the gap
      }
    }
  });

  it('finds the same range of pages in a window as a linear filter', () => {
    const ls = layouts(500);
    for (let top = -100; top < 30_000; top += 613) {
      for (const size of [0, 1, 400, 2500]) {
        const [start, end] = findLayoutRange(ls, top, top + size);
        const expected = linearRange(ls, top, top + size);
        if (expected) expect([start, end]).toEqual(expected);
        else expect(end - start).toBe(0);
      }
    }
    expect(findLayoutRange([], 0, 100)).toEqual([0, 0]);
  });
});
