/**
 * The shape of a function: its syntax tree without types and with numbered local names. Two functions with
 * the same shape do the same, as far as the tree can say; whether to join them is still read by a person,
 * because the types were not compared.
 *
 * `null` for a function that cannot be shared by importing it: it uses something declared in its own file
 * or in a function around it, `this`, `arguments` or `import.meta`. A function whose local has the name of
 * an import (or of one of those) is left out too, since names are numbered without their scope.
 */
import { posix } from "node:path";
import ts from "typescript-compiler-api";

/** Shorter ones are one-liners that nobody would import. */
export const MIN_WORDS = 15;

export interface FoundFunction {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly exported: boolean;
  readonly shape: string;
}

type Callable = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;

/** What a name means outside the function that is looked at. */
interface Surroundings {
  readonly file: string;
  readonly imported: ReadonlyMap<string, string>;
  /** Declared in the file or in a function around: not reachable from elsewhere. */
  readonly local: ReadonlySet<string>;
}

const resolved = (file: string, specifier: string): string =>
  specifier.startsWith(".") ? posix.join(posix.dirname(file), specifier) : specifier;

function importsOf(source: ts.SourceFile, file: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const s of source.statements) {
    if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier)) continue;
    const from = resolved(file, s.moduleSpecifier.text);
    const clause = s.importClause;
    if (clause?.name !== undefined) found.set(clause.name.text, `${from}#default`);
    const bindings = clause?.namedBindings;
    if (bindings === undefined) continue;
    if (ts.isNamespaceImport(bindings)) found.set(bindings.name.text, `${from}#*`);
    else {
      for (const e of bindings.elements) {
        found.set(e.name.text, `${from}#${(e.propertyName ?? e.name).text}`);
      }
    }
  }
  return found;
}

function addNames(binding: ts.BindingName, into: Set<string>): void {
  if (ts.isIdentifier(binding)) into.add(binding.text);
  else {
    for (const e of binding.elements) if (!ts.isOmittedExpression(e)) addNames(e.name, into);
  }
}

/** The names declared under `root`, in the order of the text; those of inner functions only when `deep`. */
function declaredIn(root: ts.Node, deep: boolean, into: Set<string> = new Set()): Set<string> {
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) || ts.isParameter(n)) addNames(n.name, into);
    else if (
      (ts.isFunctionDeclaration(n) ||
        ts.isClassLike(n) ||
        ts.isEnumDeclaration(n) ||
        (deep && ts.isFunctionExpression(n))) &&
      n.name !== undefined
    ) {
      into.add(n.name.text);
    }
    if (deep || !ts.isFunctionLike(n)) ts.forEachChild(n, visit);
  };
  ts.forEachChild(root, visit);
  return into;
}

function localsOf(fn: ts.SignatureDeclaration, deep: boolean): Set<string> {
  const names = new Set<string>();
  for (const p of fn.parameters) addNames(p.name, names);
  return declaredIn(fn, deep, names);
}

const isTypeOnly = (n: ts.Node): boolean =>
  ts.isTypeParameterDeclaration(n) ||
  ts.isInterfaceDeclaration(n) ||
  ts.isTypeAliasDeclaration(n) ||
  (ts.isHeritageClause(n) && n.token === ts.SyntaxKind.ImplementsKeyword) ||
  (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n));

/** `x as T`, `x satisfies T`, `x!`, `(x)` and `extends X<T>` say no more than `x`. */
function unwrapped(n: ts.Node): ts.Node {
  let inner = n;
  while (
    ts.isAsExpression(inner) ||
    ts.isSatisfiesExpression(inner) ||
    ts.isParenthesizedExpression(inner) ||
    ts.isNonNullExpression(inner) ||
    ts.isExpressionWithTypeArguments(inner)
  ) {
    inner = inner.expression;
  }
  return inner;
}

/** `?` and `!` after a name, `:` before a type and the brackets around type arguments. */
function isTypePunctuation(child: ts.Node, next: ts.Node | undefined, parent: ts.Node): boolean {
  switch (child.kind) {
    case ts.SyntaxKind.ColonToken:
      return next !== undefined && isTypeOnly(next);
    case ts.SyntaxKind.QuestionToken:
      return ts.isParameter(parent) || ts.isPropertyDeclaration(parent);
    case ts.SyntaxKind.ExclamationToken:
      return ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent);
    case ts.SyntaxKind.LessThanToken:
    case ts.SyntaxKind.GreaterThanToken:
      return (
        ts.isCallOrNewExpression(parent) ||
        ts.isTaggedTemplateExpression(parent) ||
        ts.isFunctionLike(parent) ||
        ts.isClassLike(parent)
      );
    default:
      return false;
  }
}

