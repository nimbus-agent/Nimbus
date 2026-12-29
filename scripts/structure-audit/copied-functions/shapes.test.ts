import { describe, expect, test } from "bun:test";
import { functionsIn } from "./shapes.ts";

const A = "packages/gateway/src/one/a.ts";
const B = "packages/gateway/src/two/b.ts";

/** The shape of the function `f` in a file; every length counts here. */
function shapeOf(code: string, file: string = A): string | undefined {
  return functionsIn(file, code, 1).find((f) => f.name === "f")?.shape;
}

const EQUAL: ReadonlyArray<readonly [string, string, string]> = [
  [
    "other names for parameters and locals",
    "function f(a: string) { const n = a.trim(); return n + a; }",
    "function f(text: string) { const cut = text.trim(); return cut + text; }",
  ],
  [
    "an arrow and a function",
    "const f = (x: number) => x + 1;",
    "function f(x: number) { return x + 1; }",
  ],
  [
    "types, casts and parentheses that change nothing",
    "function f(x: unknown): string { const r: string = (x as string)!; return (r); }",
    "function f(x) { const r = x; return r satisfies string; }",
  ],
  [
    "type arguments",
    "const f = (x) => new Map<string, number>(g<string>(x));",
    "const f = (x) => new Map(g(x));",
  ],
  [
    "one statement with and without braces",
    "function f(x) { if (x) { return 1; } return 2; }",
    "function f(x) { if (x) return 1; return 2; }",
  ],
  ["short and long properties", "const f = (id) => ({ id });", "const f = (key) => ({ id: key });"],
  ["short and long patterns", "const f = ({ id }) => id;", "const f = ({ id: key }) => key;"],
  ["trailing commas and quotes", "const f = (x) => g(x, 'a',);", 'const f = (x) => g(x, "a");'],
  [
    "a type declared inside",
    "function f(x) { type T = string; const y: T = x; return y; }",
    "function f(x) { const y = x; return y; }",
  ],
  [
    "its own name",
    "function f(n) { return n ? f(n - 1) : 0; }",
    "const f = (n) => (n ? f(n - 1) : 0);",
  ],
];

const DIFFERENT: ReadonlyArray<readonly [string, string, string]> = [
  ["another operator", "const f = (a, b) => a + b;", "const f = (a, b) => a - b;"],
  ["another prefix operator", "const f = (a) => -a;", "const f = (a) => +a;"],
  [
    "parentheses that change the order",
    "const f = (a, b, c) => (a + b) * c;",
    "const f = (a, b, c) => a + b * c;",
  ],
  [
    "the comma operator and two arguments",
    "const f = (a, b) => g((a, b));",
    "const f = (a, b) => g(a, b);",
  ],
  ["void", "const f = (a) => void g(a);", "const f = (a) => g(a);"],
  ["another literal", "const f = (a) => a + 1;", "const f = (a) => a + 2;"],
  ["another property", "const f = (a) => a.x;", "const f = (a) => a.y;"],
  ["swapped parameters", "const f = (a, b) => a - b;", "const f = (b, a) => a - b;"],
  ["one parameter more", "const f = (a) => a;", "const f = (a, b) => a;"],
  ["a rest parameter", "const f = (a) => g(a);", "const f = (...a) => g(a);"],
  ["async", "const f = async (a) => a;", "const f = (a) => a;"],
  ["a generator", "function* f(a) { return a; }", "function f(a) { return a; }"],
  [
    "an object and an array pattern",
    "const f = ({ x: a, y: b }) => a + b;",
    "const f = ([a, b]) => a + b;",
  ],
  ["a default value", "const f = (n = 1) => n;", "const f = (n = 500) => n;"],
  ["a default value in a pattern", "const f = ({ n = 1 }) => n;", "const f = ({ n = 500 }) => n;"],
  [
    "other names taken out of an object",
    "function f(r) { const { id, title } = r; return id + title; }",
    "function f(r) { const { key, label } = r; return key + label; }",
  ],
  [
    "other names put into an object",
    "const f = (id) => ({ id });",
    "const f = (name) => ({ name });",
  ],
  [
    "another base class",
    "function f() { class E extends TypeError {} return new E(); }",
    "function f() { class E extends RangeError {} return new E(); }",
  ],
  [
    "the if that owns the else",
    "function f(a, b) { if (a) { if (b) g(); } else h(); }",
    "function f(a, b) { if (a) if (b) g(); else h(); }",
  ],
  [
    "the parts of a for",
    "function f(x) { for (; x; ) g(); }",
    "function f(x) { for (x; ; ) g(); }",
  ],
  ["a hole in an array", "const f = (a) => [, a];", "const f = (a) => [a];"],
  ["an optional call", "const f = (a) => a?.b();", "const f = (a) => a.b();"],
  [
    "raw text of a tagged template",
    "const f = () => String.raw`a\\nb`;",
    "const f = () => String.raw`a\nb`;",
  ],
  [
    "let and const",
    "function f(a) { let b = a; return b; }",
    "function f(a) { const b = a; return b; }",
  ],
];

