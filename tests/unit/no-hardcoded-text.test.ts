import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Phase 1H / H4: no user-facing Thai or English text is written in a component;
 * all of it goes through i18n (`t('key')`). The check reads the components
 * with the TypeScript parser (every .tsx file under src/app) and reports:
 *  - text between JSX tags that has a letter;
 *  - a string with a letter given to a text attribute (title, aria-label, placeholder, alt);
 *  - a string with a letter inside a `{…}` child of a JSX element, unless it is an
 *    argument of a call (`t('key')`) or one side of a comparison;
 *  - any string with a Thai letter, anywhere in the file.
 * Not covered: text made outside the components (e.g. the range parser's messages).
 */

const ROOT = join(__dirname, '../../src/app');
const TEXT_ATTRIBUTES = new Set(['title', 'aria-label', 'placeholder', 'alt', 'aria-description']);
/** The product name is not translated */
const ALLOWED = new Set(['ALLPDF']);
const LETTER = /\p{L}/u;
const THAI = /[฀-๿]/;

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? tsxFiles(join(dir, e.name))
      : e.name.endsWith('.tsx')
        ? [join(dir, e.name)]
        : []
  );
}

const isStringNode = (
  n: ts.Node
): n is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateExpression =>
  ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n);

/** Literal text of a string node (for a template: its fixed parts) */
function textOf(
  n: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateExpression
): string {
  if (!ts.isTemplateExpression(n)) return n.text;
  return [n.head.text, ...n.templateSpans.map((s) => s.literal.text)].join(' ');
}

export function findHardcodedText(source: string, fileName = 'x.tsx'): string[] {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const found: string[] = [];
  const report = (node: ts.Node, text: string) => {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (ALLOWED.has(clean)) return;
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    found.push(`${line + 1}: ${clean.slice(0, 60)}`);
  };

  /** Strings shown as they are: not call arguments, not compared, not object keys */
  const shownStrings = (node: ts.Node) => {
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) ||
        ts.isJsxElement(n) ||
        ts.isJsxSelfClosingElement(n) ||
        ts.isJsxFragment(n)
      )
        return;
      if (ts.isBinaryExpression(n)) {
        const op = n.operatorToken.kind;
        if (
          op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          op === ts.SyntaxKind.EqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsToken
        )
          return;
      }
      if (isStringNode(n) && LETTER.test(textOf(n))) report(n, textOf(n));
      ts.forEachChild(n, visit);
    };
    visit(node);
  };

  const walk = (node: ts.Node) => {
    // The content of a <style> element is CSS, not text
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(file) === 'style') return;
    if (ts.isJsxText(node) && LETTER.test(node.text)) report(node, node.text);
    else if (isStringNode(node) && THAI.test(textOf(node))) report(node, textOf(node));
    else if (
      ts.isJsxAttribute(node) &&
      TEXT_ATTRIBUTES.has(node.name.getText(file)) &&
      node.initializer
    ) {
      shownStrings(node.initializer);
    } else if (ts.isJsxExpression(node) && node.expression && !ts.isJsxAttribute(node.parent)) {
      shownStrings(node.expression);
    }
    ts.forEachChild(node, walk);
  };
  walk(file);
  // A Thai string in a shown position is reported by both rules: once is enough
  return [...new Set(found)];
}

describe('H4: no hard-coded user-facing text in src/app/**/*.tsx', () => {
  it('the check finds each kind of hard-coded text and accepts i18n calls', () => {
    const bad = `
      const C = () => (
        <div title="Close it" aria-label={open ? 'Hide' : t('show')}>
          Loading document
          {busy ? 'Working' : null}
          {\`Page \${n}\`}
          <b data-testid="keep-me" style={{ color: 'red' }}>{t('ok')}</b>
        </div>
      );
      const name = 'เอกสาร';
    `;
    expect(findHardcodedText(bad).map((x) => x.replace(/^\d+: /, ''))).toEqual([
      'Close it',
      'Hide',
      'Loading document',
      'Working',
      'Page',
      'เอกสาร',
    ]);
    const good = `
      const C = () => (
        <div title={t('a')} role="dialog" data-testid="x" className={on ? 'a' : 'b'}>
          {t('b', { n })} / {count} · {mode === 'thumbs' ? <A /> : null} ALLPDF
        </div>
      );
    `;
    expect(findHardcodedText(good)).toEqual([]);
  });

  it('every component is clean', () => {
    const files = tsxFiles(ROOT);
    expect(files.length).toBeGreaterThan(8);
    const report = files.flatMap((f) =>
      findHardcodedText(readFileSync(f, 'utf8'), f).map(
        (x) => `${relative(ROOT, f).split(sep).join('/')}:${x}`
      )
    );
    expect(report).toEqual([]);
  });
});