class NotShareable extends Error {}

class ShapeWriter {
  readonly #numbers = new Map<string, string>();
  readonly #out: string[] = [];
  /** Words without the marks of the tree: what {@link MIN_WORDS} counts. */
  words = 0;

  constructor(
    private readonly source: ts.SourceFile,
    private readonly name: string,
    private readonly around: Surroundings,
    locals: ReadonlySet<string>,
  ) {
    for (const l of locals) {
      if (around.imported.has(l) || (around.local.has(l) && l !== name)) throw new NotShareable();
      this.#numbers.set(l, `$${this.#numbers.size}`);
    }
  }

  get text(): string {
    return this.#out.join(" ");
  }

  callable(fn: Callable): void {
    this.#node("function", () => {
      if (fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) this.#word("async");
      if (fn.asteriskToken !== undefined) this.#word("*");
      for (const p of fn.parameters) this.#visit(p);
      if (fn.body !== undefined) this.#body(fn.body);
    });
  }

  #word(text: string): void {
    this.words++;
    this.#out.push(text);
  }

  #node(label: string, inside: () => void): void {
    this.#out.push(`${label}(`);
    inside();
    this.#out.push(")");
  }

  /** `=> x` is `{ return x; }`. */
  #body(body: ts.ConciseBody): void {
    if (ts.isBlock(body)) this.#visit(body);
    else {
      this.#node("Block", () =>
        this.#node("ReturnStatement", () => {
          this.#word("return");
          this.#visit(body);
        }),
      );
    }
  }

  #identifier(n: ts.Identifier): void {
    const number = this.#numbers.get(n.text);
    if (number !== undefined) this.#word(number);
    else if (n.text === this.name) this.#word("@self");
    else if (n.text === "arguments" || this.around.local.has(n.text)) throw new NotShareable();
    else this.#word(this.around.imported.get(n.text) ?? n.text);
  }

  /** One statement is the same with and without braces. */
  #statement(n: ts.Statement): void {
    const only = ts.isBlock(n) && n.statements.length === 1 ? n.statements[0] : undefined;
    this.#visit(only ?? n);
  }

  #optional(n: ts.Node | undefined): void {
    if (n === undefined) this.#out.push("none");
    else if (ts.isStatement(n)) this.#statement(n);
    else this.#visit(n);
  }

  #children(n: ts.Node): void {
    const children = n.getChildren(this.source);
    children.forEach((child, i) => {
      if (isTypePunctuation(child, children[i + 1], n)) return;
      if (child.kind === ts.SyntaxKind.SyntaxList) this.#children(child);
      else this.#visit(child);
    });
  }

  /** The nodes whose own text would hide something, or say it in two ways. False: write the children. */
  #special(n: ts.Node): boolean {
    if (ts.isIfStatement(n)) {
      this.#visit(n.expression);
      this.#statement(n.thenStatement);
      this.#optional(n.elseStatement);
    } else if (ts.isForStatement(n)) {
      for (const part of [n.initializer, n.condition, n.incrementor, n.statement]) {
        this.#optional(part);
      }
    } else if (ts.isTaggedTemplateExpression(n)) {
      this.#visit(n.tag);
      this.#word(n.template.getText(this.source));
      this.#children(n.template);
    } else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      if (n.dotDotDotToken !== undefined) this.#word("...");
      else if (n.propertyName !== undefined) this.#property(n.propertyName);
      else if (ts.isIdentifier(n.name)) this.#property(n.name);
      this.#visit(n.name);
      if (n.initializer !== undefined) this.#visit(n.initializer);
    } else if (ts.isCallExpression(n) && this.#loadsRelative(n)) {
      this.#word(`import ${resolved(this.around.file, (n.arguments[0] as ts.StringLiteral).text)}`);
    } else return false;
    return true;
  }

  #loadsRelative(n: ts.CallExpression): boolean {
    const [first] = n.arguments;
    return (
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments.length === 1 &&
      first !== undefined &&
      ts.isStringLiteral(first)
    );
  }

  #property(name: ts.PropertyName): void {
    if (ts.isIdentifier(name)) this.#word(`.${name.text}`);
    else this.#visit(name);
  }

  #visit(node: ts.Node): void {
    if (isTypeOnly(node)) return;
    const n = unwrapped(node);
    if (n.kind === ts.SyntaxKind.ThisKeyword || ts.isMetaProperty(n)) throw new NotShareable();
    if (ts.isIdentifier(n)) {
      if (isPropertyName(n)) this.#word(`.${n.text}`);
      else if (isIntrinsicTag(n)) this.#word(`<${n.text}`);
      else this.#identifier(n);
    } else if (ts.isShorthandPropertyAssignment(n)) {
      this.#node("PropertyAssignment", () => {
        this.#word(`.${n.name.text}`);
        this.#word(":");
        this.#identifier(n.name);
        if (n.objectAssignmentInitializer !== undefined) this.#visit(n.objectAssignmentInitializer);
      });
    } else if (ts.isStringLiteralLike(n)) this.#word(JSON.stringify(n.text));
    else if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
      this.#node(ts.isArrowFunction(n) ? "arrow" : "function", () => {
        if (n.name !== undefined) this.#visit(n.name);
        this.callable(n);
      });
    } else if (n.getChildCount(this.source) === 0) this.#leaf(n);
    else {
      this.#node(ts.SyntaxKind[n.kind], () => {
        if (!this.#special(n)) this.#children(n);
      });
    }
  }

  #leaf(n: ts.Node): void {
    const separates =
      n.kind === ts.SyntaxKind.SemicolonToken || n.kind === ts.SyntaxKind.CommaToken;
    if (!separates && !isBlockBrace(n)) this.#word(n.getText(this.source));
  }
}

