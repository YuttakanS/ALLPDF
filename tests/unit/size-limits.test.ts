import { afterEach, describe, expect, it, vi } from 'vitest';
import { PdfDocument, WorkerClient } from '../../src/engine';
import { SessionStore } from '../../src/app/state/session-store';
import { selectActivePageCount } from '../../src/app/state/selectors';
import {
  createViewerCommands,
  defaultViewerCommandDeps,
} from '../../src/app/state/use-viewer-commands';
import { DocumentOpener } from '../../src/app/state/document-opener';
import { MAX_FILE_BYTES, MAX_SESSION_BYTES } from '../../src/shared/limits';
import { TooLargeError } from '../../src/shared/errors';
import { errorMessage } from '../../src/app/errors/error-messages';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';
import { NodeWorkerTransport } from '../helpers/test-transport';

/**
 * Phase 1H / H3: size ceilings. One file: 200 MB. All files of a session together:
 * 400 MB. A file over a ceiling is refused with a message before its bytes are read,
 * so a huge file can never take the tab down.
 */

const MB = 1024 * 1024;
const client = new WorkerClient(new NodeWorkerTransport());
const pdfBytes = (pageCount: number, seed: number) =>
  createSyntheticPdf({ pageCount, content: true, seed, width: 595, height: 842 });
const t = (key: string) => key;

