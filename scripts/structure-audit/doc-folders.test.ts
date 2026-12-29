import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { loadInvariantCitedFiles, MIN_CITED_FILES } from "../cleanup/protected-comments.ts";
import { extractMarkdownLinks } from "./doc-links.ts";
import { blankFences, pageSections } from "./doc-sections.ts";
import { docSetIssues, SPLIT_DOCS, type SplitDoc, unlistedTables } from "./doc-sets.ts";
import { REPO_ROOT } from "./lib.ts";

const read = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8");
const pagesOf = (doc: SplitDoc): Map<string, string> =>
  new Map(
    readdirSync(join(REPO_ROOT, doc.folder))
      .filter((f) => f.endsWith(".md"))
      .map((f) => [f, read(`${doc.folder}/${f}`)]),
  );

describe("a document split into pages", () => {
  test.each(SPLIT_DOCS.map((d) => [d.index, d] as const))("%s and its folder agree", (_n, doc) => {
    expect(docSetIssues(doc, read(doc.index), pagesOf(doc))).toEqual([]);
  });

  test("every table on the schema pages is in the list of tables", () => {
    const doc = SPLIT_DOCS.find((d) => d.folder === "docs/schema");
    if (doc === undefined) throw new Error("docs/schema is not in SPLIT_DOCS");
    const pages = pagesOf(doc);
    expect([...pages.values()].join("\n")).toContain("CREATE TABLE item (");
    expect(unlistedTables(read(doc.index), pages)).toEqual([]);
  });
});

describe("addresses and links of split documents", () => {
  test.each(SPLIT_DOCS.map((d) => [d.index, d] as const))(
    "%s keeps every explicit address of its pages",
    (_n, doc) => {
      // An `<a id>` is an address a section had before; links to the old place open the index.
      const here = pageSections(read(doc.index));
      const ids = [...pagesOf(doc).values()].flatMap((text) =>
        [...blankFences(text).matchAll(/<a id="([^"]+)"/g)].map((m) => m[1] ?? ""),
      );
      expect(ids.filter((id) => !here.has(id))).toEqual([]);
    },
  );

  test("the roadmap keeps the sections our other repositories link to", () => {
    const here = pageSections(read("docs/roadmap.md"));
    // Searched in the organisation's repositories on 2026-12-29.
    const linked = [
      "client-surfaces",
      "direction",
      "phase-10--the-autonomous-agent",
      "phase-17--the-on-call-copilot",
      "phase-28--the-agent-door",
      "phase-95--marketplace-registry",
      "phase-97--connector-write-enablement-the-acting-roster",
      "rejected-directions",
    ];
    expect(linked.filter((slug) => !here.has(slug))).toEqual([]);
  });

  test.each(SPLIT_DOCS.map((d) => [d.index, d] as const))(
    "every document linked from %s and its pages exists",
    (_n, doc) => {
      // The path check leaves the roadmap out, because it names files that are not built yet.
      const texts = [[doc.index, read(doc.index)] as const].concat(
        [...pagesOf(doc)].map(([f, text]) => [`${doc.folder}/${f}`, text] as const),
      );
      const missing = texts.flatMap(([path, text]) =>
        [...extractMarkdownLinks(blankFences(text))]
          .map((link) => link.raw.split("#")[0] ?? "")
          .filter((to) => to.endsWith(".md") && !to.includes(":"))
          .map((to) => posix.join(posix.dirname(path), to))
          .filter((to) => !existsSync(join(REPO_ROOT, to)))
          .map((to) => `${path} -> ${to}`),
      );
      expect(missing).toEqual([]);
    },
  );
});

describe("the dated log", () => {
  // Its entries keep the links they were written with, so a section that moved to a page leaves its address on the index.
  test.each(SPLIT_DOCS.map((d) => [d.index, d] as const))(
    "finds every section of %s it links to",
    (_n, doc) => {
      const name = doc.index.slice("docs/".length).replaceAll(".", "\\.");
      const linked = [
        ...read("docs/CHANGELOG.md").matchAll(new RegExp(`\\]\\(\\./${name}#([^)\\s]+)`, "g")),
      ];
      const here = pageSections(read(doc.index));
      expect(linked.map((m) => m[1] ?? "").filter((slug) => !here.has(slug))).toEqual([]);
    },
  );

  test("links into a split document at all", () => {
    expect(read("docs/CHANGELOG.md")).toContain("](./architecture.md#watchers)");
  });
});

