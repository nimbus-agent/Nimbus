/**
 * Test support: scans production source under `packages/gateway/src` with the TypeScript AST
 * parser to find every item-row literal (`service`, `type`, `externalId`, `title`) and classify
 * whether it writes a declared-full `body` (including conditional `...bodyInput` spreads whose
 * non-empty arm passes `body`) or only `bodyPreview`. Rows whose `service` or `type` cannot be
 * worked out are not classified; their files are listed in `unresolvedFiles`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript-compiler-api";

export const GATEWAY_SRC_ROOT = resolve(import.meta.dir, "..", "..");

const SKIPPED_DIRS: ReadonlySet<string> = new Set(["__fixtures__", "demo", "perf", "testing"]);

export type ScannedItemBodyWriters = {
  /** Resolved `service:type` keys written with `body` (or a `...bodyInput` spread with a `body` arm). */
  readonly fullBodyTypes: ReadonlySet<string>;
  /** Resolved `service:type` keys written with `bodyPreview` only (never `body`). */
  readonly previewOnlyTypes: ReadonlySet<string>;
  /** Files (relative to the scanned root, POSIX slashes) with a row whose `service` or `type` cannot be resolved. */
  readonly unresolvedFiles: ReadonlySet<string>;
};

type FileIndex = {
  readonly sf: ts.SourceFile;
  readonly consts: ReadonlyMap<string, ts.Expression>;
  readonly functions: ReadonlyMap<string, ts.FunctionLikeDeclaration>;
};

function walkProductionTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry)) out.push(...walkProductionTs(full));
    } else if (
      entry.endsWith(".ts") &&
      !entry.endsWith(".test.ts") &&
      !entry.includes("test-helper")
    ) {
      out.push(full);
    }
  }
  return out;
}

function indexSourceFile(filePath: string, text: string): FileIndex {
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const consts = new Map<string, ts.Expression>();
  const functions = new Map<string, ts.FunctionLikeDeclaration>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      consts.set(node.name.text, node.initializer);
      if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) {
        functions.set(node.name.text, node.initializer);
      }
    } else if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      functions.set(node.name.text, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { sf, consts, functions };
}

function propKeyName(prop: ts.ObjectLiteralElementLike): string | undefined {
  if (ts.isShorthandPropertyAssignment(prop)) return prop.name.text;
  if (
    ts.isPropertyAssignment(prop) &&
    (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))
  ) {
    return prop.name.text;
  }
  return undefined;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

/**
 * Scans every production `.ts` file under `srcRoot`. Optional `overrides` maps relative paths
 * (from `srcRoot`, POSIX slashes) to replacement source text for in-memory mutation tests.
 */
