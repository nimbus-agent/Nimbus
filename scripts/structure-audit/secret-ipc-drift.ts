/**
 * Derives, from the gateway's IPC handler sources, which methods read a secret-shaped parameter
 * or return a `secretResult(...)` — the drift guard for `SECRET_IPC_METHODS` (IPC secrets S4,
 * design `2026-12-02-ipc-secret-channel-design.md` §4; invariant I62).
 *
 * Handler-scoped, not file-scoped: a file dispatching `clip.pair` beside `clip.status` must not
 * flag the status method. Each dispatch site (an `"x.y": handler` property, a `case "x.y":`, an
 * `if (method === "x.y")` branch) is followed into the functions it calls — same file or imported
 * from elsewhere under `ipc/` — and only what that handler reaches is attributed to it.
 *
 * Parsing only (`ts.createSourceFile`, no type checker), the way `check-connector-hosts.ts` does.
 * Calls resolve through same-file declarations, relative named imports, barrel re-exports and
 * object-literal handler tables. STATED BOUND: a handler reached only through a computed or
 * aliased path the parser cannot follow (a dynamic import, a method on an injected object) is
 * invisible here; the I62 gate still refuses every LISTED method, so what this bound costs is a
 * new secret method shipping unlisted, not a listed one running unproven.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript-compiler-api";

/** A secret-shaped parameter name: exact names, or an identifier-like name with a secret suffix. */
const EXACT = new Set([
  "token",
  "secret",
  "secrets",
  "password",
  "passphrase",
  "credentials",
  "value",
  "code",
  "recoverySeed",
]);
const SUFFIX =
  /(Token|ApiKey|AppKey|ClientSecret|PrivateKey|SecretAccessKey|AccessKey|RecoverySeed|Passphrase|Password)$/;
const IDENTIFIER_LIKE = /^[A-Za-z][A-Za-z0-9]*$/;

export function isSecretShaped(name: string): boolean {
  return EXACT.has(name) || (IDENTIFIER_LIKE.test(name) && SUFFIX.test(name));
}

const METHOD_NAME = /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z][a-zA-Z0-9]*)+$/;
const MAX_DEPTH = 8;

interface ParsedFile {
  readonly path: string;
  readonly sf: ts.SourceFile;
  /** Top-level functions and `const x = (...) => ...` / `const X = [...]`, by name. */
  readonly decls: Map<string, ts.Node>;
  /** Named imports and named re-exports: local name → { file it resolves to, exported name }. */
  readonly imports: Map<string, { file: string; name: string }>;
}

export interface Attribution {
  readonly method: string;
  /** Where the dispatch entry is (repo-relative `file:line`). */
  readonly site: string;
  readonly secretReads: ReadonlySet<string>;
  readonly returnsSecret: boolean;
}

function listTs(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listTs(p));
    else if (
      e.name.endsWith(".ts") &&
      !/\.test(-support)?\.ts$/.test(e.name) &&
      !e.name.endsWith(".test-support.ts")
    ) {
      out.push(p);
    }
  }
  return out;
}

function parse(path: string, root: string): ParsedFile {
  const sf = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const decls = new Map<string, ts.Node>();
  const imports = new Map<string, { file: string; name: string }>();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name !== undefined) decls.set(st.name.text, st);
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer !== undefined)
          decls.set(d.name.text, d.initializer);
      }
    }
    if (
      ts.isImportDeclaration(st) &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      st.moduleSpecifier.text.startsWith(".") &&
      st.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(st.importClause.namedBindings)
    ) {
      const target = resolve(dirname(path), st.moduleSpecifier.text);
      if (!target.startsWith(root)) continue;
      for (const el of st.importClause.namedBindings.elements) {
        imports.set(el.name.text, { file: target, name: (el.propertyName ?? el.name).text });
      }
    }
    // export { a as b } from "./x" — a barrel such as `connector-rpc-handlers/index.ts`.
    if (
      ts.isExportDeclaration(st) &&
      st.moduleSpecifier !== undefined &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      st.moduleSpecifier.text.startsWith(".") &&
      st.exportClause !== undefined &&
      ts.isNamedExports(st.exportClause)
    ) {
      const target = resolve(dirname(path), st.moduleSpecifier.text);
      if (!target.startsWith(root)) continue;
      for (const el of st.exportClause.elements) {
        imports.set(el.name.text, { file: target, name: (el.propertyName ?? el.name).text });
      }
    }
  }
  return { path, sf, decls, imports };
}