/** The braces of a block say nothing that its node does not; `=> x` has none. */
const isBlockBrace = (n: ts.Node): boolean =>
  (n.kind === ts.SyntaxKind.OpenBraceToken || n.kind === ts.SyntaxKind.CloseBraceToken) &&
  ts.isBlock(n.parent);

function isPropertyName(n: ts.Identifier): boolean {
  const p = n.parent;
  if (ts.isPropertyAccessExpression(p) || ts.isJsxAttribute(p)) return p.name === n;
  if (ts.isBindingElement(p)) return p.propertyName === n;
  return (ts.isObjectLiteralElement(p) || ts.isClassElement(p)) && p.name === n;
}

/** `<label>` is the HTML element, whatever a local is called. */
const isIntrinsicTag = (n: ts.Identifier): boolean =>
  (ts.isJsxOpeningLikeElement(n.parent) || ts.isJsxClosingElement(n.parent)) &&
  /^[a-z]/.test(n.text);

function shapeOf(
  source: ts.SourceFile,
  fn: Callable,
  name: string,
  around: Surroundings,
  minWords: number,
): string | null {
  try {
    const writer = new ShapeWriter(source, name, around, localsOf(fn, true));
    writer.callable(fn);
    return writer.words >= minWords ? writer.text : null;
  } catch (err) {
    if (err instanceof NotShareable) return null;
    throw err;
  }
}

/** The function that a declaration names, if it is one. */
function namedFunction(n: ts.Node): { fn: Callable; name: string; statement: ts.Node } | undefined {
  if (ts.isFunctionDeclaration(n) && n.body !== undefined && n.name !== undefined) {
    return { fn: n, name: n.name.text, statement: n };
  }
  if (!ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name) || n.initializer === undefined) {
    return undefined;
  }
  const value = unwrapped(n.initializer);
  if (!ts.isArrowFunction(value) && !ts.isFunctionExpression(value)) return undefined;
  return { fn: value, name: n.name.text, statement: n.parent.parent };
}

const isExported = (n: ts.Node): boolean =>
  ts.canHaveModifiers(n) &&
  (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

/** Every named function of a file that another file could import instead of having its own. */
export function functionsIn(
  file: string,
  text: string,
  minWords: number = MIN_WORDS,
): FoundFunction[] {
  if (text.startsWith("// GENERATED by ")) return [];
  const kind = file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const imported = importsOf(source, file);
  const found: FoundFunction[] = [];
  const visit = (n: ts.Node, local: ReadonlySet<string>): void => {
    const named = namedFunction(n);
    if (named !== undefined) {
      const { fn, name, statement } = named;
      const shape = shapeOf(source, fn, name, { file, imported, local }, minWords);
      if (shape !== null) {
        const line = source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1;
        found.push({ file, name, line, exported: isExported(statement), shape });
      }
    }
    const inner = ts.isFunctionLike(n) ? new Set([...local, ...localsOf(n, false)]) : local;
    ts.forEachChild(n, (child) => visit(child, inner));
  };
  visit(source, declaredIn(source, false));
  return found;
}
