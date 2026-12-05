import { afterEach, describe, expect, it, vi } from 'vitest';
import { PdfDocument, WorkerClient } from '../../src/engine';
import { SessionStore } from '../../src/app/state/session-store';
import { selectActivePageCount } from '../../src/app/state/selectors';
import {
  createViewerCommands,
  defaultViewerCommandDeps,
  type ViewerCommandDeps,
} from '../../src/app/state/use-viewer-commands';
import { DocumentOpener } from '../../src/app/state/document-opener';
import { getActiveDocCount } from '../../src/workers/pdf.worker';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';
import { NodeWorkerTransport } from '../helpers/test-transport';

/**
 * Phase 1H / H1a.1: results that arrive after the user opened another file must not
 * change the new session, and the order of opens follows the user's choices.
 * Every slow step is a promise the test resolves itself; nothing depends on timing.
 */

const client = new WorkerClient(new NodeWorkerTransport());

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}
function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const pdfBytes = (pageCount: number, seed: number) =>
  createSyntheticPdf({ pageCount, content: true, seed });
const openDoc = (pageCount: number, seed: number) =>
  PdfDocument.open(pdfBytes(pageCount, seed), { client });
const t = (key: string) => key;

const stores: SessionStore[] = [];
function newStore(): SessionStore {
  const s = new SessionStore();
  stores.push(s);
  return s;
}
afterEach(async () => {
  for (const s of stores.splice(0)) await s.endSession();
});

/** Opens session B and gives it its own busy flag, which the old command must keep. */
async function switchToSessionB(store: SessionStore): Promise<PdfDocument> {
  const docB = await openDoc(4, 22);
  await store.openSession(docB, 'b.pdf');
  store.setBusy(true, 'B is busy');
  return docB;
}

/** `toasts`: H4 lets a dropped export or split say so in the new session; nothing else may change */
function expectSessionBUntouched(store: SessionStore, docB: PdfDocument, toasts: string[] = []) {
  const state = store.getState();
  expect(store.session?.primaryDoc).toBe(docB);
  expect(state.isBusy).toBe(true);
  expect(state.busyMessage).toBe('B is busy');
  expect(state.toasts.map((x) => x.message)).toEqual(toasts);
  expect(state.exportWarnings).toBeNull();
  expect([...state.docs.keys()]).toEqual([docB.docId]);
  expect(selectActivePageCount(state)).toBe(4);
}

describe('H1a.1: async commands of an old session', () => {
  it('merge finishing after a new file was opened: no writes, merged document closed', async () => {
    const store = newStore();
    const base = getActiveDocCount();
    await store.openSession(await openDoc(3, 21), 'a.pdf');

    const opened = deferred();
    const gate = deferred();
    const deps: ViewerCommandDeps = {
      ...defaultViewerCommandDeps,
      openMergeDocument: async (buffer) => {
        const doc = await PdfDocument.open(buffer, { client });
        opened.resolve();
        await gate.promise;
        return doc;
      },
    };
    const commands = createViewerCommands(store, t, deps);
    const merging = commands.addFiles([
      new File([pdfBytes(2, 23)], 'm.pdf', { type: 'application/pdf' }),
    ]);
    await opened.promise;

    const docB = await switchToSessionB(store);
    gate.resolve();
    await merging;

    expectSessionBUntouched(store, docB);
    expect(getActiveDocCount()).toBe(base + 1);
  });

  it('merge whose page sizes arrive after a new file was opened: no toast, no busy change', async () => {
    const store = newStore();
    const base = getActiveDocCount();
    await store.openSession(await openDoc(3, 24), 'a.pdf');

    const sizesRequested = deferred();
    const gate = deferred();
    const real = await openDoc(2, 25);
    const realPageSizes = real.pageSizes.bind(real);
    // Same document, but its page sizes wait for the test (H2b: one request for all pages)
    real.pageSizes = async () => {
      sizesRequested.resolve();
      await gate.promise;
      return realPageSizes();
    };
    const deps: ViewerCommandDeps = {
      ...defaultViewerCommandDeps,
      openMergeDocument: async () => real,
    };
    const commands = createViewerCommands(store, t, deps);
    const merging = commands.addFiles([
      new File([new Uint8Array(8)], 'm.pdf', { type: 'application/pdf' }),
    ]);
    await sizesRequested.promise;

    const docB = await switchToSessionB(store);
    gate.resolve();
    await merging;

    expectSessionBUntouched(store, docB);
    expect(real.isClosed).toBe(true);
    expect(getActiveDocCount()).toBe(base + 1);
  });

  it('export finishing after a new file was opened: nothing saved or written', async () => {
    const store = newStore();
    const base = getActiveDocCount();
    await store.openSession(await openDoc(3, 26), 'a.pdf');

    const started = deferred();
    const gate = deferred();
    const saveExport = vi.fn(async () => undefined);
    const deps: ViewerCommandDeps = {
      ...defaultViewerCommandDeps,
      exportPages: async () => {
        started.resolve();
        await gate.promise;
        return {
          buffer: new ArrayBuffer(8),
          warnings: [{ code: 'OUTLINES_DROPPED', docId: 'doc_x' }],
        };
      },
      saveExport,
    };
    const exporting = createViewerCommands(store, t, deps).exportPdf();
    await started.promise;

    const docB = await switchToSessionB(store);
    gate.resolve();
    await exporting;

    expect(saveExport).not.toHaveBeenCalled();
    expectSessionBUntouched(store, docB, ['toast.exportCancelled']);
    expect(getActiveDocCount()).toBe(base + 1);
  });

  it('H1b.1: export whose save finishes after a new file was opened: no success toast', async () => {
    const store = newStore();
    const base = getActiveDocCount();
    await store.openSession(await openDoc(3, 28), 'a.pdf');

    const saving = deferred();
    const gate = deferred();
    const deps: ViewerCommandDeps = {
      ...defaultViewerCommandDeps,
      exportPages: async () => ({ buffer: new ArrayBuffer(8), warnings: [] }),
      // e.g. the browser's save dialog is still open
      saveExport: async () => {
        saving.resolve();
        await gate.promise;
      },
    };
    const exporting = createViewerCommands(store, t, deps).exportPdf();
    await saving.promise;

    const docB = await switchToSessionB(store);
    gate.resolve();
    await exporting;

    expectSessionBUntouched(store, docB);
    expect(getActiveDocCount()).toBe(base + 1);
  });

  it('split finishing after a new file was opened: nothing downloaded or written', async () => {
    const store = newStore();
    const base = getActiveDocCount();
    await store.openSession(await openDoc(3, 27), 'a.pdf');

    const started = deferred();
    const gate = deferred();
    const download = vi.fn();
    const deps: ViewerCommandDeps = {
      ...defaultViewerCommandDeps,
      runSplit: async () => {
        started.resolve();
        await gate.promise;
        return { type: 'pdf', filename: 'part.pdf', data: new Uint8Array(8) };
      },
      download,
    };
    const splitting = createViewerCommands(store, t, deps).executeSplit([]);
    await started.promise;

    const docB = await switchToSessionB(store);
    gate.resolve();
    await splitting;

    expect(download).not.toHaveBeenCalled();
    expectSessionBUntouched(store, docB, ['toast.splitCancelled']);
    expect(getActiveDocCount()).toBe(base + 1);
  });
});