/** Every dispatch entry in a file: (method, the node its handler starts from). */
function entries(f: ParsedFile): Array<{ method: string; node: ts.Node; line: number }> {
  const out: Array<{ method: string; node: ts.Node; line: number }> = [];
  const lineOf = (n: ts.Node): number => f.sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
  const visit = (n: ts.Node): void => {
    // "x.y": handler
    if (
      ts.isPropertyAssignment(n) &&
      ts.isStringLiteral(n.name) &&
      METHOD_NAME.test(n.name.text) &&
      (ts.isArrowFunction(n.initializer) ||
        ts.isFunctionExpression(n.initializer) ||
        ts.isIdentifier(n.initializer) ||
        ts.isCallExpression(n.initializer))
    ) {
      out.push({ method: n.name.text, node: n.initializer, line: lineOf(n) });
    }
    // case "x.y": … (grouped fallthrough labels share the first statements that follow)
    if (ts.isCaseBlock(n)) {
      const pendingLabels: string[] = [];
      for (const clause of n.clauses) {
        if (
          ts.isCaseClause(clause) &&
          ts.isStringLiteral(clause.expression) &&
          METHOD_NAME.test(clause.expression.text)
        ) {
          pendingLabels.push(clause.expression.text);
        }
        if (clause.statements.length > 0) {
          for (const m of pendingLabels)
            out.push({ method: m, node: clause, line: lineOf(clause) });
          pendingLabels.length = 0;
        }
      }
    }
    // if (method === "x.y" [|| method === "z.w"]) { … }
    if (ts.isIfStatement(n)) {
      for (const m of methodsCompared(n.expression))
        out.push({ method: m, node: n.thenStatement, line: lineOf(n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(f.sf);
  return out;
}

function methodsCompared(e: ts.Expression): string[] {
  if (ts.isParenthesizedExpression(e)) return methodsCompared(e.expression);
  if (ts.isBinaryExpression(e)) {
    const op = e.operatorToken.kind;
    if (op === ts.SyntaxKind.BarBarToken)
      return [...methodsCompared(e.left), ...methodsCompared(e.right)];
    if (op === ts.SyntaxKind.EqualsEqualsEqualsToken) {
      const [id, lit] = ts.isIdentifier(e.left) ? [e.left, e.right] : [e.right, e.left];
      if (
        ts.isIdentifier(id) &&
        id.text === "method" &&
        ts.isStringLiteral(lit) &&
        METHOD_NAME.test(lit.text)
      ) {
        return [lit.text];
      }
    }
  }
  return [];
}

/** Collects secret-shaped reads and `secretResult(` calls reachable from `start`. */
function reach(
  start: ts.Node,
  home: ParsedFile,
  files: Map<string, ParsedFile>,
): { reads: Set<string>; returnsSecret: boolean } {
  const reads = new Set<string>();
  let returnsSecret = false;
  const seen = new Set<ts.Node>();
  const fileOf = (p: string): ParsedFile | undefined =>
    files.get(p) ?? files.get(`${p}.ts`) ?? files.get(p.replace(/\.js$/, ".ts"));
  const resolveName = (
    name: string,
    f: ParsedFile,
    hops = 0,
  ): { node: ts.Node; file: ParsedFile } | undefined => {
    const local = f.decls.get(name);
    if (local !== undefined) return { node: local, file: f };
    const imp = f.imports.get(name);
    if (imp === undefined || hops > 4) return undefined;
    const target = fileOf(imp.file);
    // Through barrels: the target may itself re-export the name.
    return target === undefined ? undefined : resolveName(imp.name, target, hops + 1);
  };
  const noteLiteral = (lit: ts.Node): void => {
    if (
      (ts.isStringLiteral(lit) || ts.isNoSubstitutionTemplateLiteral(lit)) &&
      isSecretShaped(lit.text)
    )
      reads.add(lit.text);
  };
  const walk = (node: ts.Node, f: ParsedFile, depth: number): void => {
    if (seen.has(node) || depth > MAX_DEPTH) return;
    seen.add(node);
    const visit = (n: ts.Node): void => {
      if (ts.isElementAccessExpression(n)) noteLiteral(n.argumentExpression);
      if (ts.isCallExpression(n)) {
        for (const a of n.arguments) noteLiteral(a);
        const callee = n.expression;
        const name = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : undefined;
        if (name === "secretResult") returnsSecret = true;
        if (name !== undefined) {
          const target = resolveName(name, f);
          if (target !== undefined) walk(target.node, target.file, depth + 1);
        }
      }
      if (ts.isBindingElement(n)) {
        const key = n.propertyName ?? n.name;
        if (ts.isIdentifier(key) && isSecretShaped(key.text)) reads.add(key.text);
      }
      if (ts.isIdentifier(n) && !ts.isPropertyAccessExpression(n.parent)) {
        // A referenced field list (`PAT_TOKEN_FIELDS`, `KEY_FIELDS`) or a handler named by value.
        const target = resolveName(n.text, f);
        if (target !== undefined) {
          let init = target.node;
          while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression;
          if (ts.isArrayLiteralExpression(init)) for (const el of init.elements) noteLiteral(el);
          else if (
            ts.isArrowFunction(init) ||
            ts.isFunctionExpression(init) ||
            ts.isFunctionDeclaration(init) ||
            // A lookup table of handlers (`APPLIERS[service](ctx)`): every entry is reachable.
            ts.isObjectLiteralExpression(init)
          ) {
            walk(init, target.file, depth + 1);
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
  };
  walk(start, home, 0);
  return { reads, returnsSecret };
}

/** Every dispatch entry under `ipcRoot`, with what its handler reads and returns. */
export function attributeSecretIpc(repoRoot: string, ipcRoot: string): Attribution[] {
  const root = resolve(ipcRoot);
  const files = new Map<string, ParsedFile>();
  for (const p of listTs(root)) files.set(resolve(p), parse(resolve(p), root));
  const out: Attribution[] = [];
  for (const f of files.values()) {
    for (const e of entries(f)) {
      const { reads, returnsSecret } = reach(e.node, f, files);
      out.push({
        method: e.method,
        site: `${relative(repoRoot, f.path).replaceAll("\\", "/")}:${e.line}`,
        secretReads: reads,
        returnsSecret,
      });
    }
  }
  return out;
}
