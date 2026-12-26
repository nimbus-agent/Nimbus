import { describe, expect, test } from "bun:test";

import {
  isScannedCodeFile,
  SYMBOLS_MAX_PER_FILE,
  scanCodeSymbols,
  symbolExcerpt,
  wholeLinesWithin,
} from "./filesystem-v2-code-symbols.ts";

const src = (...lines: string[]): string => `${lines.join("\n")}\n`;
const BT = "`";

/** `name:kind@line`, in file order. */
function scan(file: string, source: string): string[] {
  return (scanCodeSymbols(source, file) ?? []).map((s) => `${s.name}:${s.kind}@${String(s.line)}`);
}

describe("Python", () => {
  test("top-level functions, classes and constants", () => {
    const source = src(
      "import os",
      "LIMIT = 5",
      "MAX_AGE: int = 7",
      "TABLE: dict[str, int] = {}",
      "def load(path):",
      "    INNER = 1",
      "    def nested(): pass",
      "async def fetch(): ...",
      "class Client(Base):",
      "    def get(self): ...",
      "class Été: ...",
    );
    expect(scan("a.py", source)).toEqual([
      "LIMIT:const@2",
      "MAX_AGE:const@3",
      "TABLE:const@4",
      "load:function@5",
      "fetch:function@8",
      "Client:class@9",
      "Été:class@11",
    ]);
  });

  test("private names, comparisons, annotations without a value and lower-case names are left out", () => {
    const source = src("def _hidden(): ...", "class _Hidden: ...", "X == 1", "Y: int", "name = 1");
    expect(scan("a.py", `${source}Z += 1\n`)).toEqual([]);
  });

  test.each([
    ["a docstring", src('"""', "def fake(): ...", '"""')],
    ["a raw docstring", src("r'''", "class Fake: ... \\'", "'''")],
    ["quotes of the other kind", src(`x = "'''"`)],
    ["a hash inside a string", src('x = "#"', '"""', "def fake(): ...", '"""')],
    ["an escaped quote in a triple string", src('x = """a \\""" b', "def fake(): ...", '"""')],
    ["triple quotes in a comment", src('# """')],
    ["an unterminated string", src('x = "oops')],
    ["a continued string", src('x = "a \\', 'def fake(): "')],
  ])("%s does not hide or invent a declaration", (_name, before) => {
    for (const text of [before, before.replaceAll("\n", "\r\n")]) {
      expect(scan("a.py", `${text}def real(): ...\n`).map((s) => s.split("@")[0])).toEqual([
        "real:function",
      ]);
    }
  });

  test("a byte-order mark does not hide the first line", () => {
    expect(scan("a.py", "\uFEFFdef first(): ...\n")).toEqual(["first:function@1"]);
  });

  test("a name declared twice is stored once: the first, or the one after its overloads", () => {
    const source = src(
      "@overload",
      "def get(a: int) -> int: ...",
      "@typing.overload",
      "def get(a: str) -> str: ...",
      "def get(a): return a",
      "def twice(): ...",
      "def twice(): ...",
    );
    expect(scan("a.py", source)).toEqual(["get:function@5", "twice:function@6"]);
  });

  test("the start covers comments and decorators directly above, over several lines", () => {
    const source = src(
      "# unrelated",
      "",
      "# Serves the page.",
      "@app.get(",
      '    "/x",',
      ")",
      "",
      "def page(): ...",
      "y = 1",
      "def bare(): ...",
    );
    const found = scanCodeSymbols(source, "a.py") ?? [];
    expect(found.map((s) => [s.name, s.start, s.line])).toEqual([
      ["page", 3, 8],
      ["bare", 10, 10],
    ]);
  });
});

