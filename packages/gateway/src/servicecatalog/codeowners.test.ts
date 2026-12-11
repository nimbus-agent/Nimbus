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
  test("reads rules, drops comments, keeps an unowned rule, skips an escaped # (GitHub)", () => {
    const { rules, skipped } = parseCodeowners(GH_EXAMPLE, "github");
    expect(skipped).toBe(1);
    expect(rules.map((r) => r.pattern)).toEqual([
      "*",
      "*.js",
      "/build/logs/",
      "docs/*",
      "apps/",
      "/docs/",
      "/apps/github",
      "/scripts/",
      "**/logs",
    ]);
    expect(rules[1]?.owners).toEqual(["@js-owner"]);
    expect(rules[6]?.owners).toEqual([]);
  });

  test("GitLab section headers are ignored, their rules kept", () => {
    const { rules } = parseCodeowners(
      "[Docs] @docs-team\n/docs/ @docs\n^[Optional]\n*.md @md\n",
      "gitlab",
    );
    expect(rules.map((r) => `${r.pattern}=${r.owners.join(",")}`)).toEqual([
      "/docs/=@docs",
      "*.md=@md",
    ]);
  });

  test("rules past the cap are counted as skipped", () => {
    const many = Array.from({ length: 5003 }, (_, i) => `/f${String(i)} @o`).join("\n");
    const { rules, skipped } = parseCodeowners(many, "github");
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
  const { rules } = parseCodeowners(TEXT, "gitlab");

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
      "gitlab",
    ).rules;
    expect(ownersForPath(r, "guide/x.md")).toEqual(["@b"]);
  });
});

describe("escaped spaces", () => {
  test("a backslash-escaped space stays in the pattern", () => {
    const { rules } = parseCodeowners(String.raw`/my\ file.txt @a`, "github");
    expect(rules[0]?.pattern).toBe("/my file.txt");
    expect(rules[0]?.owners).toEqual(["@a"]);
    expect(ownersForPath(rules, "my file.txt")).toEqual(["@a"]);
  });
});

