import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Phase 1H / H5: application code never imports from `tests/`. Until H5 the demo PDF
 * generator lived in `tests/helpers` and was imported by a worker in `src`, so test
 * code shipped in the production bundle.
 */
const ROOT = join(__dirname, '../../src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sourceFiles(join(dir, e.name))
      : /\.(ts|tsx|mts|js|mjs)$/.test(e.name)
        ? [join(dir, e.name)]
        : []
  );
}

describe('H5: src does not import from tests', () => {
  it('no import, export-from, dynamic import or URL in src points into tests/', () => {
    const files = sourceFiles(ROOT);
    expect(files.length).toBeGreaterThan(30);
    const bad: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      // Any module specifier or URL that climbs out of src into tests
      for (const m of text.matchAll(/['"`]((?:\.\.\/)+tests\/[^'"`]*)['"`]/g)) {
        bad.push(`${relative(ROOT, file).split(sep).join('/')}: ${m[1]}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
