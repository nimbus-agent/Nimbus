import { describe, expect, test } from "bun:test";

import { effectiveCodeowners, ownersForPath, parseCodeowners } from "./codeowners.ts";
import type { RepoFileRow } from "./repo-file-store.ts";

const GH_EXAMPLE = String.raw`# This is a comment.
*       @global-owner1 @global-owner2
*.js    @js-owner #This is an inline comment.
/build/logs/ @doctocat
docs/*  docs@example.com
apps/   @octocat
/docs/  @doctocat
/apps/github
\#notacomment @hash-owner
/scripts/ @doctocat @octocat
**/logs @octocat
`;

describe("parseCodeowners", () => {
  test("reads rules, drops comments, keeps an unowned rule and an escaped #", () => {
    const { rules, skipped } = parseCodeowners(GH_EXAMPLE);
    expect(skipped).toBe(0);
    expect(rules.map((r) => r.pattern)).toEqual([
      "*",
      "*.js",
      "/build/logs/",
      "docs/*",
      "apps/",
      "/docs/",
      "/apps/github",
      "#notacomment",
      "/scripts/",
      "**/logs",
    ]);
    expect(rules[1]?.owners).toEqual(["@js-owner"]);
    expect(rules[6]?.owners).toEqual([]);
    expect(rules[7]?.owners).toEqual(["@hash-owner"]);
  });

  test("GitLab section headers are ignored, their rules kept", () => {
    const { rules } = parseCodeowners("[Docs] @docs-team\n/docs/ @docs\n^[Optional]\n*.md @md\n");
    expect(rules.map((r) => `${r.pattern}=${r.owners.join(",")}`)).toEqual([
      "/docs/=@docs",
      "*.md=@md",
    ]);
  });

  test("rules past the cap are counted as skipped", () => {
    const many = Array.from({ length: 5003 }, (_, i) => `/f${String(i)} @o`).join("\n");
    const { rules, skipped } = parseCodeowners(many);
    expect(rules).toHaveLength(5000);
    expect(skipped).toBe(3);
  });
});

describe("GitLab sections", () => {
  const TEXT = String.raw`* @everyone
[Docs] @docs-team
*.md
/docs/ @doc-writers
[Backend][2] @backend
/src/ @api
^[Optional] @opt
/src/legacy/
`;
  const { rules } = parseCodeowners(TEXT);

  test("a section rule without owners inherits the section's default owners", () => {
    expect(ownersForPath(rules, "README.md")).toEqual(["@everyone", "@docs-team"]);
  });

  test("the last match of each section is combined across sections", () => {
    expect(ownersForPath(rules, "src/api.ts")).toEqual(["@everyone", "@api"]);
    expect(ownersForPath(rules, "src/legacy/x.md")).toEqual([
      "@everyone",
      "@docs-team",
      "@api",
      "@opt",
    ]);
  });

  test("a repeated section name merges into one section (case-insensitive)", () => {
    const r = parseCodeowners(
      ["[docs] @a", "*.md", "[DOCS] @b", "/guide/"].join(String.fromCharCode(10)),
    ).rules;
    expect(ownersForPath(r, "guide/x.md")).toEqual(["@b"]);
  });
});

describe("escaped spaces", () => {
  test("a backslash-escaped space stays in the pattern", () => {
    const { rules } = parseCodeowners(String.raw`/my\ file.txt @a`);
    expect(rules[0]?.pattern).toBe("/my file.txt");
    expect(rules[0]?.owners).toEqual(["@a"]);
    expect(ownersForPath(rules, "my file.txt")).toEqual(["@a"]);
  });
});

describe("ownersForPath (last matching rule wins)", () => {
  const { rules } = parseCodeowners(GH_EXAMPLE);
  test.each([
    ["src/index.ts", ["@global-owner1", "@global-owner2"]],
    ["src/app.js", ["@js-owner"]],
    ["build/logs/x.txt", ["@octocat"]],
    ["docs/getting-started.md", ["@doctocat"]],
    ["sub/docs/x.md", ["@global-owner1", "@global-owner2"]],
    ["docs/nested/x.md", ["@doctocat"]],
    ["apps/web/index.ts", ["@octocat"]],
    ["apps/github/x.ts", []],
    ["scripts/deploy.sh", ["@doctocat", "@octocat"]],
    ["deep/a/b/logs/x", ["@octocat"]],
  ] as const)("%s", (path, owners) => {
    expect(ownersForPath(rules, path)).toEqual([...owners]);
  });

  test("no matching rule is undefined", () => {
    expect(ownersForPath(parseCodeowners("/docs/ @d\n").rules, "src/a.ts")).toBeUndefined();
  });

  test("a hostile pattern does not blow up", () => {
    const { rules } = parseCodeowners(`${"*a".repeat(200)}b @x\n`);
    const t0 = performance.now();
    expect(ownersForPath(rules, "a".repeat(400))).toBeUndefined();
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe("effectiveCodeowners", () => {
  const row = (path: string, status: RepoFileRow["status"]): RepoFileRow => ({
    repoUrn: "x",
    path,
    status,
    content: status === "found" ? "* @a" : null,
    sizeBytes: null,
    detail: null,
    fetchedAt: 1,
  });
  test("each forge's search order, first found wins", () => {
    const rows = [
      row("CODEOWNERS", "found"),
      row(".github/CODEOWNERS", "found"),
      row("docs/CODEOWNERS", "found"),
      row(".gitlab/CODEOWNERS", "found"),
    ];
    expect(effectiveCodeowners(rows, "github")?.path).toBe(".github/CODEOWNERS");
    expect(effectiveCodeowners(rows, "gitlab")?.path).toBe("CODEOWNERS");
    expect(
      effectiveCodeowners(
        [row(".github/CODEOWNERS", "missing"), row("docs/CODEOWNERS", "found")],
        "github",
      )?.path,
    ).toBe("docs/CODEOWNERS");
    expect(effectiveCodeowners([row("CODEOWNERS", "missing")], "github")).toBeUndefined();
  });
});
