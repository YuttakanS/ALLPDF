import { afterEach, describe, expect, it, vi } from 'vitest';
import { PdfDocument, WorkerClient } from '../../src/engine';
import { SessionStore } from '../../src/app/state/session-store';
import { selectActivePageCount } from '../../src/app/state/selectors';
import {
  createViewerCommands,
  defaultViewerCommandDeps,
  exportFileName,
  type ViewerCommandDeps,
} from '../../src/app/state/use-viewer-commands';
import { th } from '../../src/app/i18n/th';
import { en } from '../../src/app/i18n/en';
import type { TranslationKey } from '../../src/app/i18n';
import { CorruptFileError } from '../../src/shared/errors';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';
import { NodeWorkerTransport } from '../helpers/test-transport';

/**
 * Phase 1H / H4: every command that fails or is dropped tells the user, with the reason.
 * Before, a failed merge, export or split only wrote to the console.
 */

const client = new WorkerClient(new NodeWorkerTransport());
const pdfBytes = (pageCount: number, seed: number) =>
  createSyntheticPdf({ pageCount, content: true, seed, width: 595, height: 842 });
const translator = (dict: Record<string, string>) => (key: TranslationKey, params?: Record<string, string | number>) =>
  Object.entries(params ?? {}).reduce((text, [k, v]) => text.replaceAll(`{${k}}`, String(v)), dict[key] ?? key);
const tTh = translator(th);
const tEn = translator(en);

const stores: SessionStore[] = [];
async function sessionOf(name: string | null, seed: number, pages = 3): Promise<SessionStore> {
  const s = new SessionStore();
  stores.push(s);
  await s.openSession(await PdfDocument.open(pdfBytes(pages, seed), { client }), name);
  return s;
}
afterEach(async () => {
  for (const s of stores.splice(0)) await s.endSession();
});

const toastsOf = (store: SessionStore) => store.getState().toasts.map((x) => [x.type, x.message]);
const pdfFile = (bytes: ArrayBuffer | string, name: string) => new File([bytes], name, { type: 'application/pdf' });

describe('H4: export file name', () => {
  it('comes from the source file name', () => {
    expect(exportFileName('รายงาน.pdf', tTh)).toBe('รายงาน_แก้ไข.pdf');
    expect(exportFileName('report.PDF', tEn)).toBe('report_edited.pdf');
    expect(exportFileName('งบ.2569.final.pdf', tTh)).toBe('งบ.2569.final_แก้ไข.pdf');
    expect(exportFileName('scan', tTh)).toBe('scan_แก้ไข.pdf');
  });

  it('falls back to the default name for a document without a file name', () => {
    expect(exportFileName(null, tTh)).toBe('เอกสาร_ส่งออก.pdf');
    expect(exportFileName('.pdf', tTh)).toBe('เอกสาร_ส่งออก.pdf');
  });

  it('export saves under the name made from the opened file', async () => {
    const store = await sessionOf('รายงาน.pdf', 71);
    const saveExport = vi.fn(async (_buffer: ArrayBuffer, _fileName: string) => undefined);
    await createViewerCommands(store, tTh, { ...defaultViewerCommandDeps, saveExport }).exportPdf();
    expect(saveExport).toHaveBeenCalledTimes(1);
    expect(saveExport.mock.calls[0]![1]).toBe('รายงาน_แก้ไข.pdf');
    expect(toastsOf(store)).toEqual([['success', th['toast.exportSuccess']]]);
  });
});