describe("ownersForPath (last matching rule wins)", () => {
  const { rules } = parseCodeowners(GH_EXAMPLE, "github");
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
    expect(
      ownersForPath(parseCodeowners("/docs/ @d\n", "github").rules, "src/a.ts"),
    ).toBeUndefined();
  });

  test("a hostile pattern does not blow up", () => {
    const { rules } = parseCodeowners(`${"*a".repeat(200)}b @x\n`, "github");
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

describe("forge dialects (review fixes)", () => {
  const NL = String.fromCharCode(10);
  const gl = (lines: string[]) => parseCodeowners(lines.join(NL), "gitlab").rules;
  const gh = (lines: string[]) => parseCodeowners(lines.join(NL), "github").rules;

  test("GitHub: an escaped leading # is unsupported, so the rule is skipped", () => {
    const r = parseCodeowners(["* @default", String.raw`\#private @special`].join(NL), "github");
    expect(r.skipped).toBe(1);
    expect(ownersForPath(r.rules, "#private")).toEqual(["@default"]);
  });

  test("GitHub: a [Section] line is not a section header", () => {
    const r = parseCodeowners(["* @global", "[Docs]", "/docs/ @docs"].join(NL), "github");
    expect(r.skipped).toBe(1);
    expect(ownersForPath(r.rules, "docs/a.md")).toEqual(["@docs"]);
  });

  test("GitLab: an exclusion leaves the path unowned in its section, and stays excluded", () => {
    expect(ownersForPath(gl(["* @team", "!*.rb"]), "lib/a.rb")).toEqual([]);
    expect(ownersForPath(gl(["* @team", "!*.rb", "*.rb @ruby"]), "lib/a.rb")).toEqual([]);
    expect(ownersForPath(gl(["* @team", "!*.rb", "[Ruby]", "*.rb @ruby"]), "lib/a.rb")).toEqual([
      "@ruby",
    ]);
    expect(ownersForPath(gl(["* @team", "!*.rb"]), "lib/a.ts")).toEqual(["@team"]);
  });

  test("GitHub: a leading ! is unsupported, so the rule is skipped", () => {
    const r = parseCodeowners(["* @team", "!*.rb"].join(NL), "github");
    expect(r.skipped).toBe(1);
    expect(ownersForPath(r.rules, "lib/a.rb")).toEqual(["@team"]);
  });

  test("GitLab: a terminal /** matches one level; GitHub's is recursive", () => {
    expect(ownersForPath(gl(["/docs/** @docs"]), "docs/index.md")).toEqual(["@docs"]);
    expect(ownersForPath(gl(["/docs/** @docs"]), "docs/api/index.md")).toBeUndefined();
    expect(ownersForPath(gh(["/docs/** @docs"]), "docs/api/index.md")).toEqual(["@docs"]);
  });

  test("GitLab: a path without a leading / matches at any depth; GitHub anchors it", () => {
    expect(ownersForPath(gl(["internal/README.md @docs"]), "docs/internal/README.md")).toEqual([
      "@docs",
    ]);
    expect(ownersForPath(gl(["internal/README.md @docs"]), "internal/README.md")).toEqual([
      "@docs",
    ]);
    expect(
      ownersForPath(gh(["internal/README.md @docs"]), "docs/internal/README.md"),
    ).toBeUndefined();
    expect(
      ownersForPath(gl(["/internal/README.md @docs"]), "docs/internal/README.md"),
    ).toBeUndefined();
  });

  test("the pattern keeps its written form (only matching changes)", () => {
    expect(gl(["* @a"])[0]?.pattern).toBe("*");
  });

  test("a trailing-slash /dir/*/ pattern owns everything beneath the matched directories", () => {
    expect(ownersForPath(gh(["/docs/*/ @docs"]), "docs/api/index.md")).toEqual(["@docs"]);
    expect(ownersForPath(gh(["/docs/*/ @docs"]), "docs/index.md")).toBeUndefined();
    expect(ownersForPath(gh(["/docs/* @docs"]), "docs/api/index.md")).toBeUndefined();
  });

  test("a non-BMP character matches itself and one ?", () => {
    expect(ownersForPath(gh(["/🚀.ts @team"]), "🚀.ts")).toEqual(["@team"]);
    expect(ownersForPath(gh(["/?.ts @team"]), "🚀.ts")).toEqual(["@team"]);
  });
});

describe("effectiveCodeowners falls back only after a confirmed absence", () => {
  const row = (path: string, status: RepoFileRow["status"]): RepoFileRow => ({
    repoUrn: "x",
    path,
    status,
    content: status === "found" ? "* @a" : null,
    sizeBytes: null,
    detail: null,
    fetchedAt: 1,
  });
  test("an unreadable higher-priority file is not skipped", () => {
    for (const bad of ["error", "over_cap"] as const) {
      expect(
        effectiveCodeowners([row(".github/CODEOWNERS", bad), row("CODEOWNERS", "found")], "github"),
      ).toBeUndefined();
    }
  });
});

describe("review round 3", () => {
  const NL3 = String.fromCharCode(10);
  test("an owner token that is not @handle or e-mail is dropped", () => {
    for (const p of ["github", "gitlab"] as const) {
      const { rules } = parseCodeowners("/path/* @group bare_word @user a@b.co", p);
      expect(rules[0]?.owners).toEqual(["@group", "@user", "a@b.co"]);
    }
    const { rules } = parseCodeowners(["[Docs] @docs bare", "*.md"].join(NL3), "gitlab");
    expect(rules[0]?.owners).toEqual(["@docs"]);
  });

  test("GitLab: a path without a trailing slash matches that path only, not what is beneath it", () => {
    const gl = parseCodeowners(["* @global", "/docs @docs"].join(NL3), "gitlab").rules;
    expect(ownersForPath(gl, "docs/a.ts")).toEqual(["@global"]);
    expect(ownersForPath(gl, "docs")).toEqual(["@docs"]);
    const gh = parseCodeowners(["* @global", "/docs @docs"].join(NL3), "github").rules;
    expect(ownersForPath(gh, "docs/a.ts")).toEqual(["@docs"]);
    const glDir = parseCodeowners(["* @global", "/docs/ @docs"].join(NL3), "gitlab").rules;
    expect(ownersForPath(glDir, "docs/x/a.ts")).toEqual(["@docs"]);
  });
});

test("many long wildcard rules stay within pattern-times-path work", () => {
  const text = Array.from({ length: 100 }, () => `${"*".repeat(500)}b @x`).join(
    String.fromCharCode(10),
  );
  const { rules } = parseCodeowners(text, "github");
  const t0 = performance.now();
  expect(ownersForPath(rules, "a".repeat(200))).toBeUndefined();
  expect(ownersForPath(rules, `${"x/".repeat(60)}a`)).toBeUndefined();
  expect(performance.now() - t0).toBeLessThan(1000);
});

test("a run of * is one *: 100 rules of 500 asterisks match in well under the CI budget", () => {
  const text = Array.from({ length: 100 }, () => `${"*".repeat(500)}b @x`).join(
    String.fromCharCode(10),
  );
  const { rules } = parseCodeowners(text, "github");
  const t0 = performance.now();
  expect(ownersForPath(rules, "a".repeat(200))).toBeUndefined();
  expect(ownersForPath(rules, `${"a".repeat(199)}b`)).toEqual(["@x"]);
  expect(performance.now() - t0).toBeLessThan(100);
});

describe("GitLab section header parsing", () => {
  test("a header with spaced, bare and approval forms keeps its default owners", () => {
    const text = ["[Docs]   @a @b", "^[Opt][2]  @c", "[Bare]", "x.md"].join("\n");
    const { rules, skipped } = parseCodeowners(text, "gitlab");
    expect(skipped).toBe(0);
    expect(rules.map((r) => [r.section, r.owners])).toEqual([["bare", []]]);
    const withDefaults = parseCodeowners("[Docs]   @a @b\nx.md", "gitlab").rules;
    expect(withDefaults[0]?.owners).toEqual(["@a", "@b"]);
  });

  test("a long run of spaces after a header does not blow up", () => {
    const t0 = performance.now();
    const { rules } = parseCodeowners(`[S]${" ".repeat(50_000)}!\nf @o`, "gitlab");
    expect(rules).toHaveLength(1);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
