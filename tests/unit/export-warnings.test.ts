import { describe, expect, it } from 'vitest';
import { processWorkerRequest } from '../../src/workers/pdf.worker';
import type {
  DocExportPagesResult,
  WorkerAction,
  WorkerResponseEnvelope,
} from '../../src/shared/protocol';
import { exportWarningText } from '../../src/app/errors/export-warnings';
import { th } from '../../src/app/i18n/th';
import { en } from '../../src/app/i18n/en';
import type { TranslationKey } from '../../src/app/i18n';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';

/**
 * Phase 1H / H4: an export warning names the file, not the internal document id, and
 * its text comes from i18n (before: Thai and English text written in the worker with
 * the id `doc_1765…` in it).
 */

let n = 0;
async function call(action: WorkerAction, payload: unknown): Promise<WorkerResponseEnvelope> {
  const { reply } = await processWorkerRequest({ id: `w${++n}`, action, payload });
  return reply;
}
const translator =
  (dict: Record<string, string>) =>
  (key: TranslationKey, params?: Record<string, string | number>) =>
    Object.entries(params ?? {}).reduce(
      (text, [k, v]) => text.replaceAll(`{${k}}`, String(v)),
      dict[key] ?? key
    );

describe('H4: export warnings', () => {
  it('the worker reports a dropped outline by code and document, once per document, without text', async () => {
    const withOutline = createSyntheticPdf({
      pageCount: 2,
      width: 595,
      height: 842,
      outline: 'บทที่ 1',
    });
    const plain = createSyntheticPdf({ pageCount: 1, width: 842, height: 595 });
    await call('DOC_OPEN', { docId: 'doc_outline', buffer: withOutline });
    await call('DOC_OPEN', { docId: 'doc_plain', buffer: plain });

    const reply = await call('DOC_EXPORT_PAGES', {
      pages: [
        { sourceDocId: 'doc_outline', sourcePageIndex: 0, rotationDelta: 0 },
        { sourceDocId: 'doc_plain', sourcePageIndex: 0, rotationDelta: 0 },
        { sourceDocId: 'doc_outline', sourcePageIndex: 1, rotationDelta: 0 },
      ],
    });
    expect(reply.success).toBe(true);
    expect((reply.result as DocExportPagesResult).warnings).toEqual([
      { code: 'OUTLINES_DROPPED', docId: 'doc_outline' },
    ]);
    await call('DOC_CLOSE', { docId: 'doc_outline' });
    await call('DOC_CLOSE', { docId: 'doc_plain' });
  });

  it('the text names the file in the current language and never shows the document id', () => {
    const warning = {
      code: 'OUTLINES_DROPPED' as const,
      docId: 'doc_1765000000000_ab12cd3',
      name: 'รายงาน.pdf',
    };
    const thText = exportWarningText(warning, translator(th));
    const enText = exportWarningText(warning, translator(en));
    for (const text of [thText, enText]) {
      expect(text).toContain('รายงาน.pdf');
      expect(text).not.toContain('doc_1765');
    }
    expect(thText).not.toBe(enText);
    // A document without a file name gets the generic label
    expect(exportWarningText({ ...warning, name: null }, translator(en))).toContain(
      en['doc.untitled']
    );
  });
});
