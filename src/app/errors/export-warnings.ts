import type { ExportWarning } from '../../shared/protocol';
import type { TranslationKey } from '../i18n';

/**
 * Phase 1H / H4: user-facing text of an export warning. The worker reports the code
 * and the source document; the text comes from i18n and names the file, never the
 * internal document id. The Record type makes a missing code a type error.
 */
export const EXPORT_WARNING_KEYS: Readonly<Record<ExportWarning['code'], TranslationKey>> = {
  OUTLINES_DROPPED: 'warning.OUTLINES_DROPPED',
  METADATA_MERGED: 'warning.METADATA_MERGED',
  LINKS_DROPPED: 'warning.LINKS_DROPPED',
};

type Translate = (key: TranslationKey, params?: Record<string, string | number>) => string;

/**
 * A warning as the session keeps it: with the file name of its document, taken when
 * the export ran. The document may be closed while the banner is still shown (H3).
 */
export interface ShownExportWarning extends ExportWarning {
  name: string | null;
}

export function exportWarningText(warning: ShownExportWarning, t: Translate): string {
  return t(EXPORT_WARNING_KEYS[warning.code], { name: warning.name ?? t('doc.untitled') });
}
