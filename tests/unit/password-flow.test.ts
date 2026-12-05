import { afterEach, describe, expect, it, vi } from 'vitest';
import * as mupdf from 'mupdf';
import { PdfDocument, WorkerClient } from '../../src/engine';
import { DocumentOpener, type OpenSource } from '../../src/app/state/document-opener';
import { SessionStore } from '../../src/app/state/session-store';
import { selectActivePageCount } from '../../src/app/state/selectors';
import { getActiveDocCount } from '../../src/workers/pdf.worker';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';
import { NodeWorkerTransport } from '../helpers/test-transport';

/** Phase 1H / H1b: opening a password-protected file through the DocumentOpener. */

const client = new WorkerClient(new NodeWorkerTransport());
const PASSWORD = 'ลับมาก-Secret-42';

const protectedFile = (name = 'locked.pdf'): OpenSource => ({
  name,
  read: async () => createSyntheticPdf({ pageCount: 2, password: PASSWORD }),
});
const plainFile = (name: string, pageCount: number): OpenSource => ({
  name,
  read: async () => createSyntheticPdf({ pageCount, content: true, seed: pageCount }),
});

const stores: SessionStore[] = [];
function setup() {
  const store = new SessionStore();
  stores.push(store);
  const opener = new DocumentOpener(store, (bytes, password) =>
    PdfDocument.open(bytes, { client, password })
  );
  return { store, opener };
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of stores.splice(0)) await s.endSession();
});

/** Serializes the opener's own fields (state, pending file) without the session store. */
const skipStore = (key: string, value: unknown) => (key === 'store' ? undefined : value);

const sessionName = (store: SessionStore) =>
  store.session ? store.getState().docMeta[store.session.primaryDoc.docId]?.name : undefined;

describe('H1b: password flow', () => {
  it('asks for a password, says when it is wrong, opens with the right one', async () => {
    const { store, opener } = setup();
    const base = getActiveDocCount();
    // H1b.1: the worker parses the file on every try; each failed try must free it.
    // activeDocs never held a failed document, so count MuPDF's own destroy calls.
    const destroyed = vi.spyOn(mupdf.PDFDocument.prototype, 'destroy');

    await opener.open(protectedFile());
    expect(destroyed).toHaveBeenCalledTimes(1);
    expect(opener.getState()).toEqual({
      status: 'needsPassword',
      fileName: 'locked.pdf',
      wrongPassword: false,
      checking: false,
    });
    expect(store.session).toBeNull();

    await opener.submitPassword('wrong');
    expect(opener.getState()).toMatchObject({
      status: 'needsPassword',
      wrongPassword: true,
      checking: false,
    });
    expect(getActiveDocCount()).toBe(base);
    expect(destroyed).toHaveBeenCalledTimes(2);

    await opener.submitPassword(PASSWORD);
    expect(opener.getState()).toEqual({ status: 'idle' });
    expect(sessionName(store)).toBe('locked.pdf');
    expect(selectActivePageCount(store.getState())).toBe(2);
    expect(getActiveDocCount()).toBe(base + 1);
    expect(destroyed).toHaveBeenCalledTimes(2); // the opened document stays alive
  });

  it('cancel keeps the document that was already open', async () => {
    const { store, opener } = setup();
    await opener.open(plainFile('open.pdf', 3));
    const before = store.session;

    await opener.open(protectedFile());
    expect(opener.getState().status).toBe('needsPassword');
    expect(store.session).toBe(before);

    opener.cancelPassword();
    expect(opener.getState()).toEqual({ status: 'idle' });
    expect(store.session).toBe(before);
    expect(sessionName(store)).toBe('open.pdf');

    // The dialog is gone: a late submit does nothing
    await opener.submitPassword(PASSWORD);
    expect(sessionName(store)).toBe('open.pdf');
  });

  it('a file opened while the dialog is up wins, and a password check still running is dropped', async () => {
    const { store } = setup();
    const base = getActiveDocCount();
    let releaseCheck!: () => void;
    const checkGate = new Promise<void>((r) => (releaseCheck = r));
    const opener = new DocumentOpener(store, async (bytes, password) => {
      const doc = await PdfDocument.open(bytes, { client, password });
      if (password) await checkGate; // the password check finishes only when the test says so
      return doc;
    });

    await opener.open(protectedFile());
    const checking = opener.submitPassword(PASSWORD);
    expect(opener.getState()).toMatchObject({ status: 'needsPassword', checking: true });

    await opener.open(plainFile('dropped.pdf', 4));
    expect(opener.getState()).toEqual({ status: 'idle' });
    expect(sessionName(store)).toBe('dropped.pdf');

    releaseCheck();
    await checking;
    expect(sessionName(store)).toBe('dropped.pdf');
    expect(getActiveDocCount()).toBe(base + 1); // the protected file was closed
  });

  it('a broken file while a document is open shows an error and keeps the session', async () => {
    const { store, opener } = setup();
    await opener.open(plainFile('good.pdf', 3));
    const before = store.session;

    await opener.open({
      name: 'broken.pdf',
      read: async () => new TextEncoder().encode('not a pdf at all').buffer,
    });
    expect(opener.getState()).toMatchObject({ status: 'error' });
    expect(store.session).toBe(before);
  });

  it('never keeps or logs the password', async () => {
    const { store, opener } = setup();
    const logged: unknown[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation(
        (...args: unknown[]) => void logged.push(...args)
      );
    }

    await opener.open(protectedFile());
    await opener.submitPassword('wrong-' + PASSWORD);
    expect(JSON.stringify(opener.getState())).not.toContain(PASSWORD);
    expect(JSON.stringify(opener, skipStore)).not.toContain(PASSWORD);

    await opener.submitPassword(PASSWORD);
    const state = store.getState();
    const visible = JSON.stringify({
      opener: opener.getState(),
      openerFields: JSON.parse(JSON.stringify(opener, skipStore)),
      docMeta: state.docMeta,
      toasts: state.toasts,
      busy: state.busyMessage,
    });
    expect(visible).not.toContain(PASSWORD);
    expect(logged.map(String).join('\n')).not.toContain(PASSWORD);
  });
});
