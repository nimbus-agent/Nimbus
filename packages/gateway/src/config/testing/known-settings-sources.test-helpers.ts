/**
 * Test support: reads the source of every module that reads `nimbus.toml` and collects the names it
 * could be asking for, so the known-settings list is checked against the code.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript-compiler-api";

const SRC = resolve(import.meta.dir, "..", "..");

/** The modules the import walk starts from. */
const ROOTS = [
  "config/section-loaders.ts",
  "config/personalization-toml.ts",
  "config/vault-backend.ts",
  // Read by modules that are not section loaders.
  "config/iac-aws-source.ts",
  "catalog/agent-visibility.ts",
];

/** Readers that live outside `config/`. */
export const READERS_OUTSIDE_CONFIG = [
  "catalog/agent-visibility.ts",
  "connectors/openapi-indexer-config.ts",
  "multimodal/multimodal-config.ts",
  "sources/source-mapping.ts",
];

const fromSrc = (path: string): string => relative(SRC, path).replaceAll("\\", "/");

function parse(file: string): ts.SourceFile {
  const text = readFileSync(join(SRC, file), "utf8");
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
}

/** The local modules `file` takes a value from; a type-only import reads nothing. */
function importsOf(file: string): string[] {
  const out: string[] = [];
  for (const statement of parse(file).statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    const from = statement.moduleSpecifier;
    if (from === undefined || !ts.isStringLiteral(from) || !from.text.startsWith(".")) continue;
    const typeOnly = ts.isImportDeclaration(statement)
      ? statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
      : statement.isTypeOnly;
    const path = join(SRC, dirname(file), from.text);
    if (!typeOnly && existsSync(path)) out.push(fromSrc(path));
  }
  return out;
}

/** Every module the roots reach. */
export function importClosure(): string[] {
  const seen = new Set<string>(ROOTS);
  for (const file of seen) {
    for (const next of importsOf(file)) seen.add(next);
  }
  return [...seen].sort();
}

export function settingsReaders(): string[] {
  return importClosure().filter(
    (file) => file.startsWith("config/") || READERS_OUTSIDE_CONFIG.includes(file),
  );
}

/** A name a reader could be asking for, and where it stands. */
export type Name = { readonly name: string; readonly file: string };

const UNDERSCORED = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$/;
const ONE_WORD = /^[a-z][A-Za-z0-9]*$/;
const DOTTED = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/;
/** A table header or its beginning: `[briefing.deadlines]`, `[[cost.rule]]`, `[connectors.`. */
const HEADER = /^\[\[?([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*)(?:\.|\]\]?)/;
/** The same at the start of a regular expression: `^\[monday\.boards\.`. */
const HEADER_PATTERN = /^\/\^(?:\\s\*)?(?:\\\[){1,2}((?:[a-z_]|\\\.)+)/;
/** An object whose property names are the keys it dispatches on. */
const DISPATCH_TABLE = /(?:_KEYS|_PARSERS|_APPLIERS|_FIELDS|_SETTERS|_HANDLERS)$/;

const COMPARISONS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

function isCompared(node: ts.Node): boolean {
  const parent = node.parent;
  if (ts.isBinaryExpression(parent)) return COMPARISONS.has(parent.operatorToken.kind);
  if (ts.isCaseClause(parent) || ts.isArrayLiteralExpression(parent)) return true;
  return ts.isNewExpression(parent) && parent.expression.getText() === "Set";
}

function isAskedFor(node: ts.Node): boolean {
  const parent = node.parent;
  if (isCompared(node) || ts.isElementAccessExpression(parent)) return true;
  return ts.isCallExpression(parent) && parent.arguments.some((a) => a === node);
}

function isTopLevelConst(node: ts.Node): boolean {
  const declaration = node.parent;
  if (!ts.isVariableDeclaration(declaration)) return false;
  return ts.isSourceFile(declaration.parent.parent.parent);
}

/** `const VENDOR_SECTIONS = ["aws", ...]`: table names that are used with this prefix. */
const PREFIXED_LISTS: ReadonlyMap<string, string> = new Map([
  ["VENDOR_SECTIONS", "cost."],
  ["TEAM_CREDENTIAL_CONNECTORS", "connectors."],
]);

function listName(node: ts.Node): string | undefined {
  let at: ts.Node = node.parent;
  while (ts.isArrayLiteralExpression(at) || ts.isAsExpression(at) || ts.isNewExpression(at)) {
    at = at.parent;
  }
  if (ts.isCallExpression(at)) at = at.parent;
  return ts.isVariableDeclaration(at) ? at.name.getText() : undefined;
}

function fromString(node: ts.StringLiteralLike): string | undefined {
  const text = node.text;
  const header = HEADER.exec(text);
  if (header !== null) return header[1];
  if (UNDERSCORED.test(text)) return text;
  const list = ts.isArrayLiteralExpression(node.parent) ? listName(node) : undefined;
  const prefix = list === undefined ? undefined : PREFIXED_LISTS.get(list);
  if (prefix !== undefined) return `${prefix}${text}`;
  if (ONE_WORD.test(text)) return isAskedFor(node) ? text : undefined;
  return DOTTED.test(text) && (isCompared(node) || isTopLevelConst(node)) ? text : undefined;
}

function dispatchTableName(property: ts.Node): boolean {
  let at: ts.Node = property.parent.parent;
  while (ts.isAsExpression(at) || ts.isCallExpression(at) || ts.isSatisfiesExpression(at)) {
    at = at.parent;
  }
  return ts.isVariableDeclaration(at) && DISPATCH_TABLE.test(at.name.getText());
}

function fromPropertyName(node: ts.ObjectLiteralElementLike | ts.PropertySignature): string[] {
  const name = node.name;
  if (name === undefined) return [];
  if (!ts.isIdentifier(name) && !ts.isStringLiteral(name)) return [];
  const text = name.text;
  if (UNDERSCORED.test(text) || text === "mePersonId") return [text];
  const table = ts.isObjectLiteralElementLike(node) && dispatchTableName(node);
  return table && ONE_WORD.test(text) ? [text] : [];
}

function namesIn(node: ts.Node): string[] {
  if (ts.isStringLiteralLike(node)) {
    const name = fromString(node);
    return name === undefined ? [] : [name];
  }
  if (ts.isRegularExpressionLiteral(node)) {
    const found = HEADER_PATTERN.exec(node.text)?.[1];
    return found === undefined ? [] : [found.replaceAll("\\", "").replace(/\.$/, "")];
  }
  if (ts.isObjectLiteralElementLike(node) || ts.isPropertySignature(node)) {
    return fromPropertyName(node);
  }
  return [];
}

/** Every name the readers could be asking a file for, with the first module that has it. */
export function namesAskedFor(): Name[] {
  const found = new Map<string, string>();
  for (const file of settingsReaders()) {
    const visit = (node: ts.Node): void => {
      // A module specifier is not a setting.
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
      for (const name of namesIn(node)) if (!found.has(name)) found.set(name, file);
      ts.forEachChild(node, visit);
    };
    visit(parse(file));
  }
  return [...found].map(([name, file]) => ({ name, file }));
}
