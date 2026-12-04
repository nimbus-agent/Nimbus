/**
 * Derives, from the gateway's IPC handler sources, which methods read a secret-shaped parameter
 * or return a `secretResult(...)` — the drift guard for `SECRET_IPC_METHODS` (IPC secrets S4,
 * design `2026-12-02-ipc-secret-channel-design.md` §4; invariant I62).
 *
 * Handler-scoped, not file-scoped: a file dispatching `clip.pair` beside `clip.status` must not
 * flag the status method. Each dispatch site under `ipc/` (an `"x.y": handler` property, a
 * `case "x.y":`, an `if (method === "x.y")` branch) is followed into the functions it calls,
 * anywhere under `packages/gateway/src`, and only what that handler reaches is attributed to it.
 * Every secret-shaped read under `ipc/` that no handler reaches is reported too, so a secret read
 * the walk cannot connect to a method fails instead of vanishing.
 *
 * Parsing only (`ts.createSourceFile`, no type checker), the way `check-connector-hosts.ts` does.
 * Calls resolve through same-file declarations, relative named imports, barrel re-exports and
 * object-literal handler tables. STATED BOUND: a handler reached only through a computed or
 * aliased path the parser cannot follow is invisible to the attribution — but its reads still
 * surface as unreached reads; the I62 gate refuses every LISTED method regardless.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript-compiler-api";

/** Names that are a secret on their own (compared lower-cased, `_` removed). */
const SECRET_WORDS = new Set([
  "token",
  "secret",
  "secrets",
  "password",
  "passphrase",
  "credentials",
  "value",
  "code",
  "recoveryseed",
  "apikey",
  "appkey",
  "apitoken",
  "clientsecret",
  "privatekey",
  "accesskey",
  "secretkey",
  "secretaccesskey",
  "refreshtoken",
  "accesstoken",
]);
/** A name containing one of these is secret-shaped (`privateKeyPem`, `datadogApiKey`). */
const SECRET_INFIXES = [
  "privatekey",
  "clientsecret",
  "apikey",
  "apitoken",
  "secretaccesskey",
  "refreshtoken",
  "accesstoken",
  "password",
  "passphrase",
  "recoveryseed",
];
/** A name ending in one of these is secret-shaped (`githubToken`, `webhookSecret`). */
const SECRET_SUFFIXES = ["token", "secret", "appkey", "accesskey", "secretkey"];
const IDENTIFIER_LIKE = /^[A-Za-z][A-Za-z0-9_]*$/;

export function isSecretShaped(name: string): boolean {
  if (!IDENTIFIER_LIKE.test(name)) return false;
  const n = name.toLowerCase().replaceAll("_", "");
  return (
    SECRET_WORDS.has(n) ||
    SECRET_INFIXES.some((w) => n.includes(w)) ||
    SECRET_SUFFIXES.some((w) => n.endsWith(w))
  );
}

/** Objects whose property reads are parameter reads (`params.apiToken`, `rec.token`). */
const PARAM_OBJECTS = new Set(["params", "p", "rec", "r", "args", "input", "body", "payload"]);
const METHOD_NAME = /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z][a-zA-Z0-9]*)+$/;
const MAX_DEPTH = 12;

interface ParsedFile {
  readonly path: string;
  readonly sf: ts.SourceFile;
  /** Top-level functions and `const x = …` initializers, by name. */
  readonly decls: Map<string, ts.Node>;
  /** Named imports and named re-exports: local name → { file it resolves to, exported name }. */
  readonly imports: Map<string, { file: string; name: string }>;
}

export interface Attribution {
  readonly method: string;
  /** Where the dispatch entry is (repo-relative `file:line`). */
  readonly site: string;
  readonly secretReads: ReadonlySet<string>;
  /** Where each attributed read is (`file:line name`), for the failure message. */
  readonly readSites: readonly string[];
  readonly returnsSecret: boolean;
}

export interface DriftScan {
  readonly attributions: readonly Attribution[];
  /** Secret-shaped reads under `ipc/` that no dispatch entry reaches (`file:line name`). */
  readonly unreachedReads: readonly string[];
}

