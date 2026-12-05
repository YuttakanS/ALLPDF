import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ERROR_MESSAGE_KEYS, errorCodeOf, errorMessage } from '../../src/app/errors/error-messages';
import { en } from '../../src/app/i18n/en';
import { th, type TranslationKey } from '../../src/app/i18n/th';
import {
  CorruptFileError,
  EncryptedNeedsPasswordError,
  PdfEngineError,
  TooLargeError,
  UnsupportedError,
  WrongPasswordError,
  deserializeError,
  serializeError,
  type ErrorCode,
} from '../../src/shared/errors';

/** Phase 1H / H1b: every engine error code has a Thai and an English message. */

/** Error codes read from the `ErrorCode` union in the source, so a new code cannot be missed. */
function errorCodesInSource(): string[] {
  const source = readFileSync(new URL('../../src/shared/errors.ts', import.meta.url), 'utf8');
  const union = /export type ErrorCode\s*=([^;]+);/.exec(source);
  expect(union).not.toBeNull();
  return [...union![1]!.matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1]!);
}

const translator =
  (dict: Record<TranslationKey, string>) =>
  (key: TranslationKey, params?: Record<string, string | number>) => {
    let s = dict[key];
    for (const [k, v] of Object.entries(params ?? {})) s = s.replace(`{${k}}`, String(v));
    return s;
  };
const tTh = translator(th);
const tEn = translator(en);

describe('H1b: error messages', () => {
  it('maps every ErrorCode in src/shared/errors.ts to a key with Thai and English text', () => {
    const codes = errorCodesInSource();
    expect(codes.length).toBeGreaterThanOrEqual(6);
    expect(Object.keys(ERROR_MESSAGE_KEYS).sort()).toEqual([...codes].sort());
    for (const code of codes) {
      const key = ERROR_MESSAGE_KEYS[code as ErrorCode];
      expect(th[key], `th ${key}`).toMatch(/[฀-๿]/); // contains Thai script
      expect(en[key], `en ${key}`).toMatch(/^[\x20-\x7E]+$/); // plain English text
      expect(th[key]).not.toBe(en[key]);
    }
  });

  it('gives each typed error its own localized text, also after crossing the worker boundary', () => {
    const errors: Array<[PdfEngineError, ErrorCode]> = [
      [new EncryptedNeedsPasswordError(), 'EncryptedNeedsPassword'],
      [new WrongPasswordError(), 'WrongPassword'],
      [new CorruptFileError('cannot find version marker'), 'CorruptFile'],
      [new TooLargeError(300 * 1024 * 1024, 200 * 1024 * 1024), 'TooLarge'],
      [new UnsupportedError(), 'Unsupported'],
      [new PdfEngineError('InternalError', 'boom'), 'InternalError'],
    ];
    for (const [err, code] of errors) {
      const crossed = deserializeError(serializeError(err));
      expect(errorCodeOf(err)).toBe(code);
      expect(errorCodeOf(crossed)).toBe(code);
      expect(errorMessage(crossed, tEn)).toBe(errorMessage(err, tEn));
      // The engine's own (English, technical) message is never shown
      expect(errorMessage(err, tTh)).not.toContain(err.message);
    }
  });

  it('fills the sizes into the TooLarge message', () => {
    const err = new TooLargeError(300 * 1024 * 1024, 200 * 1024 * 1024);
    expect(errorMessage(err, tEn)).toBe(
      'The file is too large (300.0 MB). The maximum is 200.0 MB.'
    );
    expect(errorMessage(err, tTh)).toContain('300.0');
    expect(errorMessage(err, tTh)).toContain('200.0');
  });

  it('treats anything that is not an engine error as InternalError', () => {
    expect(errorCodeOf(new Error('secret detail'))).toBe('InternalError');
    expect(errorCodeOf('text')).toBe('InternalError');
    expect(errorCodeOf(new PdfEngineError('NotACode' as ErrorCode, 'x'))).toBe('InternalError');
    expect(errorMessage(new Error('secret detail'), tEn)).toBe(en['error.InternalError']);
  });
});