/** A file that only says how large it is; reading it fails the test. */
function hugeFile(name: string, size: number) {
  const arrayBuffer = vi.fn(async () => {
    throw new Error(`${name} must not be read`);
  });
  return {
    file: { name, type: 'application/pdf', size, arrayBuffer } as unknown as File,
    arrayBuffer,
  };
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

describe('H3: size ceilings', () => {
  it('the ceilings are 200 MB for one file and 400 MB for a session', () => {
    expect(MAX_FILE_BYTES).toBe(200 * MB);
    expect(MAX_SESSION_BYTES).toBe(400 * MB);
  });

  it('merge: files that would take the session over 400 MB are refused with a warning, unread; others still merge', async () => {
    const store = newStore();
    const primary = await PdfDocument.open(pdfBytes(2, 41), { client });
    await store.openSession(primary, 'a.pdf', { bytes: 150 * MB });
    const openMergeDocument = vi.fn(defaultViewerCommandDeps.openMergeDocument);
    const commands = createViewerCommands(store, t, {
      ...defaultViewerCommandDeps,
      openMergeDocument,
    });

    // 150 + 180 = 330 MB: fits. Stands in for a real 180 MB file (same code path, small bytes)
    const fits = new File([pdfBytes(3, 42)], 'b.pdf', { type: 'application/pdf' });
    Object.defineProperty(fits, 'size', { value: 180 * MB });
    // 330 + 100 = 430 MB: over the ceiling
    const over = hugeFile('c.pdf', 100 * MB);
    // 330 + 60 = 390 MB: fits again
    const small = new File([pdfBytes(1, 43)], 'd.pdf', { type: 'application/pdf' });
    Object.defineProperty(small, 'size', { value: 60 * MB });

    await commands.addFiles([fits, over.file, small]);

    expect(over.arrayBuffer).not.toHaveBeenCalled();
    expect(openMergeDocument).toHaveBeenCalledTimes(2);
    expect(selectActivePageCount(store.getState())).toBe(2 + 3 + 1);
    expect(store.getState().docs.size).toBe(3);
    const warnings = store.getState().toasts.filter((x) => x.type === 'warning');
    expect(warnings.map((x) => x.message)).toEqual(['toast.totalTooLarge']);
    expect(store.getState().isBusy).toBe(false);
  });

  it('merge: one file over 200 MB is refused with a warning, unread', async () => {
    const store = newStore();
    await store.openSession(await PdfDocument.open(pdfBytes(2, 44), { client }), 'a.pdf', {
      bytes: 1 * MB,
    });
    const commands = createViewerCommands(store, t);
    const big = hugeFile('big.pdf', 201 * MB);

    await commands.addFiles([big.file]);

    expect(big.arrayBuffer).not.toHaveBeenCalled();
    expect(store.getState().docs.size).toBe(1);
    expect(store.getState().toasts.map((x) => [x.type, x.message])).toEqual([
      ['warning', 'toast.fileTooLarge'],
    ]);
  });

  it('the bytes of a merged document that was closed no longer count', async () => {
    const store = newStore();
    const primary = await PdfDocument.open(pdfBytes(2, 45), { client });
    await store.openSession(primary, 'a.pdf', { bytes: 150 * MB });
    const commands = createViewerCommands(store, t);
    const first = new File([pdfBytes(1, 46)], 'b.pdf', { type: 'application/pdf' });
    Object.defineProperty(first, 'size', { value: 200 * MB });
    await commands.addFiles([first]);
    expect(store.sessionBytes()).toBe(350 * MB);

    // Merge undone and the redo step dropped: the document is closed (H3)
    store.undo();
    store.session!.pageModel.rotatePages([`${primary.docId}_p0`], 90);
    expect(store.sessionBytes()).toBe(150 * MB);

    const second = new File([pdfBytes(1, 47)], 'c.pdf', { type: 'application/pdf' });
    Object.defineProperty(second, 'size', { value: 200 * MB });
    await commands.addFiles([second]);
    expect(store.getState().docs.size).toBe(2);
    expect(store.getState().toasts.some((x) => x.type === 'warning')).toBe(false);
  });

  it('open: a file over 200 MB gives the TooLarge error without being read; the session stays', async () => {
    const store = newStore();
    const docA = await PdfDocument.open(pdfBytes(2, 48), { client });
    await store.openSession(docA, 'a.pdf');
    const opener = new DocumentOpener(store, (bytes, password) =>
      PdfDocument.open(bytes, { client, password })
    );
    const read = vi.fn(async () => new ArrayBuffer(8));

    await opener.open({ name: 'huge.pdf', size: 1024 * MB, read });

    expect(read).not.toHaveBeenCalled();
    const state = opener.getState();
    expect(state.status).toBe('error');
    const error = state.status === 'error' ? state.error : null;
    expect(error).toBeInstanceOf(TooLargeError);
    expect((error as TooLargeError).actualBytes).toBe(1024 * MB);
    expect((error as TooLargeError).maxBytes).toBe(MAX_FILE_BYTES);
    expect(store.session?.primaryDoc).toBe(docA);
  });

  it('open: the size of the opened file is counted in the session', async () => {
    const store = newStore();
    const opener = new DocumentOpener(store, (bytes, password) =>
      PdfDocument.open(bytes, { client, password })
    );
    const bytes = pdfBytes(2, 49);
    const size = bytes.byteLength;
    await opener.open({ name: 'a.pdf', size, read: async () => bytes });
    expect(store.sessionBytes()).toBe(size);
  });

  it('review: exactly at a ceiling is allowed, one byte over is refused', async () => {
    const store = newStore();
    await store.openSession(await PdfDocument.open(pdfBytes(1, 48), { client }), 'a.pdf', {
      bytes: 200 * MB,
    });
    const commands = createViewerCommands(store, t);
    const sized = (name: string, size: number, seed: number) => {
      const f = new File([pdfBytes(1, seed)], name, { type: 'application/pdf' });
      Object.defineProperty(f, 'size', { value: size });
      return f;
    };
    // 200 MB + 1 byte: over the file ceiling
    const overFile = hugeFile('over-file.pdf', MAX_FILE_BYTES + 1);
    // 200 + 200 MB - 1 byte, then 1 byte... a 1-byte PDF does not exist: 200 MB - 1, then over by 2
    await commands.addFiles([overFile.file, sized('b.pdf', MAX_FILE_BYTES - 1, 49)]);
    expect(overFile.arrayBuffer).not.toHaveBeenCalled();
    expect(store.sessionBytes()).toBe(MAX_SESSION_BYTES - 1);
    const overTotal = hugeFile('over-total.pdf', 2);
    await commands.addFiles([overTotal.file]);
    expect(overTotal.arrayBuffer).not.toHaveBeenCalled();
    // Exactly 400 MB in all: allowed
    await commands.addFiles([sized('c.pdf', 1, 50)]);
    expect(store.sessionBytes()).toBe(MAX_SESSION_BYTES);
    expect(
      store
        .getState()
        .toasts.filter((x) => x.type === 'warning')
        .map((x) => x.message)
    ).toEqual(['toast.fileTooLarge', 'toast.totalTooLarge']);
  });

  it('review: two merges at the same time cannot pass 400 MB together', async () => {
    const store = newStore();
    await store.openSession(await PdfDocument.open(pdfBytes(1, 51), { client }), 'a.pdf', {
      bytes: 150 * MB,
    });
    const commands = createViewerCommands(store, t);
    const slow = (name: string, seed: number) => {
      const f = new File([pdfBytes(1, seed)], name, { type: 'application/pdf' });
      Object.defineProperty(f, 'size', { value: 190 * MB });
      return f;
    };
    // The second starts while the first is still reading its file
    await Promise.all([
      commands.addFiles([slow('b.pdf', 52)]),
      commands.addFiles([slow('c.pdf', 53)]),
    ]);
    expect(store.getState().docs.size).toBe(2);
    expect(store.sessionBytes()).toBe(340 * MB);
    expect(
      store
        .getState()
        .toasts.filter((x) => x.type === 'warning')
        .map((x) => x.message)
    ).toEqual(['toast.totalTooLarge']);
  });

  it('review: the TooLarge message of a file just over the ceiling does not show the same two sizes', () => {
    const text = errorMessage(
      new TooLargeError(MAX_FILE_BYTES + 3000, MAX_FILE_BYTES),
      (key, params) => `${key} ${params?.size} ${params?.max}`
    );
    expect(text).toBe('error.TooLarge 200.1 200.0');
  });
});
