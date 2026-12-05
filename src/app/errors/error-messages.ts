import { PdfEngineError, TooLargeError, type ErrorCode } from '../../shared/errors';
import type { TranslationKey } from '../i18n';

/**
 * Phase 1H / H1b: user-facing text for engine errors. Every error code in
 * `src/shared/errors.ts` maps to one i18n key (the Record type makes a missing code
 * a type error; `tests/unit/error-messages.test.ts` checks both languages).
 *
 * The text never includes the engine's own message, file content or a password:
 * only the error code and, for TooLarge, the two sizes.
 */
export const ERROR_MESSAGE_KEYS: Readonly<Record<ErrorCode, TranslationKey>> = {
  EncryptedNeedsPassword: 'error.EncryptedNeedsPassword',
  WrongPassword: 'error.WrongPassword',
  CorruptFile: 'error.CorruptFile',
  TooLarge: 'error.TooLarge',
  Unsupported: 'error.Unsupported',
  InternalError: 'error.InternalError',
};

type Translate = (key: TranslationKey, params?: Record<string, string | number>) => string;

/** Error code of any thrown value; values that are not engine errors are InternalError. */
export function errorCodeOf(err: unknown): ErrorCode {
  if (err instanceof PdfEngineError && err.code in ERROR_MESSAGE_KEYS) return err.code;
  return 'InternalError';
}

const MB = 1024 * 1024;
const toMb = (bytes: number) => (bytes / MB).toFixed(1);
/** Rounded up, so a file just over the ceiling never reads as large as the ceiling */
const toMbUp = (bytes: number) => (Math.ceil((bytes / MB) * 10) / 10).toFixed(1);

/** Localized message for a thrown value. */
export function errorMessage(err: unknown, t: Translate): string {
  const code = errorCodeOf(err);
  if (code === 'TooLarge' && err instanceof TooLargeError) {
    return t(ERROR_MESSAGE_KEYS.TooLarge, {
      size: toMbUp(err.actualBytes),
      max: toMb(err.maxBytes),
    });
  }
  return t(ERROR_MESSAGE_KEYS[code]);
}