describe("Go", () => {
  test("functions, methods, types, constants and variables that are exported", () => {
    const source = src(
      "package store",
      "func Open(path string) *DB {",
      "}",
      "func hidden() {}",
      "func Map[K comparable, V any](m map[K]V) {}",
      "func (d *DB) Get(k string) {}",
      "func (DB) Close() {}",
      "func (l *List[T]) Push(v T) {}",
      "func (d *DB) hidden() {}",
      "func (d *db) Get() {}",
      "func (Tree *node) Get() {}",
      "func (p *Pair[K, V]) Swap() {}",
      "type DB struct {",
      "\tName string",
      "}",
      "type List[T any] []T",
      "type Alias = DB",
      "const A, b, C = 1, 2, 3",
      'var ErrGone = errors.New("gone")',
    );
    expect(scan("a.go", source)).toEqual([
      "Open:function@2",
      "Map:function@5",
      "DB.Get:method@6",
      "DB.Close:method@7",
      "List.Push:method@8",
      "Pair.Swap:method@12",
      "DB:type@13",
      "List:type@16",
      "Alias:type@17",
      "A:const@18",
      "C:const@18",
      "ErrGone:var@19",
    ]);
  });

  test.each([
    ["func (DB ) Close() {}", ["DB.Close:method@1"]],
    ["func (List [T]) Len() int {}", ["List.Len:method@1"]],
    ["func (l List [T] ) Len() int {}", ["List.Len:method@1"]],
    ["func\t( d\t*DB )\tGet() {}", ["DB.Get:method@1"]],
    ["func(d DB)Get() {}", ["DB.Get:method@1"]],
    ["func (_ DB) Get() {}", ["DB.Get:method@1"]],
    ["func (D DB) Get() {}", ["DB.Get:method@1"]],
    ["func (é *Été) Où() {}", ["Été.Où:method@1"]],
    ["func (p *Pair[K, V]) swap() {}", []],
    ["func (*db) Get() {}", []],
    ["func (d * DB) Get() {}", []],
    ["func (d **DB) Get() {}", []],
    ["func (d DB E) Get() {}", []],
    ["func (d pkg.DB) Get() {}", []],
    ["func (d DB[T) Get() {}", []],
    ["func (d DB[T][U]) Get() {}", []],
    ["func (d DB", []],
    ["func (d DB) (Get)", []],
    [" func (d DB) Get() {}", []],
  ])("the receiver of %j", (line, expected) => {
    expect(scan("a.go", line)).toEqual(expected);
  });

  test("grouped blocks give their own names only", () => {
    const source = src(
      "package p",
      "const (",
      "\tFirst Kind = iota",
      "\tSecond",
      "\tthird",
      ")",
      "var (",
      "\tHandler = func() {",
      "\t\tInner := 1",
      "\t}",
      "\tLast, other int",
      ")",
      "type (",
      "\tPoint struct {",
      "\t\tX int",
      "\t}",
      ")",
      "func After() {}",
    );
    expect(scan("a.go", source)).toEqual([
      "First:const@3",
      "Second:const@4",
      "Handler:var@8",
      "Last:var@11",
      "Point:type@14",
      "After:function@18",
    ]);
  });

  test.each([
    ["a raw string", src(`var x = ${BT}`, "func Fake() {}", BT)],
    ["a block comment", src("/*", "func Fake() {}", "*/")],
    ["a comment opener in a string", src('var x = "/*"')],
    ["a backtick rune", src(`var x = '${BT}'`)],
    ["a quote rune", src("var x = '\\''", "var y = '\"'")],
    ["a lone backtick in a comment", src(`// a ${BT} here`)],
    ["a comment opener in a line comment", src("// matches /*")],
    ["an escaped quote", src('var x = "a\\"/*"')],
  ])("%s does not hide or invent a declaration", (_name, before) => {
    for (const text of [before, before.replaceAll("\n", "\r\n")]) {
      const found = scan("a.go", `package p\n${text}func Real() {}\n`);
      expect(found.map((s) => s.split("@")[0])).toEqual(["Real:function"]);
    }
  });

  test("a generated file has no symbols, however long its licence header is", () => {
    const licence = "// licence\n".repeat(40);
    const generated = "// Code generated by protoc-gen-go. DO NOT EDIT.\n";
    const body = "package p\nfunc Real() {}\n";
    expect(scan("a.go", licence + generated + body)).toEqual([]);
    expect(scan("a.go", `package p\n${generated}func Real() {}\n`)).toEqual(["Real:function@3"]);
  });

  test("the start covers the doc comment, inside a block too", () => {
    const source = src(
      "package p",
      "// Doc.",
      "// More.",
      "func A() {}",
      "const (",
      "\t// One.",
      "\tB = 1",
      ")",
    );
    const found = scanCodeSymbols(source, "a.go") ?? [];
    expect(found.map((s) => [s.name, s.start, s.line])).toEqual([
      ["A", 2, 4],
      ["B", 6, 7],
    ]);
  });
});