describe('H4: failures are shown', () => {
  it('merge of a broken file: error toast with the file name and the reason; the next file still merges', async () => {
    const store = await sessionOf('a.pdf', 72);
    const commands = createViewerCommands(store, tTh);
    const broken = pdfFile('%PDF-1.7 this is not a pdf at all', 'เสีย.pdf');
    await commands.addFiles([broken, pdfFile(pdfBytes(2, 73), 'ดี.pdf')]);

    expect(selectActivePageCount(store.getState())).toBe(5);
    const toasts = toastsOf(store);
    expect(toasts[0]![0]).toBe('error');
    expect(toasts[0]![1]).toContain('เสีย.pdf');
    expect(toasts[0]![1]).toContain(th['error.CorruptFile']);
    expect(toasts[1]![0]).toBe('success');
    expect(store.getState().isBusy).toBe(false);
  });

  it('merge of a file that is not a PDF: error toast, nothing added', async () => {
    const store = await sessionOf('a.pdf', 74);
    await createViewerCommands(store, tTh).addFiles([new File(['hello'], 'notes.txt', { type: 'text/plain' })]);
    expect(selectActivePageCount(store.getState())).toBe(3);
    expect(toastsOf(store)).toEqual([['error', tTh('toast.mergeNotPdf', { name: 'notes.txt' })]]);
  });

  it('export that fails: error toast with the reason, busy flag cleared', async () => {
    const store = await sessionOf('a.pdf', 75);
    const deps: ViewerCommandDeps = {
      ...defaultViewerCommandDeps,
      exportPages: async () => {
        throw new CorruptFileError('boom');
      },
    };
    await createViewerCommands(store, tTh, deps).exportPdf();
    expect(toastsOf(store)).toEqual([['error', tTh('toast.exportFailed', { reason: th['error.CorruptFile'] })]]);
    // The engine's own message never reaches the user
    expect(toastsOf(store)[0]![1]).not.toContain('boom');
    expect(store.getState().isBusy).toBe(false);
  });

  it('export when the save fails (e.g. disk full): error toast', async () => {
    const store = await sessionOf('a.pdf', 76);
    const deps: ViewerCommandDeps = {
      ...defaultViewerCommandDeps,
      saveExport: async () => {
        throw new Error('QuotaExceededError');
      },
    };
    await createViewerCommands(store, tTh, deps).exportPdf();
    expect(toastsOf(store)).toEqual([['error', tTh('toast.exportFailed', { reason: th['error.InternalError'] })]]);
  });

  it('export with no page left: a warning, nothing is exported', async () => {
    const store = await sessionOf('a.pdf', 77, 2);
    const model = store.session!.pageModel;
    model.deletePages(model.getActivePages().map((p) => p.id));
    const exportPages = vi.fn(defaultViewerCommandDeps.exportPages);
    await createViewerCommands(store, tTh, { ...defaultViewerCommandDeps, exportPages }).exportPdf();
    expect(exportPages).not.toHaveBeenCalled();
    expect(toastsOf(store)).toEqual([['warning', th['toast.exportNoPages']]]);
  });

  it('split that fails: error toast with the reason, busy flag cleared, no throw', async () => {
    const store = await sessionOf('a.pdf', 78);
    const deps: ViewerCommandDeps = {
      ...defaultViewerCommandDeps,
      runSplit: async () => {
        throw new Error('zip failed');
      },
    };
    await createViewerCommands(store, tTh, deps).executeSplit([]);
    expect(toastsOf(store)).toEqual([['error', tTh('toast.splitFailed', { reason: th['error.InternalError'] })]]);
    expect(store.getState().isBusy).toBe(false);
  });
});

describe('H4: a command dropped because another file was opened says so', () => {
  async function switchFile(store: SessionStore): Promise<void> {
    await store.openSession(await PdfDocument.open(pdfBytes(4, 79), { client }), 'b.pdf');
  }

  it('export: warning in the new session with the name of the old file; nothing saved', async () => {
    const store = await sessionOf('รายงาน.pdf', 80);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const begun = new Promise<void>((r) => (started = r));
    const saveExport = vi.fn(async () => undefined);
    const deps: ViewerCommandDeps = {
      ...defaultViewerCommandDeps,
      exportPages: async () => {
        started();
        await gate;
        return { buffer: new ArrayBuffer(8), warnings: [] };
      },
      saveExport,
    };
    const exporting = createViewerCommands(store, tTh, deps).exportPdf();
    await begun;
    await switchFile(store);
    release();
    await exporting;

    expect(saveExport).not.toHaveBeenCalled();
    expect(toastsOf(store)).toEqual([['warning', tTh('toast.exportCancelled', { name: 'รายงาน.pdf' })]]);
    expect(store.getState().isBusy).toBe(false);
  });

  it('split: warning in the new session; nothing downloaded', async () => {
    const store = await sessionOf(null, 81);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const begun = new Promise<void>((r) => (started = r));
    const download = vi.fn();
    const deps: ViewerCommandDeps = {
      ...defaultViewerCommandDeps,
      runSplit: async () => {
        started();
        await gate;
        return { type: 'pdf', filename: 'part.pdf', data: new Uint8Array(8) };
      },
      download,
    };
    const splitting = createViewerCommands(store, tTh, deps).executeSplit([]);
    await begun;
    await switchFile(store);
    release();
    await splitting;

    expect(download).not.toHaveBeenCalled();
    // A document without a file name is called by the generic label
    expect(toastsOf(store)).toEqual([['warning', tTh('toast.splitCancelled', { name: th['doc.untitled'] })]]);
  });

  it('the session ended (no new file): no toast anywhere', async () => {
    const store = await sessionOf('a.pdf', 82);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const deps: ViewerCommandDeps = {
      ...defaultViewerCommandDeps,
      exportPages: async () => {
        await gate;
        return { buffer: new ArrayBuffer(8), warnings: [] };
      },
    };
    const exporting = createViewerCommands(store, tTh, deps).exportPdf();
    await store.endSession();
    release();
    await exporting;
    expect(store.getState().toasts).toEqual([]);
  });
});
