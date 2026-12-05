import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseHeadersFile } from '../../src/shared/headers-file';

/**
 * Phase 1H / H5: the headers every response is sent with (`public/_headers`). The
 * Content-Security-Policy lets the page load from its own origin only, so a PDF or a
 * bug cannot make it fetch from, or send to, another site.
 */

const headers = parseHeadersFile(readFileSync(join(__dirname, '../../public/_headers'), 'utf8'));
const csp = Object.fromEntries(
  (headers['Content-Security-Policy'] ?? '')
    .split(';')
    .map((d) => d.trim().split(/\s+/))
    .filter((parts) => parts[0])
    .map(([name, ...values]) => [name as string, values])
);

describe('H5: security headers', () => {
  it('parses the /* block of a _headers file and nothing else', () => {
    const parsed = parseHeadersFile('# note\n/*\n  A: 1\n  B: x: y\n\n/assets/*\n  C: 3\n');
    expect(parsed).toEqual({ A: '1', B: 'x: y' });
  });

  it('keeps cross-origin isolation', () => {
    expect(headers['Cross-Origin-Opener-Policy']).toBe('same-origin');
    expect(headers['Cross-Origin-Embedder-Policy']).toBe('require-corp');
  });

  it('has a Content-Security-Policy limited to the own origin', () => {
    expect(csp['default-src']).toEqual(["'self'"]);
    expect(csp['connect-src']).toEqual(["'self'"]);
    expect(csp['object-src']).toEqual(["'none'"]);
    expect(csp['base-uri']).toEqual(["'self'"]);
    expect(csp['frame-ancestors']).toEqual(["'none'"]);
    expect(csp['form-action']).toEqual(["'none'"]);
    // WebAssembly may be compiled; no eval and no inline script
    expect(csp['script-src']).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(csp['worker-src']).toEqual(["'self'"]);
  });

  it('names no other host, no wildcard and no scheme that reaches the network', () => {
    for (const [name, values] of Object.entries(csp)) {
      for (const value of values) {
        expect(
          ["'self'", "'none'", "'wasm-unsafe-eval'", "'unsafe-inline'", 'data:', 'blob:'],
          `${name} ${value}`
        ).toContain(value);
      }
    }
    // Inline is allowed for styles only (React style attributes, two <style> elements)
    expect(
      Object.entries(csp)
        .filter(([, v]) => v.includes("'unsafe-inline'"))
        .map(([k]) => k)
    ).toEqual(['style-src']);
  });
});