export function scanItemBodyWriters(
  srcRoot: string = GATEWAY_SRC_ROOT,
  overrides: Readonly<Record<string, string>> = {},
): ScannedItemBodyWriters {
  const cache = new Map<string, FileIndex>();

  const getIndex = (absPath: string): FileIndex => {
    const existing = cache.get(absPath);
    if (existing !== undefined) return existing;
    const rel = relative(srcRoot, absPath).replaceAll("\\", "/");
    const text = overrides[rel] ?? readFileSync(absPath, "utf8");
    const idx = indexSourceFile(absPath, text);
    cache.set(absPath, idx);
    return idx;
  };

  const findImportedConst = (
    absPath: string,
    name: string,
    depth = 0,
  ): { file: string; expr: ts.Expression } | undefined => {
    if (depth > 4) return undefined;
    const { sf } = getIndex(absPath);
    for (const stmt of sf.statements) {
      if (
        !ts.isImportDeclaration(stmt) ||
        !ts.isStringLiteral(stmt.moduleSpecifier) ||
        !stmt.moduleSpecifier.text.startsWith(".")
      ) {
        continue;
      }
      const bindings = stmt.importClause?.namedBindings;
      if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
      for (const el of bindings.elements) {
        if (el.name.text !== name) continue;
        const importedName = el.propertyName?.text ?? el.name.text;
        const target = resolve(dirname(absPath), stmt.moduleSpecifier.text);
        if (!existsSync(target)) return undefined;
        const expr = getIndex(target).consts.get(importedName);
        if (expr !== undefined) return { file: target, expr };
        return findImportedConst(target, importedName, depth + 1);
      }
    }
    return undefined;
  };

  const resolveStrings = (absPath: string, rawExpr: ts.Expression, depth = 0): string[] => {
    if (depth > 5) return [];
    const expr = unwrapExpr(rawExpr);
    if (ts.isStringLiteralLike(expr)) return [expr.text];
    if (ts.isConditionalExpression(expr)) {
      return [
        ...resolveStrings(absPath, expr.whenTrue, depth + 1),
        ...resolveStrings(absPath, expr.whenFalse, depth + 1),
      ];
    }
    if (ts.isIdentifier(expr)) {
      const local = getIndex(absPath).consts.get(expr.text);
      if (local !== undefined) return resolveStrings(absPath, local, depth + 1);
      const imported = findImportedConst(absPath, expr.text);
      if (imported !== undefined) return resolveStrings(imported.file, imported.expr, depth + 1);
    }
    return [];
  };

  const collectKeys = (absPath: string, rawExpr: ts.Expression, depth = 0): Set<string> => {
    const keys = new Set<string>();
    if (depth > 4) return keys;
    const expr = unwrapExpr(rawExpr);
    if (ts.isObjectLiteralExpression(expr)) {
      for (const prop of expr.properties) {
        const key = propKeyName(prop);
        if (key !== undefined) {
          keys.add(key);
        } else if (ts.isSpreadAssignment(prop)) {
          for (const k of collectKeys(absPath, prop.expression, depth + 1)) keys.add(k);
        }
      }
    } else if (ts.isIdentifier(expr)) {
      const local = getIndex(absPath).consts.get(expr.text);
      if (local !== undefined) return collectKeys(absPath, local, depth + 1);
    }
    return keys;
  };

  const classifyBodyExpr = (
    absPath: string,
    rawExpr: ts.Expression,
    depth = 0,
  ): { body: boolean; preview: boolean } => {
    if (depth > 6) return { body: false, preview: false };
    const expr = unwrapExpr(rawExpr);
    if (ts.isObjectLiteralExpression(expr)) {
      let body = false;
      let preview = false;
      for (const prop of expr.properties) {
        const key = propKeyName(prop);
        if (key === "body") {
          // The store treats `body: undefined` as a preview, so it does not count here.
          body ||= !(ts.isPropertyAssignment(prop) && prop.initializer.getText() === "undefined");
        } else if (key === "bodyPreview") preview = true;
        else if (ts.isSpreadAssignment(prop)) {
          const sub = classifyBodyExpr(absPath, prop.expression, depth + 1);
          body ||= sub.body;
          preview ||= sub.preview;
        }
      }
      return { body, preview };
    }
    if (ts.isConditionalExpression(expr)) {
      const a = classifyBodyExpr(absPath, expr.whenTrue, depth + 1);
      const b = classifyBodyExpr(absPath, expr.whenFalse, depth + 1);
      return { body: a.body || b.body, preview: a.preview || b.preview };
    }
    if (
      ts.isBinaryExpression(expr) &&
      expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      return classifyBodyExpr(absPath, expr.right, depth + 1);
    }
    if (ts.isIdentifier(expr)) {
      const local = getIndex(absPath).consts.get(expr.text);
      if (local !== undefined) return classifyBodyExpr(absPath, local, depth + 1);
    }
    if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
      const fn = getIndex(absPath).functions.get(expr.expression.text);
      if (fn !== undefined && fn.body !== undefined) {
        if (!ts.isBlock(fn.body)) return classifyBodyExpr(absPath, fn.body, depth + 1);
        let body = false;
        let preview = false;
        const scanReturns = (node: ts.Node): void => {
          if (ts.isReturnStatement(node) && node.expression !== undefined) {
            const sub = classifyBodyExpr(absPath, node.expression, depth + 1);
            body ||= sub.body;
            preview ||= sub.preview;
            return;
          }
          if (ts.isFunctionLike(node)) return;
          ts.forEachChild(node, scanReturns);
        };
        scanReturns(fn.body);
        return { body, preview };
      }
    }
    return { body: false, preview: false };
  };

  const fullBodyTypes = new Set<string>();
  const previewTypes = new Set<string>();
  const unresolvedFiles = new Set<string>();

  for (const absPath of walkProductionTs(srcRoot)) {
    const rel = relative(srcRoot, absPath).replaceAll("\\", "/");
    const raw = overrides[rel] ?? readFileSync(absPath, "utf8");
    if (!raw.includes("externalId")) continue;
    const { sf } = getIndex(absPath);
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        const keys = collectKeys(absPath, node);
        if (
          keys.has("service") &&
          keys.has("type") &&
          keys.has("externalId") &&
          keys.has("title")
        ) {
          const bp = classifyBodyExpr(absPath, node);
          if (bp.body || bp.preview) {
            let serviceExpr: ts.Expression | undefined;
            let typeExpr: ts.Expression | undefined;
            for (const prop of node.properties) {
              const key = propKeyName(prop);
              if (key === "service") {
                serviceExpr = ts.isPropertyAssignment(prop)
                  ? prop.initializer
                  : ts.isShorthandPropertyAssignment(prop)
                    ? prop.name
                    : undefined;
              } else if (key === "type") {
                typeExpr = ts.isPropertyAssignment(prop)
                  ? prop.initializer
                  : ts.isShorthandPropertyAssignment(prop)
                    ? prop.name
                    : undefined;
              }
            }
            const services = serviceExpr === undefined ? [] : resolveStrings(absPath, serviceExpr);
            const types = typeExpr === undefined ? [] : resolveStrings(absPath, typeExpr);
            if (services.length === 0 || types.length === 0) {
              unresolvedFiles.add(rel);
            } else {
              for (const s of services) {
                for (const t of types) {
                  const id = `${s}:${t}`;
                  if (bp.body) fullBodyTypes.add(id);
                  else previewTypes.add(id);
                }
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  const previewOnlyTypes = new Set<string>(
    [...previewTypes].filter((id) => !fullBodyTypes.has(id)),
  );
  return { fullBodyTypes, previewOnlyTypes, unresolvedFiles };
}
