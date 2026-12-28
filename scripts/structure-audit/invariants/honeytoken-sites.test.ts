// Static rule D55 (Phase 12 Wave 4, invariant I69): the sites that look for a planted decoy.
import { describe, expect, test } from "bun:test";
import { checkHoneytokenSites, HONEYTOKEN_SITES } from "./honeytoken-sites.ts";

const G = "packages/gateway/src/";
const clean = (): { relPath: string; contents: string }[] => {
  const byFile = new Map<string, string>();
  for (const s of HONEYTOKEN_SITES) {
    byFile.set(s.file, (byFile.get(s.file) ?? "") + `${s.call};\n`.repeat(s.times));
  }
  return [...byFile].map(([file, contents]) => ({ relPath: G + file, contents }));
};

describe("D55 - every site looks for a planted decoy", () => {
  test("a tree with every call is clean; each missing call is reported", () => {
    expect(checkHoneytokenSites(clean())).toEqual([]);
    for (const site of HONEYTOKEN_SITES) {
      const files = clean().map((f) =>
        f.relPath === G + site.file ? { ...f, contents: f.contents.replace(site.call, "") } : f,
      );
      expect(checkHoneytokenSites(files).map((v) => [v.rule, v.file])).toEqual([
        ["honeytoken-site-missing", G + site.file],
      ]);
    }
  });

  test("a call that is only in a comment or a string, or a file that is gone, does not count", () => {
    const commented = clean().map((f) =>
      f.relPath.endsWith("spawn-env.ts") ? { ...f, contents: `// ${f.contents}` } : f,
    );
    expect(checkHoneytokenSites(commented)).toHaveLength(1);
    const quoted = clean().map((f) =>
      f.relPath.endsWith("spawn-env.ts") ? { ...f, contents: `const s = "caughtHoneytoken(";` } : f,
    );
    expect(checkHoneytokenSites(quoted)).toHaveLength(1);
    expect(checkHoneytokenSites([])).toHaveLength(HONEYTOKEN_SITES.length);
  });

  test("a bare logger is reported, in gateway source only", () => {
    const bare = "\nconst log = pino({ name: 'x' });\n";
    const at = (relPath: string) => checkHoneytokenSites([...clean(), { relPath, contents: bare }]);
    expect(at(`${G}engine/x.ts`)).toMatchObject([{ rule: "honeytoken-bare-logger", line: 2 }]);
    for (const gap of [" ", "\n  "]) {
      const contents = `const log = pino${gap}({});`;
      expect(
        checkHoneytokenSites([...clean(), { relPath: `${G}engine/x.ts`, contents }]),
      ).toHaveLength(1);
    }
    expect(at(`${G}engine/x.test.ts`)).toEqual([]);
    expect(at("packages/cli/src/x.ts")).toEqual([]);
    expect(
      checkHoneytokenSites([
        ...clean(),
        {
          relPath: `${G}engine/x.ts`,
          contents: "scrubbedPino({}); pino.destination(2); f('pino({})');",
        },
      ]),
    ).toEqual([]);
  });
});
