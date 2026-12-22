import { describe, expect, test } from "bun:test";
import { findAssignedKeys } from "./writer-emissions/assigned-keys.ts";
import {
  callArguments,
  findConstDeclaration,
  findEnclosingBraceRange,
  findFunctionBodyOrExpr,
  findFunctionDeclaration,
} from "./writer-emissions/declarations.ts";
import { resolveStringValues } from "./writer-emissions/string-values.ts";

describe("resolveStringValues", () => {
  test.each([
    ['"a"', ["a"]],
    ["`a`", ["a"]],
    ["'a' as const", ["a"]],
    ['""', [""]],
    ['x ? "a" : "b"', ["a", "b"]],
    ["NAME", ["n"]],
    ["ALIAS", ["__UNRESOLVED__"]],
    ["MISSING", ["__UNRESOLVED__"]],
    [["`a", "{b}`"].join("$"), ["__UNRESOLVED__"]],
    ["f()", ["__UNRESOLVED__"]],
  ])("resolves %s", (expr, values) => {
    const src = 'const NAME = "n" as const;\nconst ALIAS = NAME;';
    expect(resolveStringValues(expr, src)).toEqual(values);
  });
});

describe("declarations", () => {
  test("takes the nearest const before the write, else the first", () => {
    const src = "const m = 1;\nconst m = 2;\nuse(m);\nconst m = 3;";
    expect(findConstDeclaration("m", src, src.indexOf("use"))?.exprText).toBe("2");
    expect(findConstDeclaration("m", src)?.exprText).toBe("1");
    expect(findConstDeclaration("absent", src)).toBeUndefined();
  });

  test("reads call arguments, and none from what is not a whole call", () => {
    expect(callArguments("f(a, g(b, c), )")).toEqual(["a", " g(b, c)"]);
    expect(callArguments("f")).toEqual([]);
    expect(callArguments("f(a")).toEqual([]);
  });

  test("finds the smallest block around a position, skipping braces in strings", () => {
    const src = 'a { b { "}" x } } c';
    expect(findEnclosingBraceRange(src, src.indexOf("x"))).toEqual({ start: 6, end: 14 });
    expect(findEnclosingBraceRange(src, src.length - 1)).toBeUndefined();
  });

  test("names a function's parameters through generics, strings and arrow types", () => {
    const src = 'function f<T>(a: Map<string, T>, b = ",", cb: () => void, { c }: O) { body }';
    expect(findFunctionDeclaration("f", src)).toEqual({
      params: ["a", "b", "cb", ""],
      body: " body ",
    });
    expect(findFunctionDeclaration("g", src)).toBeUndefined();
    expect(findFunctionDeclaration("f", "function f(")).toBeUndefined();
    expect(findFunctionDeclaration("f", "function f()")).toBeUndefined();
  });

  test.each([
    ["function f() { a }", " a "],
    ["const f = (x) => { b };", " b "],
    ["const f = async (x): T => ({ c });", "{ c }"],
    ["const f = (x) => x;", undefined],
    ["const f = (x);", undefined],
    ["const f = (", undefined],
    ["function f()", undefined],
    ["", undefined],
  ])("reads the body of %p", (src, body) => {
    expect(findFunctionBodyOrExpr("f", src)).toBe(body);
  });
});

describe("findAssignedKeys", () => {
  const src = [
    "function put(out, key, value) { if (value) out[key] = value; out.fixed = 1; }",
    "function other(out, key) { out.seen = key; }",
  ].join("\n");

  test("credits direct, mutator and literal-loop keys, and nothing computed", () => {
    const scope = [
      'meta["a"] = 1; meta.b = 2; meta[x] = 3; if (meta.r === 1) {}',
      'put(meta, "c", v); other(meta, "skipped"); unknown(meta, "no");',
      'for (const k of ["d", "e"]) { meta[k] = 1; }',
      "for (const k of [dynamic]) { meta[k] = 1; }",
      'for (const k of ["f"]) other[k] = 1;',
      'for (const k of ["g"]) { elsewhere[k] = 1; }',
    ].join("\n");
    expect([...findAssignedKeys("meta", scope, src)].sort()).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
      "fixed",
      "seen",
    ]);
  });
});