function listTs(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "testing" && e.name !== "__fixtures__") out.push(...listTs(p));
    } else if (e.name.endsWith(".ts") && !/\.test(-support|-helpers)?\.ts$/.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

function relativeTarget(
  path: string,
  spec: ts.Expression | undefined,
  root: string,
): string | undefined {
  if (spec === undefined || !ts.isStringLiteral(spec) || !spec.text.startsWith("."))
    return undefined;
  const target = resolve(dirname(path), spec.text);
  return target.startsWith(root) ? target : undefined;
}

function parse(path: string, root: string): ParsedFile {
  const sf = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const decls = new Map<string, ts.Node>();
  const imports = new Map<string, { file: string; name: string }>();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name !== undefined) decls.set(st.name.text, st);
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer !== undefined) {
          decls.set(d.name.text, d.initializer);
        }
      }
    }
    if (ts.isImportDeclaration(st)) {
      const target = relativeTarget(path, st.moduleSpecifier, root);
      const bindings = st.importClause?.namedBindings;
      if (target !== undefined && bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          imports.set(el.name.text, { file: target, name: (el.propertyName ?? el.name).text });
        }
      }
    }
    // export { a as b } from "./x" — a barrel such as `connector-rpc-handlers/index.ts`.
    if (
      ts.isExportDeclaration(st) &&
      st.exportClause !== undefined &&
      ts.isNamedExports(st.exportClause)
    ) {
      const target = relativeTarget(path, st.moduleSpecifier, root);
      if (target !== undefined) {
        for (const el of st.exportClause.elements) {
          imports.set(el.name.text, { file: target, name: (el.propertyName ?? el.name).text });
        }
      }
    }
  }
  return { path, sf, decls, imports };
}

function lineOf(f: ParsedFile, n: ts.Node): number {
  return f.sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
}

function isHandlerValue(e: ts.Expression): boolean {
  return (
    ts.isArrowFunction(e) ||
    ts.isFunctionExpression(e) ||
    ts.isIdentifier(e) ||
    ts.isCallExpression(e)
  );
}

function methodsCompared(e: ts.Expression): string[] {
  if (ts.isParenthesizedExpression(e)) return methodsCompared(e.expression);
  if (!ts.isBinaryExpression(e)) return [];
  const op = e.operatorToken.kind;
  if (op === ts.SyntaxKind.BarBarToken)
    return [...methodsCompared(e.left), ...methodsCompared(e.right)];
  if (op !== ts.SyntaxKind.EqualsEqualsEqualsToken) return [];
  const id = ts.isIdentifier(e.left) ? e.left : e.right;
  const lit = id === e.left ? e.right : e.left;
  const isMethodId = ts.isIdentifier(id) && id.text === "method";
  return isMethodId && ts.isStringLiteral(lit) && METHOD_NAME.test(lit.text) ? [lit.text] : [];
}

function caseEntries(
  f: ParsedFile,
  block: ts.CaseBlock,
): Array<{ method: string; node: ts.Node; line: number }> {
  const out: Array<{ method: string; node: ts.Node; line: number }> = [];
  const pending: string[] = [];
  for (const clause of block.clauses) {
    if (
      ts.isCaseClause(clause) &&
      ts.isStringLiteral(clause.expression) &&
      METHOD_NAME.test(clause.expression.text)
    ) {
      pending.push(clause.expression.text);
    }
    if (clause.statements.length > 0) {
      // Grouped fallthrough labels share the first statements that follow.
      for (const m of pending) out.push({ method: m, node: clause, line: lineOf(f, clause) });
      pending.length = 0;
    }
  }
  return out;
}