describe("the comments the invariant pages cite", () => {
  test("the real SECURITY-INVARIANTS.md clears the floor", async () => {
    // Pins the guard against the live doc: if the inventory format changes, this fails here
    // rather than silently unprotecting 70+ files at the next strip.
    const got = await loadInvariantCitedFiles();
    expect(got.size).toBeGreaterThanOrEqual(MIN_CITED_FILES);
    expect(got.has("packages/gateway/src/ipc/http-routes.ts")).toBe(true);
  });
});

describe("docSetIssues", () => {
  const doc: SplitDoc = { index: "docs/big.md", folder: "docs/big" };
  const index = "# Big\n\n| [one](./big/one.md) | first |\n| [two](./big/two.md#part) | second |\n";
  const page = (title: string): string =>
    `# ${title}\n\nPart of the [Big](../big.md).\n\n## part\n`;
  const pages = (over: Record<string, string | undefined> = {}): Map<string, string> => {
    const all = { "one.md": page("One"), "two.md": page("Two"), ...over };
    return new Map(Object.entries(all).filter((e): e is [string, string] => e[1] !== undefined));
  };

  test("accepts an index that lists every page", () => {
    expect(docSetIssues(doc, index, pages())).toEqual([]);
  });

  test("an empty folder is an error", () => {
    expect(docSetIssues(doc, "# Big\n", new Map())).toEqual(["docs/big holds no page"]);
  });

  test("a page missing from the index", () => {
    expect(docSetIssues(doc, index, pages({ "three.md": page("Three") }))).toEqual([
      "docs/big/three.md is not linked from docs/big.md",
    ]);
  });

  test("a page named in the index that does not exist", () => {
    expect(docSetIssues(doc, index, pages({ "two.md": undefined }))).toEqual([
      "docs/big.md links to docs/big/two.md, which does not exist",
    ]);
  });

  test("a link in a fenced block does not list a page", () => {
    const fenced = "# Big\n\n[one](./big/one.md)\n\n```md\n[two](./big/two.md)\n```\n";
    expect(docSetIssues(doc, fenced, pages())).toEqual([
      "docs/big/two.md is not linked from docs/big.md",
    ]);
  });

  test("a page without its title, with two titles, or without the way back", () => {
    const bad = pages({
      "one.md": "Part of the [Big](../big.md).\n",
      "two.md": "# Two\n\nNo way back.\n\n# Again\n",
    });
    expect(docSetIssues(doc, index, bad)).toEqual([
      "docs/big/one.md must have one # heading, on its first line",
      "docs/big/two.md must have one # heading, on its first line",
      "docs/big/two.md has no link back to ../big.md",
    ]);
  });

  test("a # comment in a fenced block is not a second title", () => {
    const shell = `${page("One")}\n\`\`\`sh\n# a comment\n\`\`\`\n`;
    expect(docSetIssues(doc, index, pages({ "one.md": shell }))).toEqual([]);
  });
});

describe("unlistedTables", () => {
  const ddl = (sql: string): Map<string, string> =>
    new Map([["a.md", `# A\n\n\`\`\`sql\n${sql}\n\`\`\`\n`]]);

  test("names a table the list does not have", () => {
    const sql =
      "CREATE TABLE IF NOT EXISTS one (\nCREATE VIRTUAL TABLE two USING fts5(\nCREATE TABLE three (";
    expect(unlistedTables("| `two` | [a.md](./x/a.md) | |\n", ddl(sql))).toEqual(["one", "three"]);
  });

  test("a mention outside the list does not count", () => {
    expect(unlistedTables("The table `one` is new.\n", ddl("CREATE TABLE one ("))).toEqual(["one"]);
  });
});