describe("what is scanned", () => {
  test("test files and other languages are not", () => {
    for (const name of ["a.py", "a.go", "A.PY", "testing.py", "contest.go"]) {
      expect(isScannedCodeFile(name)).toBe(true);
    }
    for (const name of [
      "a_test.go",
      "test_a.py",
      "a_test.py",
      "conftest.py",
      "a.ts",
      "go",
      "a.pyc",
    ]) {
      expect(isScannedCodeFile(name)).toBe(false);
    }
    expect(scanCodeSymbols("export const a = 1;", "a.ts")).toBeNull();
  });

  test("at most 200 names of a file", () => {
    const source = Array.from({ length: 250 }, (_, i) => `def f${String(i)}(): ...`).join("\n");
    expect(scan("a.py", source)).toHaveLength(SYMBOLS_MAX_PER_FILE);
  });

  test("a file cut at the read limit ends in a whole line, with either line ending", () => {
    for (const eol of ["\n", "\r\n"]) {
      const kept = `const (${eol}\tA = iota${eol}\tB`;
      const source = `${kept}${eol}\tCUT_IN_TWO${eol})${eol}`;
      expect(wholeLinesWithin(source, kept.length + eol.length + 4)).toBe(kept);
    }
    expect(wholeLinesWithin("one long line", 3)).toBe("one");
    expect(wholeLinesWithin("fits\r\n", 6)).toBe("fits\r\n");
  });

  test("a hostile 256,000-character line is read in linear time", () => {
    const n = 256_000;
    const sources: [string, string][] = [
      ["a.py", '"'.repeat(n)],
      ["a.py", "\\".repeat(n)],
      ["a.py", `A${" ".repeat(n)}`],
      ["a.py", `A:${"x ".repeat(n / 2)}`],
      ["a.go", "/*".repeat(n / 2)],
      ["a.go", `const ${"A, ".repeat(n / 3)}(`],
      ["a.go", `func (${"a ".repeat(n / 2)}`],
      ["a.go", `func (${"A".repeat(n)}`],
      ["a.go", `func (r ${"A".repeat(n)}`],
      ["a.go", `func (r *T${" ".repeat(n)}`],
      ["a.go", `func (r *T${"[".repeat(n)}`],
      ["a.go", `type A${" ".repeat(n)}`],
    ];
    for (const [file, source] of sources) {
      const t0 = performance.now();
      scanCodeSymbols(source, file);
      // Quadratic work on this input takes minutes; the bound leaves a slow runner plenty of room.
      expect(performance.now() - t0).toBeLessThan(2_000);
    }
  });
});

describe("symbolExcerpt", () => {
  test("starts at the attached comment and maps to its line", () => {
    const lines = ["x = 1", "# Doc.", "def a():", "    return 1"];
    const e = symbolExcerpt(lines, { name: "a", kind: "function", line: 3, start: 2 }, 380);
    expect(e).toEqual({ text: "# Doc.\ndef a():\n    return 1", startLine: 2 });
  });

  test("a long comment is cut from its top, so the declaration stays inside", () => {
    const lines = [...Array.from({ length: 30 }, () => `# ${"w".repeat(60)}`), "def a(): ..."];
    const e = symbolExcerpt(lines, { name: "a", kind: "function", line: 31, start: 1 }, 380);
    expect(e.startLine).toBe(28);
    expect(e.text).toContain("def a(): ...");
  });
});
