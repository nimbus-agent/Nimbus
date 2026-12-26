/**
 * Finds a place in source that names two or more trackers in one list: an array, a union type, an
 * object's keys, a switch's cases, a chain of comparisons, or quoted ids inside one string (SQL
 * `IN`). Prose is not a list. The tracker ids come from the gateway's registry, so a new tracker is
 * covered when it is added there.
 */

import ts from "typescript-compiler-api";

import { TRACKERS } from "../../packages/gateway/src/trackers/registry.ts";

const SERVICES: ReadonlySet<string> = new Set(TRACKERS.map((t) => t.service));

/** The tracker a text names as a whole: `jira`, or its ticket key `jira:issue`. */
function trackerOf(text: string): string | undefined {
  // Other item types (`jira:alert`, `github:pr`) say nothing about which trackers there are.
  const service = /^([a-z_]+)(?::issue)?$/.exec(text)?.[1];
  return service !== undefined && SERVICES.has(service) ? service : undefined;
}

function literalText(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  return ts.isLiteralTypeNode(node) ? literalText(node.literal) : undefined;
}

/** The properties of an object in a list that say which service the entry is about. */
const ENTRY_KEYS: ReadonlySet<string> = new Set(["service", "source", "id"]);

/** What one list element names: itself, a tuple's first member, or an entry's service. */
function elementText(element: ts.Node): string | undefined {
  if (ts.isArrayLiteralExpression(element)) {
    const first = element.elements[0];
    return first === undefined ? undefined : literalText(first);
  }
  if (ts.isObjectLiteralExpression(element)) {
    for (const p of element.properties) {
      if (!ts.isPropertyAssignment(p)) continue;
      const key = keyText(p.name);
      if (key !== undefined && ENTRY_KEYS.has(key)) return literalText(p.initializer);
    }
    return undefined;
  }
  return literalText(element);
}

function keyText(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
}

const CHAIN_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
]);

function isChain(node: ts.Node): node is ts.BinaryExpression {
  return ts.isBinaryExpression(node) && CHAIN_OPERATORS.has(node.operatorToken.kind);
}

/** What `node` is an operand of, whatever parentheses are around it. */
function enclosing(node: ts.Node): ts.Node {
  let parent = node.parent;
  while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
  return parent;
}

/** The literals compared against anywhere in one `a === "x" || a === "y"` chain. */
function comparedIn(node: ts.Node): (string | undefined)[] {
  if (isChain(node)) return [...comparedIn(node.left), ...comparedIn(node.right)];
  if (ts.isParenthesizedExpression(node)) return comparedIn(node.expression);
  return ts.isBinaryExpression(node) ? [literalText(node.left), literalText(node.right)] : [];
}

/** Quoted ids in one string or template, as SQL writes a list. */
function quotedIn(node: ts.Node): string[] {
  return [...node.getText().matchAll(/'([a-z_]+(?::[a-z_]+)?)'/g)].map((m) => m[1] ?? "");
}

/** The names one node lists, or none when the node is not a list. */
function listedBy(node: ts.Node): readonly (string | undefined)[] {
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(elementText);
  if (ts.isUnionTypeNode(node)) return node.types.map(literalText);
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.map((p) => (p.name === undefined ? undefined : keyText(p.name)));
  }
  if (ts.isCaseBlock(node)) {
    return node.clauses.map((c) => (ts.isCaseClause(c) ? literalText(c.expression) : undefined));
  }
  // Only the top of a chain, so one chain is one list.
  if (isChain(node) && !isChain(enclosing(node))) return comparedIn(node);
  if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) return quotedIn(node);
  return [];
}

/** The 1-based line of every list in `source` that names two or more trackers. */
export function trackerListLines(fileName: string, source: string): number[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    const named = new Set<string>();
    for (const text of listedBy(node)) {
      const tracker = text === undefined ? undefined : trackerOf(text);
      if (tracker !== undefined) named.add(tracker);
    }
    if (named.size >= 2) {
      lines.push(file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return lines;
}