describe("shapes that are equal", () => {
  test.each(EQUAL)("%s", (_name, one, other) => {
    expect(shapeOf(one)).toBeDefined();
    expect(shapeOf(one)).toBe(shapeOf(other));
  });

  test("the same helper imported from another folder, under another name", () => {
    const one = 'import { cut } from "../util/text.ts"; const f = (x) => cut(x);';
    const other = 'import { cut as trim } from "../../util/text.ts"; const f = (x) => trim(x);';
    expect(shapeOf(one, A)).toBeDefined();
    expect(shapeOf(one, A)).toBe(shapeOf(other, "packages/gateway/src/two/deep/b.ts"));
  });
});

describe("shapes that differ", () => {
  test.each(DIFFERENT)("%s", (_name, one, other) => {
    expect(shapeOf(one)).toBeDefined();
    expect(shapeOf(other)).toBeDefined();
    expect(shapeOf(one)).not.toBe(shapeOf(other));
  });

  test("a helper of the same name from another module", () => {
    const one = 'import { parse } from "yaml"; const f = (x) => parse(x);';
    const other = 'import { parse } from "smol-toml"; const f = (x) => parse(x);';
    expect(shapeOf(one)).toBeDefined();
    expect(shapeOf(one)).not.toBe(shapeOf(other));
  });

  test("a relative import() in two folders", () => {
    const code = 'const f = () => import("./helpers.ts");';
    expect(shapeOf(code, A)).toBeDefined();
    expect(shapeOf(code, A)).not.toBe(shapeOf(code, B));
  });
});

describe("functions that are left out", () => {
  test.each([
    ["uses something of its own file", "const LIMIT = 5; const f = (a) => a > LIMIT;"],
    [
      "uses a local of the function around it",
      "function outer(rows) { const f = (i) => rows[i]; return f; }",
    ],
    ["uses this", "function f() { return this.a; }"],
    ["uses arguments", "function f() { return arguments.length; }"],
    ["uses import.meta", "const f = () => import.meta.dir;"],
    [
      "gives a local the name of an import",
      'import { parse } from "yaml"; const f = (x) => parse(x.map((parse) => parse + 1));',
    ],
  ])("%s", (_name, code) => {
    expect(shapeOf(code)).toBeUndefined();
  });

  test("a function under the limit", () => {
    const code = "export function f(a) { return a.trim(); }";
    expect(functionsIn(A, code, 4)).toHaveLength(1);
    expect(functionsIn(A, code)).toEqual([]);
  });

  test("a generated file", () => {
    expect(functionsIn(A, "// GENERATED by scripts/gen.ts\nconst f = (a) => a + 1;", 1)).toEqual(
      [],
    );
  });
});

test("says where a function stands and whether it is exported", () => {
  const code = "\nexport const f = (a) => a + 1;\nfunction g(a) { return a + 2; }\n";
  expect(functionsIn(A, code, 1).map(({ shape: _s, ...rest }) => rest)).toEqual([
    { file: A, name: "f", line: 2, exported: true },
    { file: A, name: "g", line: 3, exported: false },
  ]);
});
