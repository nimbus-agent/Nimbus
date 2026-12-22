import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { blankLiterals, checkImportMetaDir, startsRegex } from "./check-import-meta-dir.ts";

const ROOT = mkdtempSync(join(tmpdir(), "nimbus-meta-dir-audit-"));
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

function fixture(rel: string, source: string): void {
  const full = join(ROOT, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, source);
}

fixture("ipc/bad-dir.ts", `const p = resolve(import.meta.dir, "..", "x.yaml");\n`);
fixture("ipc/bad-dirname.ts", `const p = join(import.meta.dirname, "x");\n`);
fixture("ipc/bad-path.ts", `const p = import.meta.path;\n`);
fixture("ipc/bad-file.ts", `const p = import.meta.file;\n`);
fixture("ipc/bad-fileurl.ts", `const d = dirname(fileURLToPath(import.meta.url));\n`);
// A formatter wrapping a long line produces exactly this. A line-by-line scan misses it.
fixture(
  "ipc/bad-fileurl-multiline.ts",
  `const d = dirname(\n  fileURLToPath(\n    import.meta.url,\n  ),\n);\n`,
);
fixture("ipc/bad-dir-multiline.ts", `const p = resolve(\n  import.meta\n    .dir,\n  "x",\n);\n`);
fixture("ipc/bad-twice.ts", `const a = import.meta.dir;\nconst b = import.meta.path;\n`);
// Node's two-argument form is just as much a path derivation as the one-argument form.
fixture(
  "ipc/bad-fileurl-options.ts",
  `const d = fileURLToPath(import.meta.url, { windows: false });\n`,
);
// A substitution inside a template literal is code, not text.
//
// The `"$" +` concatenation below is deliberate. These plain strings are DATA for the lexer under
// test, so the placeholder has to reach it intact — but written literally, Biome's source-text
// `noTemplateCurlyInString` rule flags every one of them. Splitting the `$` from the `{` yields an
// identical runtime value with nothing to suppress.
const DOLLAR = "$";
fixture("ipc/bad-template.ts", `const p = \`${DOLLAR}{import.meta.dir}/asset.yaml\`;\n`);
// The same token as TEXT is not a derivation.
fixture("ipc/ok-string-literal.ts", `const msg = "do not use import.meta.dir here";\n`);
fixture("ipc/ok-string-single.ts", `const msg = 'import.meta.path is forbidden';\n`);
fixture("ipc/ok-template-text.ts", "const msg = `avoid import.meta.dirname`;\n");
// A regex literal holding a quote must not swallow the code after it.
fixture("ipc/ok-regex-quote.ts", `const r = s.replace(/"/g, "");\nexport const x = r;\n`);
// Same hazard, but the regex follows a KEYWORD and an arrow — the two shapes a
// last-character-only classifier reads as division, blanking every line below.
fixture(
  "ipc/bad-after-return.ts",
  `function f(v) {\n  return /"/.test(v);\n}\nconst p = import.meta.dir;\n`,
);
fixture("ipc/bad-after-arrow.ts", `const f = (v) => /"/.test(v);\nconst p = import.meta.path;\n`);
fixture("ipc/ok-comment.ts", `// baseDir is the caller's import.meta.dir\nexport const x = 1;\n`);
fixture("ipc/ok-worker.ts", `new Worker(new URL("./w.ts", import.meta.url).href);\n`);
fixture("ipc/ok-asset.ts", `import p from "./a.html" with { type: "file" };\n`);
fixture("perf/surfaces/bench-x.ts", `const p = resolve(import.meta.dir, "..", "index.ts");\n`);
fixture("ipc/thing.test.ts", `const p = join(import.meta.dir, "fixture.json");\n`);
fixture(
  "ipc/testing/thing.test-helpers.ts",
  `export const p = join(import.meta.dir, "../fixture.json");\n`,
);
fixture("ipc/shapes.d.ts", `declare const p: typeof import.meta.dir;\n`);
fixture("platform/runtime-layout.ts", `const D = dirname(fileURLToPath(import.meta.url));\n`);

function flagged(): string[] {
  return checkImportMetaDir(ROOT)
    .map((v) => v.file)
    .sort((a, b) => a.localeCompare(b));
}

