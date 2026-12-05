import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Phase 1H / H6: `docs/CONTRACTS/*.md` say what the code says. The documents list, for
 * every type they describe, its fields as `- \`TypeName\` { \`field\`, \`optional?\` }`;
 * this test reads the types from the source with the TypeScript parser and compares.
 * Before H6 the documents described a protocol that no longer existed (`type` instead
 * of `action`, `bounds`, `pageSize()`, four actions of seven).
 */

const root = join(__dirname, '../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const parse = (path: string) => ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);

/** Interface name -> its fields, optional ones with a trailing `?` */
function interfacesOf(path: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const file = parse(path);
  file.forEachChild((node) => {
    if (!ts.isInterfaceDeclaration(node)) return;
    out.set(
      node.name.text,
      node.members
        .filter(ts.isPropertySignature)
        .map((m) => `${m.name.getText(file)}${m.questionToken ? '?' : ''}`)
    );
  });
  return out;
}

/** Members of a string-literal union type alias or of an interface's keys */
function unionOf(path: string, name: string): string[] {
  const file = parse(path);
  let out: string[] = [];
  file.forEachChild((node) => {
    if (
      ts.isTypeAliasDeclaration(node) &&
      node.name.text === name &&
      ts.isUnionTypeNode(node.type)
    ) {
      out = node.type.types.map((t) => t.getText(file).replace(/['"]/g, ''));
    }
  });
  return out;
}

/** Public methods and getters of a class */
function publicMembersOf(path: string, className: string): string[] {
  const file = parse(path);
  const out: string[] = [];
  file.forEachChild((node) => {
    if (!ts.isClassDeclaration(node) || node.name?.text !== className) return;
    for (const m of node.members) {
      const isPrivate =
        ts.canHaveModifiers(m) &&
        ts.getModifiers(m)?.some((x) => x.kind === ts.SyntaxKind.PrivateKeyword);
      if (isPrivate || !m.name) continue;
      if (ts.isMethodDeclaration(m)) out.push(`${m.name.getText(file)}()`);
      else if (ts.isGetAccessor(m)) out.push(m.name.getText(file));
    }
  });
  return out;
}

/** `- \`Name\` { \`a\`, \`b?\` }` lines of a document: Name -> fields */
function listedTypes(markdown: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const m of markdown.matchAll(/^\s*- `(\w+)` \{ (.*) \}\s*$/gm)) {
    out.set(
      m[1]!,
      [...m[2]!.matchAll(/`([^`]+)`/g)].map((x) => x[1]!)
    );
  }
  return out;
}

/** `Label: \`a\`, \`b\`` line of a document */
function listedAfter(markdown: string, label: string): string[] {
  const line = markdown.split(/\r?\n/).find((l) => l.includes(label));
  return line ? [...line.slice(line.indexOf(label)).matchAll(/`([^`]+)`/g)].map((x) => x[1]!) : [];
}

const protocol = interfacesOf('src/shared/protocol.ts');
const errors = interfacesOf('src/shared/errors.ts');
const workerDoc = read('docs/CONTRACTS/worker-protocol.contract.md');
const engineDoc = read('docs/CONTRACTS/engine.contract.md');

describe('H6: docs/CONTRACTS match the code', () => {
  it('every type listed in the worker protocol contract exists with exactly those fields', () => {
    const listed = listedTypes(workerDoc);
    expect(listed.size).toBeGreaterThan(10);
    for (const [name, fields] of listed) {
      const actual = protocol.get(name) ?? errors.get(name);
      expect(actual, `${name} is not a type of protocol.ts or errors.ts`).toBeDefined();
      expect({ name, fields }).toEqual({ name, fields: actual });
    }
  });

  it('the contract covers every worker action with its payload and result type', () => {
    const file = parse('src/shared/protocol.ts');
    const actions: Array<{ action: string; payload: string; result: string }> = [];
    file.forEachChild((node) => {
      if (!ts.isInterfaceDeclaration(node) || node.name.text !== 'WorkerActionMap') return;
      for (const m of node.members.filter(ts.isPropertySignature)) {
        const text = m.type!.getText(file);
        actions.push({
          action: m.name.getText(file),
          payload: /payload: (\w+)/.exec(text)![1]!,
          result: /result: (\w+)/.exec(text)![1]!,
        });
      }
    });
    expect(actions.length).toBe(7);
    expect(listedAfter(workerDoc, 'Actions:')).toEqual(actions.map((a) => a.action));
    const listed = listedTypes(workerDoc);
    for (const a of actions) {
      expect(workerDoc, a.action).toContain(`\`${a.action}\``);
      expect(listed.has(a.payload), `${a.action}: ${a.payload} is not listed`).toBe(true);
      expect(listed.has(a.result), `${a.action}: ${a.result} is not listed`).toBe(true);
    }
    for (const envelope of [
      'WorkerRequestEnvelope',
      'WorkerResponseEnvelope',
      'SerializedPdfError',
    ]) {
      expect(listed.has(envelope), envelope).toBe(true);
    }
  });

  it('the error codes in both contracts are the codes of errors.ts', () => {
    const codes = unionOf('src/shared/errors.ts', 'ErrorCode');
    expect(codes.length).toBeGreaterThan(4);
    expect(listedAfter(workerDoc, 'Error codes:')).toEqual(codes);
    expect(listedAfter(engineDoc, 'Error codes:')).toEqual(codes);
  });

  it('the engine contract lists the public members of PdfDocument and its option fields', () => {
    expect(listedAfter(engineDoc, 'Members:')).toEqual(
      publicMembersOf('src/engine/PdfDocument.ts', 'PdfDocument')
    );
    const listed = listedTypes(engineDoc);
    const engine = interfacesOf('src/engine/PdfDocument.ts');
    expect(listed.get('OpenPdfOptions')).toEqual(engine.get('OpenPdfOptions'));
    expect(listed.get('PageSize')).toEqual(protocol.get('PageSize'));
  });
});