describe('H1a.1: order of opens', () => {
  /**
   * An opener whose documents are opened in the worker at once, but whose open
   * completes only when the test releases that file.
   */
  function gatedOpener(store: SessionStore) {
    const gates = new Map<string, Deferred<void>>();
    const names = new Map<ArrayBuffer, string>();
    const opener = new DocumentOpener(store, async (bytes) => {
      const name = names.get(bytes)!;
      const doc = await PdfDocument.open(bytes, { client });
      await gates.get(name)!.promise;
      return doc;
    });
    const open = (fileName: string, pageCount: number, seed: number) => {
      gates.set(fileName, deferred());
      return opener.open({
        name: fileName,
        read: async () => {
          const bytes = pdfBytes(pageCount, seed);
          names.set(bytes, fileName);
          return bytes;
        },
      });
    };
    return { opener, open, release: (fileName: string) => gates.get(fileName)!.resolve() };
  }
  const sessionName = (store: SessionStore) => {
    const s = store.session;
    return s ? store.getState().docMeta[s.primaryDoc.docId]?.name : undefined;
  };

  it('A (slow) then B (fast): B wins and A is closed', async () => {
    const store = newStore();
    const base = getActiveDocCount();
    const { opener, open, release } = gatedOpener(store);

    const openingA = open('a.pdf', 3, 31);
    const openingB = open('b.pdf', 5, 32);
    release('b.pdf');
    await openingB;
    expect(sessionName(store)).toBe('b.pdf');

    release('a.pdf');
    await openingA;
    expect(sessionName(store)).toBe('b.pdf');
    expect(selectActivePageCount(store.getState())).toBe(5);
    expect(opener.getState().status).toBe('idle');
    expect(getActiveDocCount()).toBe(base + 1);
  });

  it('A (fast) then B (slow): A is never shown, B wins', async () => {
    const store = newStore();
    const base = getActiveDocCount();
    const { opener, open, release } = gatedOpener(store);

    const openingA = open('a.pdf', 3, 33);
    const openingB = open('b.pdf', 5, 34);
    release('a.pdf');
    await openingA;
    expect(store.session).toBeNull();
    expect(opener.getState()).toEqual({ status: 'loading', fileName: 'b.pdf' });
    expect(getActiveDocCount()).toBe(base);

    release('b.pdf');
    await openingB;
    expect(sessionName(store)).toBe('b.pdf');
    expect(opener.getState().status).toBe('idle');
    expect(getActiveDocCount()).toBe(base + 1);
  });
});