describe("checkImportMetaDir", () => {
  test("flags every filesystem-path form of import.meta", () => {
    expect(flagged()).toEqual([
      "ipc/bad-after-arrow.ts",
      "ipc/bad-after-return.ts",
      "ipc/bad-dir-multiline.ts",
      "ipc/bad-dir.ts",
      "ipc/bad-dirname.ts",
      "ipc/bad-file.ts",
      "ipc/bad-fileurl-multiline.ts",
      "ipc/bad-fileurl-options.ts",
      "ipc/bad-fileurl.ts",
      "ipc/bad-path.ts",
      "ipc/bad-template.ts",
      "ipc/bad-twice.ts",
      "ipc/bad-twice.ts", // two occurrences in one file — both reported
    ]);
  });

  test("catches the two-argument fileURLToPath form", () => {
    // `,?\s*\)` anchored on the closing paren and missed `{ windows: false }` entirely.
    const v = checkImportMetaDir(ROOT).find((x) => x.file === "ipc/bad-fileurl-options.ts");
    expect(v?.snippet).toBe("fileURLToPath(import.meta.url,");
  });

  test("catches a derivation inside a template substitution", () => {
    const v = checkImportMetaDir(ROOT).find((x) => x.file === "ipc/bad-template.ts");
    expect(v?.snippet).toBe("import.meta.dir");
  });

  test("does not flag the same token appearing as string or template TEXT", () => {
    const f = flagged();
    expect(f).not.toContain("ipc/ok-string-literal.ts");
    expect(f).not.toContain("ipc/ok-string-single.ts");
    expect(f).not.toContain("ipc/ok-template-text.ts");
  });

  test("catches an expression a formatter split across lines", () => {
    // The line-by-line scan this replaced returned exit 0 for both of these.
    const v = checkImportMetaDir(ROOT);
    const wrapped = v.find((x) => x.file === "ipc/bad-fileurl-multiline.ts");
    expect(wrapped?.line).toBe(2); // the line the expression STARTS on, not where it ends
    expect(wrapped?.snippet).toBe("fileURLToPath( import.meta.url,");
    const dotted = v.find((x) => x.file === "ipc/bad-dir-multiline.ts");
    expect(dotted?.line).toBe(2);
    expect(dotted?.snippet).toBe("import.meta .dir");
  });

  test("reports every occurrence in a file, not just the first", () => {
    const hits = checkImportMetaDir(ROOT).filter((x) => x.file === "ipc/bad-twice.ts");
    expect(hits.map((h) => h.line)).toEqual([1, 2]);
  });

  test("reports a 1-based line number and the offending source line", () => {
    const v = checkImportMetaDir(ROOT).find((x) => x.file === "ipc/bad-dir.ts");
    expect(v?.line).toBe(1);
    expect(v?.snippet).toContain("import.meta.dir");
  });

  test("ignores prose mentions in comments", () => {
    expect(flagged()).not.toContain("ipc/ok-comment.ts");
  });

  test("ignores the bundler-rewritten Worker URL form", () => {
    expect(flagged()).not.toContain("ipc/ok-worker.ts");
  });

  test("ignores an embedded asset import", () => {
    expect(flagged()).not.toContain("ipc/ok-asset.ts");
  });

  test("ignores perf bench surfaces, test files, their helpers and declaration files", () => {
    expect(flagged()).not.toContain("perf/surfaces/bench-x.ts");
    expect(flagged()).not.toContain("ipc/thing.test.ts");
    expect(flagged()).not.toContain("ipc/testing/thing.test-helpers.ts");
    expect(flagged()).not.toContain("ipc/shapes.d.ts");
  });

  test("allows the canonical runtime-layout module", () => {
    expect(flagged()).not.toContain("platform/runtime-layout.ts");
  });

  test("the real gateway source tree is clean", () => {
    expect(checkImportMetaDir()).toEqual([]);
  });
});

describe("blankLiterals", () => {
  test("blanks string contents but preserves length and newlines", () => {
    const src = `const a = "one";\nconst b = 'two';\n`;
    const out = blankLiterals(src);
    expect(out).toHaveLength(src.length);
    expect(out.split("\n")).toHaveLength(src.split("\n").length);
    expect(out).toBe(`const a = "   ";\nconst b = '   ';\n`);
  });

  test("keeps template substitutions as code while blanking the surrounding text", () => {
    expect(blankLiterals(`\`aa${DOLLAR}{bb}cc\``)).toBe(`\`  ${DOLLAR}{bb}  \``);
  });

  test("handles nested braces inside a substitution", () => {
    expect(blankLiterals(`\`x${DOLLAR}{ {k: 1} }y\``)).toBe(`\` ${DOLLAR}{ {k: 1} } \``);
  });

  test("does not treat an escaped quote as the end of a string", () => {
    // Contents are the 4 characters a \ " b, so 4 spaces — the trailing `+ c` stays code.
    expect(blankLiterals(`"a\\"b" + c`)).toBe(`"    " + c`);
  });

  test("a regex literal containing a quote does not swallow the code after it", () => {
    // The failure this guards: a phantom string opening at the `"` would blank `import.meta.dir`
    // below it, turning a real violation into a silent miss.
    const src = `s.replace(/"/g, "");\nconst p = import.meta.dir;`;
    expect(blankLiterals(src)).toContain("import.meta.dir");
  });

  test("leaves division alone", () => {
    expect(blankLiterals("const r = a / b / c;")).toBe("const r = a / b / c;");
  });

  test("recognises a regex after a keyword or an arrow, not just after punctuation", () => {
    // Classifying on the last character read `return` as `n` and `=>` as `>`, called both
    // division, and let the quote blank every line below.
    for (const src of [
      `return /"/.test(v);\nconst p = import.meta.dir;`,
      `const f = (v) => /"/.test(v);\nconst p = import.meta.dir;`,
      `if (typeof x === "s" || /"/.test(x)) { }\nconst p = import.meta.dir;`,
    ]) {
      expect(blankLiterals(src)).toContain("import.meta.dir");
    }
  });
});

describe("startsRegex", () => {
  test("a keyword cannot end an operand, so a regex may follow", () => {
    for (const kw of ["return", "typeof", "case", "in", "of", "new", "throw", "await", "yield"]) {
      expect(startsRegex(kw)).toBe(true);
    }
  });

  test("an identifier or number ends an operand, so `/` divides", () => {
    for (const t of ["count", "x", "_priv", "$el", "42"]) {
      expect(startsRegex(t)).toBe(false);
    }
  });

  test("a closing paren or bracket ends an operand", () => {
    expect(startsRegex(")")).toBe(false);
    expect(startsRegex("]")).toBe(false);
  });

  test("operators and openers admit a regex, including the arrow's `>`", () => {
    for (const t of [">", "=", "(", ",", "[", "{", "}", ";", ":", "!", "&", "|", "?", "+"]) {
      expect(startsRegex(t)).toBe(true);
    }
  });

  test("start of file admits a regex", () => {
    expect(startsRegex("")).toBe(true);
  });
});