/** Every dispatch entry in a file: (method, the node its handler starts from). */
function entries(f: ParsedFile): Array<{ method: string; node: ts.Node; line: number }> {
  const out: Array<{ method: string; node: ts.Node; line: number }> = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isPropertyAssignment(n) &&
      ts.isStringLiteral(n.name) &&
      METHOD_NAME.test(n.name.text) &&
      isHandlerValue(n.initializer)
    ) {
      out.push({ method: n.name.text, node: n.initializer, line: lineOf(f, n) });
    }
    if (ts.isCaseBlock(n)) out.push(...caseEntries(f, n));
    if (ts.isIfStatement(n)) {
      for (const m of methodsCompared(n.expression))
        out.push({ method: m, node: n.thenStatement, line: lineOf(f, n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(f.sf);
  return out;
}

function unwrap(e: ts.Expression): ts.Expression {
  let cur = e;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

/**
 * Whether `e` names the request's parameters. Inside `ipc/` the usual local names count
 * (`params`, `rec`, `p`, …); outside it only `params` does, because there `rec` and friends
 * usually hold a parsed Vault or store record, not an IPC request.
 */
function isParamObject(e: ts.Expression, strict: boolean): boolean {
  const obj = unwrap(e);
  if (!ts.isIdentifier(obj)) return false;
  return strict ? obj.text === "params" : PARAM_OBJECTS.has(obj.text);
}

/**
 * The nodes that may name a secret a node reads. Inside `ipc/` (where parameters are parsed):
 * a literal key, a helper argument, a destructured key, a param property. Outside `ipc/`
 * (`strict`): only a read off a params-like object, so business code's own literals do not count.
 */
function readNameAt(n: ts.Node, strict: boolean): ts.Node[] {
  if (ts.isElementAccessExpression(n)) {
    return !strict || isParamObject(n.expression, true) ? [n.argumentExpression] : [];
  }
  if (strict) {
    return ts.isPropertyAccessExpression(n) && isParamObject(n.expression, true) ? [n.name] : [];
  }
  // A helper's string-literal argument names a field (`requireString(p, "token")`); a variable
  // passed along (`fingerprint(token)`) is not a read of the request.
  if (ts.isCallExpression(n)) return n.arguments.filter((a) => ts.isStringLiteralLike(a));
  if (ts.isBindingElement(n)) {
    const key = n.propertyName ?? n.name;
    return ts.isIdentifier(key) ? [key] : [];
  }
  if (ts.isPropertyAccessExpression(n)) return isParamObject(n.expression, false) ? [n.name] : [];
  return [];
}

/** Too generic to mean a secret outside the files that parse IPC parameters. */
const GENERIC = new Set(["value", "code"]);

function secretNameOf(n: ts.Node, strict: boolean): string | undefined {
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isIdentifier(n)) {
    if (strict && GENERIC.has(n.text)) return undefined;
    return isSecretShaped(n.text) ? n.text : undefined;
  }
  return undefined;
}

function calleeName(n: ts.CallExpression): string | undefined {
  if (ts.isIdentifier(n.expression)) return n.expression.text;
  if (ts.isPropertyAccessExpression(n.expression)) return n.expression.name.text;
  return undefined;
}

class Reach {
  readonly reads = new Set<string>();
  readonly sites: string[] = [];
  returnsSecret = false;
  private readonly seen = new Set<ts.Node>();

  constructor(
    private readonly files: Map<string, ParsedFile>,
    private readonly reached: Set<string>,
    /** Files outside this root are read strictly (see `readNameAt`). */
    private readonly ipcRoot: string,
  ) {}

  private strict(f: ParsedFile): boolean {
    return !f.path.startsWith(this.ipcRoot);
  }

  private fileOf(p: string): ParsedFile | undefined {
    return (
      this.files.get(p) ?? this.files.get(`${p}.ts`) ?? this.files.get(p.replace(/\.js$/, ".ts"))
    );
  }

  private resolveName(
    name: string,
    f: ParsedFile,
    hops = 0,
  ): { node: ts.Node; file: ParsedFile } | undefined {
    const local = f.decls.get(name);
    if (local !== undefined) return { node: local, file: f };
    const imp = f.imports.get(name);
    if (imp === undefined || hops > 4) return undefined;
    const target = this.fileOf(imp.file);
    // Through barrels: the target may itself re-export the name.
    return target === undefined ? undefined : this.resolveName(imp.name, target, hops + 1);
  }

  private follow(name: string, f: ParsedFile, depth: number): void {
    const target = this.resolveName(name, f);
    if (target === undefined) return;
    const init = unwrap(target.node as ts.Expression);
    if (ts.isArrayLiteralExpression(init)) {
      // A referenced field list (`PAT_TOKEN_FIELDS`, `KEY_FIELDS`).
      if (!this.strict(target.file)) for (const el of init.elements) this.note(el, target.file);
      return;
    }
    const walkable =
      ts.isArrowFunction(init) ||
      ts.isFunctionExpression(init) ||
      ts.isFunctionDeclaration(init) ||
      // A lookup table of handlers (`APPLIERS[service](ctx)`): every entry is reachable.
      ts.isObjectLiteralExpression(init) ||
      // A handler built by a factory (`const x = singleApiKeyAuth("climatiq", …)`).
      ts.isCallExpression(init);
    if (walkable) this.walk(init, target.file, depth + 1);
  }

  private note(n: ts.Node, f: ParsedFile): void {
    const name = secretNameOf(n, this.strict(f));
    if (name === undefined) return;
    this.reads.add(name);
    this.sites.push(`${f.path}|${lineOf(f, n)}|${name}`);
    this.reached.add(`${f.path}|${lineOf(f, n)}|${name}`);
  }

  walk(node: ts.Node, f: ParsedFile, depth: number): void {
    if (this.seen.has(node) || depth > MAX_DEPTH) return;
    this.seen.add(node);
    const visit = (n: ts.Node): void => {
      for (const r of readNameAt(n, this.strict(f))) this.note(r, f);
      if (ts.isCallExpression(n)) {
        const name = calleeName(n);
        if (name === "secretResult") this.returnsSecret = true;
        if (name !== undefined) this.follow(name, f, depth);
      }
      // An identifier names a declaration — except the member name after a dot (`x.map`), which
      // is not one; the object before it (`KEY_FIELDS.map`) is.
      const isMemberName = ts.isPropertyAccessExpression(n.parent) && n.parent.name === n;
      if (ts.isIdentifier(n) && !isMemberName) this.follow(n.text, f, depth);
      ts.forEachChild(n, visit);
    };
    visit(node);
  }
}

/** Every secret-shaped read in a file, as `path|line|name`. */
function allReads(f: ParsedFile): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    for (const r of readNameAt(n, false)) {
      const name = secretNameOf(r, false);
      if (name !== undefined) out.push(`${f.path}|${lineOf(f, r)}|${name}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(f.sf);
  return out;
}

/**
 * Every dispatch entry under `ipcRoot` with what its handler reads and returns, and every
 * secret-shaped read under `ipcRoot` that no entry reaches. Calls resolve under `srcRoot`.
 */
export function scanSecretIpc(repoRoot: string, srcRoot: string, ipcRoot: string): DriftScan {
  const src = resolve(srcRoot);
  const ipc = resolve(ipcRoot);
  const files = new Map<string, ParsedFile>();
  for (const p of listTs(src)) files.set(resolve(p), parse(resolve(p), src));
  const rel = (p: string): string => relative(repoRoot, p).split(sep).join("/");
  const site = (k: string): string => {
    const [path = "", line = "", name = ""] = k.split("|");
    return `${rel(path)}:${line} ${name}`;
  };
  const reached = new Set<string>();
  const attributions: Attribution[] = [];
  const ipcFiles = [...files.values()].filter(
    (f) => f.path.startsWith(ipc + sep) || f.path === ipc,
  );
  for (const f of ipcFiles) {
    for (const e of entries(f)) {
      const r = new Reach(files, reached, ipc);
      r.walk(e.node, f, 0);
      attributions.push({
        method: e.method,
        site: `${rel(f.path)}:${e.line}`,
        secretReads: r.reads,
        readSites: r.sites.map(site),
        returnsSecret: r.returnsSecret,
      });
    }
  }
  const unreachedReads = ipcFiles
    .flatMap(allReads)
    .filter((k) => !reached.has(k))
    .map(site);
  return { attributions, unreachedReads };
}
